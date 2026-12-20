import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, rename, rmdir, unlink, writeFile, chmod } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { HonchoHandles } from "./client.js";

export interface UploadRecord {
  id: string;
  endpoint: string;
  workspace: string;
  sessionKey: string;
  userPeer: string;
  aiPeer: string;
  createdAt: string;
  attempted: boolean;
  payload: Array<{ role: "user" | "assistant"; text: string }>;
}

export const uploadScope = (handles: HonchoHandles) => ({
  endpoint: handles.honcho.baseURL.replace(/\/+$/, ""),
  workspace: handles.config.workspace,
  userPeer: handles.userPeer.id,
  aiPeer: handles.aiPeer.id,
});

const validId = (id: string) => /^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(id);
const LOCK_OWNER_FILE = "owner.json";
const LEGACY_LOCK_STALE_MS = 24 * 60 * 60 * 1000;

type LockOwner = { pid: number; token: string; acquiredAt: string };
type LockOptions = { allowMissing?: boolean };

export interface UploadLock {
  (): Promise<void>;
  exists: boolean;
  save(record: UploadRecord, expected?: UploadRecord | null): Promise<void>;
  remove(record: UploadRecord): Promise<void>;
}

const isUploadRecord = (value: unknown, id: string): value is UploadRecord => {
  if (!value || typeof value !== "object") return false;
  const record = value as Partial<UploadRecord>;
  return record.id === id && typeof record.endpoint === "string" &&
    typeof record.workspace === "string" && typeof record.sessionKey === "string" &&
    typeof record.userPeer === "string" && typeof record.aiPeer === "string" &&
    typeof record.createdAt === "string" && typeof record.attempted === "boolean" &&
    Array.isArray(record.payload) && record.payload.every(item =>
      item && (item.role === "user" || item.role === "assistant") && typeof item.text === "string");
};

const recordFingerprint = (record: UploadRecord): string => createHash("sha256").update(JSON.stringify({
  id: record.id,
  endpoint: record.endpoint,
  workspace: record.workspace,
  sessionKey: record.sessionKey,
  userPeer: record.userPeer,
  aiPeer: record.aiPeer,
  createdAt: record.createdAt,
  attempted: record.attempted,
  payload: record.payload,
})).digest("hex");

const isLiveProcess = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

const validLockOwner = (value: unknown): value is LockOwner => {
  if (!value || typeof value !== "object") return false;
  const owner = value as Partial<LockOwner>;
  const pid = owner.pid;
  const token = owner.token;
  const acquiredAt = owner.acquiredAt;
  return typeof pid === "number" && Number.isInteger(pid) && pid > 0 &&
    typeof token === "string" && token.length > 0 &&
    typeof acquiredAt === "string" && Number.isFinite(Date.parse(acquiredAt));
};

const readLockOwner = async (path: string): Promise<unknown> => {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error("Unsafe Honcho outbox lock owner");
  return JSON.parse(await readFile(path, "utf8")) as unknown;
};

export class UploadOutbox {
  readonly root: string;
  constructor(root = join(homedir(), ".honcho", "outbox")) { this.root = root; }

