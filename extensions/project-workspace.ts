import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

export interface ProjectWorkspace {
  workspace: string;
  peerName: string;
  aiPeer: string;
}

export const readProjectWorkspace = async (ctx: { cwd: string; isProjectTrusted?: () => boolean }): Promise<ProjectWorkspace | null> => {
  const directory = join(ctx.cwd, ".pi");
  const path = join(directory, "honcho-workspace.json");
  let initial;
  try {
    initial = await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  if (!ctx.isProjectTrusted?.()) throw new Error("Project workspace isolation requires project trust");
  const dir = await lstat(directory);
  if (!dir.isDirectory() || dir.isSymbolicLink()) throw new Error("Project workspace directory must not be a symlink");
  let settings;
  try { settings = await lstat(join(directory, "settings.json")); }
  catch { throw new Error("Project workspace isolation requires a trusted .pi/settings.json"); }
  if (!settings.isFile() || settings.isSymbolicLink()) throw new Error("Project workspace settings must be a regular file, not a symlink");
  if (!initial.isFile() || initial.isSymbolicLink() || initial.size > 4096) throw new Error("Project workspace file must be a bounded regular file, not a symlink");
  if (!constants.O_NOFOLLOW) throw new Error("Project workspace isolation requires no-follow file access");
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  let parsed: unknown;
  try {
    const actual = await file.stat();
    if (!actual.isFile() || actual.dev !== initial.dev || actual.ino !== initial.ino || actual.size > 4096) {
      throw new Error("Project workspace file changed while opening");
    }
    parsed = JSON.parse(await file.readFile("utf8"));
  } finally { await file.close(); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid project workspace isolation");
  const data = parsed as Record<string, unknown>;
  const names = ["workspace", "peerName", "aiPeer"] as const;
  if (Object.keys(data).length !== names.length || names.some(name => typeof data[name] !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(data[name] as string))) {
    throw new Error("Invalid project workspace isolation");
  }
  return { workspace: data.workspace as string, peerName: data.peerName as string, aiPeer: data.aiPeer as string };
};

export const projectOutboxRoot = async (cwd: string, identity: string): Promise<string> => {
  if (!isAbsolute(cwd) || !/^[a-f0-9]{64}$/.test(identity)) throw new Error("Invalid project outbox scope");
  const parent = join(homedir(), ".honcho", "outbox");
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const info = await lstat(parent);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Project outbox parent must be a local directory");
  const digest = createHash("sha256").update(JSON.stringify([cwd, identity])).digest("hex");
  return join(parent, `project-${digest}`);
};