  private async ensureRoot(): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const info = await lstat(this.root);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Honcho outbox must be a local directory");
    await chmod(this.root, 0o700);
  }

  private path(id: string): string {
    if (!validId(id)) throw new Error("Invalid upload batch ID");
    return join(this.root, `${id}.json`);
  }

  private async read(id: string): Promise<UploadRecord | null> {
    const file = this.path(id);
    let info;
    try { info = await lstat(file); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    if (!info.isFile() || info.isSymbolicLink()) throw new Error("Unsafe Honcho outbox entry");
    let value: unknown;
    try { value = JSON.parse(await readFile(file, "utf8")) as unknown; }
    catch { throw new Error("Invalid Honcho outbox entry; retained for review"); }
    if (!isUploadRecord(value, id)) throw new Error("Invalid Honcho outbox entry; retained for review");
    return value;
  }

  private async write(record: UploadRecord): Promise<void> {
    await this.ensureRoot();
    const destination = this.path(record.id);
    const temporary = join(this.root, `${record.id}.${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, JSON.stringify(record), { flag: "wx", mode: 0o600 });
      await rename(temporary, destination);
    } finally { await unlink(temporary).catch(() => {}); }
  }

  async save(record: UploadRecord, expected?: UploadRecord | null): Promise<void> {
    const seed = expected && expected !== null ? expected : record;
    const lock = await this.lock(seed, { allowMissing: expected === null || expected === undefined });
    try {
      await lock.save(record, expected === undefined ? (lock.exists ? seed : null) : expected);
    } finally { await lock(); }
  }

  async list(handles: HonchoHandles): Promise<UploadRecord[]> {
    await this.ensureRoot();
    const scope = uploadScope(handles);
    const records: UploadRecord[] = [];
    for (const filename of await readdir(this.root)) {
      if (!filename.endsWith('.json') || !validId(filename.slice(0, -5))) continue;
      const record = await this.read(filename.slice(0, -5));
      if (record && record.endpoint === scope.endpoint && record.workspace === scope.workspace &&
          record.sessionKey === handles.sessionKey &&
          record.userPeer === scope.userPeer && record.aiPeer === scope.aiPeer) records.push(record);
    }
    return records.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }

  private async reclaimStaleLock(lock: string): Promise<boolean> {
    let info;
    try { info = await lstat(lock); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Unsafe Honcho outbox lock");

    const entries = await readdir(lock);
    if (entries.length === 1 && entries[0] === LOCK_OWNER_FILE) {
      let owner: unknown;
      try { owner = await readLockOwner(join(lock, LOCK_OWNER_FILE)); }
      catch (error) {
        if (error instanceof Error && error.message === "Unsafe Honcho outbox lock owner") throw error;
        return false;
      }
      if (!validLockOwner(owner) || isLiveProcess(owner.pid)) return false;
      await unlink(join(lock, LOCK_OWNER_FILE));
      try { await rmdir(lock); return true; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
        return false;
      }
    }

    // Locks written by versions before owner metadata was introduced can only
    // be reclaimed after a long quiet period; a live writer is otherwise
    // indistinguishable from a killed process.
    if (entries.length === 0 && Date.now() - info.mtimeMs >= LEGACY_LOCK_STALE_MS) {
      await rmdir(lock);
      return true;
    }
    return false;
  }

  async lock(record: UploadRecord, options: LockOptions = {}): Promise<UploadLock> {
    await this.ensureRoot();
    const lock = `${this.path(record.id)}.lock`;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await mkdir(lock, { mode: 0o700 });
        const owner: LockOwner = { pid: process.pid, token: randomUUID(), acquiredAt: new Date().toISOString() };
        const ownerPath = join(lock, LOCK_OWNER_FILE);
        try {
          await writeFile(ownerPath, JSON.stringify(owner), { flag: "wx", mode: 0o600 });
        } catch (error) {
          await rmdir(lock).catch(() => {});
          throw error;
        }
        let released = false;
        const release = async (): Promise<void> => {
          if (released) return;
          released = true;
          try {
            const current = await readLockOwner(ownerPath);
            if (!validLockOwner(current) || current.token !== owner.token) return;
          } catch { return; }
          await unlink(ownerPath).catch(() => {});
          await rmdir(lock).catch((error: unknown) => {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT" && (error as NodeJS.ErrnoException).code !== "ENOTEMPTY") throw error;
          });
        };

        try {
          const current = await this.read(record.id);
          if (!current && !options.allowMissing) throw new Error("Upload batch changed; retained for review");
          if (current && recordFingerprint(current) !== recordFingerprint(record))
            throw new Error("Upload batch changed; retained for review");

          const assertOwner = async (): Promise<void> => {
            const currentOwner = await readLockOwner(ownerPath);
            if (!validLockOwner(currentOwner) || currentOwner.token !== owner.token)
              throw new Error("Upload batch lock ownership changed; retained for review");
          };
          const save = async (next: UploadRecord, expected?: UploadRecord | null): Promise<void> => {
            await assertOwner();
            if (next.id !== record.id) throw new Error("Upload batch ID changed; retained for review");
            const currentRecord = await this.read(record.id);
            const expectedRecord = expected === undefined ? record : expected;
            if (expectedRecord === null) {
              if (currentRecord) throw new Error("Upload batch changed; retained for review");
            } else if (!currentRecord || recordFingerprint(currentRecord) !== recordFingerprint(expectedRecord)) {
              throw new Error("Upload batch changed; retained for review");
            }
            await this.write(next);
          };
          const remove = async (expected: UploadRecord): Promise<void> => {
            await assertOwner();
            const currentRecord = await this.read(record.id);
            if (!currentRecord || recordFingerprint(currentRecord) !== recordFingerprint(expected))
              throw new Error("Upload batch changed; retained for review");
            await unlink(this.path(record.id));
          };
          const lease = release as UploadLock;
          lease.exists = Boolean(current);
          lease.save = save;
          lease.remove = remove;
          return lease;
        } catch (error) {
          await release();
          throw error;
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if (attempt > 0 || !(await this.reclaimStaleLock(lock)))
          throw new Error("Upload batch is locked by another writer; retained for review");
      }
    }
    throw new Error("Upload batch is locked by another writer; retained for review");
  }

  async remove(record: UploadRecord): Promise<void> {
    const lock = await this.lock(record);
    try { await lock.remove(record); }
    finally { await lock(); }
  }
}
