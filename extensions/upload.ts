import { randomUUID } from "node:crypto";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { UploadOutbox, uploadScope, type UploadLock, type UploadRecord } from "./outbox.ts";
import type { WriteFrequency } from "./config.js";
import type { HonchoHandles } from "./client.js";

// ---------------------------------------------------------------------------
// Layer 1: Credential sanitization
// ---------------------------------------------------------------------------

const REDACT_PLACEHOLDER = "<REDACTED>";
const CONTINUED_PREFIX = "[continued] ";

/** Patterns that match credential values in context (keyword + value). */
const CONTEXTUAL_PATTERNS: Array<{ re: RegExp; label: string }> = [
  // key=value, key: value, or JSON "key": "value" patterns for known credential keywords
  { re: /((?:api[_-]?key|apikey|secret[_-]?key|access[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?token|auth[_-]?token|bearer|password|passphrase|private[_-]?key|client[_-]?secret)['"]?\s*[:=]\s*['"]?)(?!<REDACTED:)([^\s'"`,;}{]{8,})(['"]?)/gi, label: "CREDENTIAL" },
  // export VAR="value" for known env var names
  { re: /((?:export\s+)?(?:API_KEY|SECRET_KEY|ACCESS_KEY|ACCESS_TOKEN|REFRESH_TOKEN|ID_TOKEN|SESSION_TOKEN|AUTH_TOKEN|PASSWORD|PASSPHRASE|PRIVATE_KEY|CLIENT_SECRET|DATABASE_URL|OPENAI_API_KEY|ANTHROPIC_API_KEY|EXA_API_KEY|HONCHO_API_KEY|AWS_SECRET_ACCESS_KEY|GITHUB_TOKEN|GITLAB_TOKEN|NPM_TOKEN)\s*=\s*['"]?)(?!<REDACTED:)([^\s'"`,;}{]{8,})(['"]?)/gi, label: "ENV_SECRET" },
];

/** Patterns that match standalone credential formats (no keyword context needed). */
const STANDALONE_PATTERNS: Array<{ re: RegExp; label: string }> = [
  // AWS access key IDs
  { re: /\bAKIA[0-9A-Z]{16}\b/g, label: "AWS_KEY" },
  // Bearer tokens
  { re: /\bBearer\s+[A-Za-z0-9\-._~+/]{20,}=*/g, label: "BEARER_TOKEN" },
  // JWT tokens (3-part base64url starting with {" -> eyJ)
  { re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, label: "JWT" },
  // GitHub personal access tokens
  { re: /\bgh[ps]_[A-Za-z0-9]{36,}\b/g, label: "GITHUB_TOKEN" },
  // GitLab tokens
  { re: /\bglpat-[A-Za-z0-9\-]{20,}\b/g, label: "GITLAB_TOKEN" },
  // Honcho API keys
  { re: /\bhch-v\d+-[A-Za-z0-9]{20,}\b/g, label: "HONCHO_KEY" },
  // npm tokens
  { re: /\bnpm_[A-Za-z0-9]{36,}\b/g, label: "NPM_TOKEN" },
  // Slack tokens
  { re: /\bxox[bpors]-[A-Za-z0-9\-]{10,}\b/g, label: "SLACK_TOKEN" },
  // OpenAI API keys
  { re: /\bsk-[A-Za-z0-9\-]{20,}\b/g, label: "OPENAI_KEY" },
  // Generic long hex secrets (64+ chars, likely SHA/HMAC keys)
  { re: /\b[0-9a-f]{64,}\b/gi, label: "HEX_SECRET" },
];

export const sanitizeCredentials = (text: string): string => {
  let result = text;
  for (const { re, label } of CONTEXTUAL_PATTERNS) {
    re.lastIndex = 0;
    result = result.replace(re, (_match, prefix, _value, suffix) =>
      `${prefix}${REDACT_PLACEHOLDER}:${label}${suffix}`,
    );
  }
  for (const { re, label } of STANDALONE_PATTERNS) {
    re.lastIndex = 0;
    result = result.replace(re, `${REDACT_PLACEHOLDER}:${label}`);
  }
  return result;
};

// ---------------------------------------------------------------------------
// Layer 2: Tool output filtering
// ---------------------------------------------------------------------------

/** Detect and strip content that looks like raw file dumps or command output. */
export const stripToolOutput = (text: string): string => {
  // Strip content between common tool output markers
  let result = text;
  // Remove fenced code blocks that look like file contents (```\nFILE_CONTENT\n```)
  // but keep short code blocks (likely explanations, not dumps)
  result = result.replace(/```[\w]*\n([\s\S]{500,}?)```/g, (match) => {
    // Check if it contains credential-like patterns — if so, redact the whole block
    if (/(?:password|secret|key|token|apikey)['"]?\s*[:=]/i.test(match) || /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./.test(match)) {
      return "```\n[tool output redacted — contained potential credentials]\n```";
    }
    return match;
  });
  return result;
};

// ---------------------------------------------------------------------------
// Text extraction
// ---------------------------------------------------------------------------

const extractText = (content: unknown): string => {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((entry) => {
      if (typeof entry === "string") return [entry];
      if (entry && typeof entry === "object" && "type" in entry && "text" in entry) {
        const block = entry as { type?: string; text?: string };
        if (block.type === "text" && typeof block.text === "string") return [block.text];
      }
      return [];
    })
    .join("\n")
    .trim();
};

const findChunkBoundary = (search: string, maxLen: number): number => {
  const paragraph = search.lastIndexOf("\n\n");
  if (paragraph > 0) return Math.min(paragraph + 2, maxLen);

  const sentence = search.lastIndexOf(". ");
  if (sentence > 0) return Math.min(sentence + 2, maxLen);

  const word = search.lastIndexOf(" ");
  if (word > 0) return Math.min(word + 1, maxLen);

  return maxLen;
};

export const chunkTextSmart = (text: string, maxLen: number): string[] => {
  if (!Number.isInteger(maxLen) || maxLen < 1) throw new Error("Maximum Honcho message length must be positive");
  if (text.length <= maxLen) return [text];
  const chunks: string[] = [];
  let remaining = text;
  let index = 0;
  while (remaining.length > 0) {
    const prefix = index > 0 && maxLen > CONTINUED_PREFIX.length ? CONTINUED_PREFIX : "";
    const contentLimit = Math.max(1, maxLen - prefix.length);
    if (remaining.length <= contentLimit) {
      chunks.push(`${prefix}${remaining}`);
      break;
    }
    const search = remaining.slice(0, contentLimit);
    const cut = Math.max(1, Math.min(findChunkBoundary(search, contentLimit), contentLimit));
    chunks.push(`${prefix}${remaining.slice(0, cut)}`);
    remaining = remaining.slice(cut);
    index++;
  }
  return chunks;
};

interface PendingWrite {
  handles: HonchoHandles;
  session: NonNullable<HonchoHandles["session"]>;
  record: UploadRecord;
}

const cloneRecord = (record: UploadRecord): UploadRecord => ({
  ...record,
  payload: record.payload.map(message => ({ ...message })),
});

export interface UploadStatus { pending: number; failed: number; error: string | null }
export type UploadStatusState = "connected" | "syncing" | "degraded";

export const uploadStatusState = (status: UploadStatus): UploadStatusState =>
  status.pending > 0 ? "syncing" : status.failed > 0 ? "degraded" : "connected";

interface SchedulerOptions {
  outboxRoot?: string;
  onStatus?: (status: UploadStatus) => void;
  retryDelaysMs?: number[];
}

type ConversationMessage = Extract<AgentMessage, { role: "user" | "assistant" }>;

const RETRYABLE_UPLOAD_ERROR_NAMES = new Set([
  "ConnectionError",
  "TimeoutError",
  "RateLimitError",
  "ServerError",
]);

const isRetryableUploadError = (error: unknown): boolean => {
  if (!error || typeof error !== "object") return false;
  const name = "name" in error && typeof error.name === "string" ? error.name : "";
  const status = "status" in error && typeof error.status === "number" ? error.status : 0;
  return RETRYABLE_UPLOAD_ERROR_NAMES.has(name) || status === 429 || (status >= 500 && status <= 599);
};

const sleep = async (milliseconds: number): Promise<void> => {
  if (milliseconds <= 0) return;
  await new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
};

const isConversationMessage = (message: AgentMessage): message is ConversationMessage =>
  message.role === "user" || message.role === "assistant";

const sanitizeMessageText = (message: ConversationMessage): string =>
  sanitizeCredentials(stripToolOutput(extractText(message.content)));

const normalizePayload = (payload: UploadRecord["payload"], maxMessageLength: number): UploadRecord["payload"] =>
  payload.flatMap((message) => chunkTextSmart(message.text, maxMessageLength).map((text) => ({ role: message.role, text })));

export class WriteScheduler {
  private pending: PendingWrite[] = [];
  private turnCount = 0;
  private asyncQueue: Promise<void> = Promise.resolve();
  private frequency: WriteFrequency | number;
  private outbox: UploadOutbox;
  private active = new Set<string>();
  private failed = new Set<string>();
  private lastError: string | null = null;
  private onStatus?: SchedulerOptions["onStatus"];
  private retryDelaysMs: number[];

  constructor(frequency: WriteFrequency | number, options: SchedulerOptions = {}) {
    this.frequency = frequency;
    this.outbox = new UploadOutbox(options.outboxRoot);
    this.onStatus = options.onStatus;
    this.retryDelaysMs = options.retryDelaysMs?.filter((delay) => Number.isFinite(delay) && delay >= 0) ?? [500, 1500];
  }

  get status(): UploadStatus {
    return { pending: this.active.size, failed: this.failed.size, error: this.lastError };
  }

  private notify(): void { this.onStatus?.(this.status); }

  async inspect(handles: HonchoHandles): Promise<void> {
    const records = await this.outbox.list(handles);
    this.failed = new Set(records.filter(record => !this.active.has(record.id)).map(record => record.id));
    this.notify();
  }

  private async acceptedIndices(write: PendingWrite): Promise<Set<number>> {
    const { record, session } = write;
    const accepted = new Set<number>();
    let page = await session.messages({ filters: { metadata: { pi_upload_batch: record.id } }, size: 100 });
    while (page) {
      for (const message of page.items) {
        const index = message.metadata?.pi_upload_index;
        const expected = typeof index === "number" ? record.payload[index] : undefined;
        const peerId = expected?.role === "user" ? record.userPeer : record.aiPeer;
        if (message.metadata?.pi_upload_batch !== record.id || !expected || message.content !== expected.text || message.peerId !== peerId)
          throw new Error("Upload reconciliation mismatch; batch retained");
        accepted.add(index as number);
      }
      if (!page.hasNextPage) break;
      const next = await page.getNextPage();
      if (!next) throw new Error("Upload reconciliation pagination failed");
      page = next;
    }
    return accepted;
  }

  private async send(write: PendingWrite, reconcile: boolean, allowMissing = false): Promise<void> {
    const { record, handles, session } = write;
    let unlock: UploadLock | undefined;
    try {
      unlock = await this.outbox.lock(record);
      let accepted = new Set<number>();
      if (reconcile && record.attempted) {
        accepted = await this.acceptedIndices(write);
      }
      if (record.payload.some((message) => message.text.length > handles.config.maxMessageLength)) {
        if (reconcile && record.attempted && accepted.size > 0)
          throw new Error("Oversized upload batch was partially accepted; manual repair required");
        const expected = cloneRecord(record);
        record.payload = normalizePayload(record.payload, handles.config.maxMessageLength);
        await unlock.save(record, expected);
      }
      if (accepted.size < record.payload.length && !allowMissing && reconcile && record.attempted)
        throw new Error("Upload result is uncertain; inspect then confirm missing-message replay");

      const maxAttempts = reconcile ? 1 : this.retryDelaysMs.length + 1;
      let attempt = 0;
      while (attempt < maxAttempts) {
        if (attempt > 0) {
          await sleep(this.retryDelaysMs[attempt - 1] ?? 0);
          accepted = await this.acceptedIndices(write);
          if (accepted.size === record.payload.length) break;
        }

        const messages = record.payload.flatMap((m, index) => {
          if (accepted.has(index)) return [];
          const peer = m.role === "user" ? handles.userPeer : handles.aiPeer;
          return [peer.message(m.text, { metadata: { pi_upload_batch: record.id, pi_upload_index: index }, createdAt: record.createdAt })];
        });
        if (messages.length === 0) break;

        const expected = cloneRecord(record);
        record.attempted = true;
        await unlock.save(record, expected);
        try {
          for (let offset = 0; offset < messages.length; offset += 100)
            await session.addMessages(messages.slice(offset, offset + 100));
          break;
        } catch (error) {
          if (reconcile || !isRetryableUploadError(error) || attempt + 1 >= maxAttempts) throw error;
          attempt++;
        }
      }

      await unlock.remove(record);
      this.failed.delete(record.id);
      this.lastError = null;
    } catch {
      this.failed.add(record.id);
      this.lastError = "Upload not confirmed; local evidence retained. Use /honcho:retry.";
    } finally {
      if (unlock) await unlock();
      this.active.delete(record.id);
      this.notify();
    }
  }

  private enqueueAsync(write: PendingWrite): void {
    this.asyncQueue = this.asyncQueue.then(() => this.send(write, false));
  }

  private preparePayload(handles: HonchoHandles, messages: AgentMessage[]): UploadRecord["payload"] {
    let turnStart = -1;
    for (let index = messages.length - 1; index >= 0; index--) {
      if (messages[index]?.role === "user") {
        turnStart = index;
        break;
      }
    }
    if (turnStart < 0) return [];

    return messages
      .slice(turnStart)
      .flatMap((message) => {
        if (!isConversationMessage(message)) return [];
        const text = sanitizeMessageText(message);
        if (text.length === 0) return [];
        return chunkTextSmart(text, handles.config.maxMessageLength).map((chunk) => ({
          role: message.role,
          text: chunk,
        }));
      });
  }

  hasUploadableTurn(handles: HonchoHandles, messages: AgentMessage[]): boolean {
    return this.preparePayload(handles, messages).length > 0;
  }

  async onTurnEnd(handles: HonchoHandles, messages: AgentMessage[]): Promise<void> {
    const payload = this.preparePayload(handles, messages);
    if (payload.length === 0) return;
    const record: UploadRecord = {
      id: randomUUID(), ...uploadScope(handles), sessionKey: handles.sessionKey,
      createdAt: new Date().toISOString(), attempted: false, payload,
    };
    await this.outbox.save(record);
    this.active.add(record.id);
    this.notify();
    this.turnCount++;

    if (!handles.session) {
      this.active.delete(record.id);
      this.failed.add(record.id);
      this.lastError = "Honcho session unavailable; local evidence retained for recovery.";
      this.notify();
      return;
    }

    const write: PendingWrite = { handles, session: handles.session, record };

    if (this.frequency === "async") {
      this.enqueueAsync(write);
      return;
    }

    if (this.frequency === "turn") {
      await this.send(write, false);
      return;
    }

    // "session" or N-turn: accumulate
    this.pending.push(write);

    if (typeof this.frequency === "number" && this.turnCount % this.frequency === 0) {
      await this.flushPending();
    }
  }

  private async flushPending(): Promise<void> {
    const batch = this.pending.splice(0);
    for (const write of batch) await this.send(write, false);
  }

  async flush(): Promise<void> {
    await this.flushPending();
    await this.asyncQueue;
  }

  async recover(handles: HonchoHandles): Promise<void> {
    await this.flush();
    const records = await this.outbox.list(handles);
    for (const record of records) {
      if (this.active.has(record.id)) continue;
      this.active.add(record.id);
      this.notify();
      try {
        const session = await handles.honcho.session(record.sessionKey);
        // The server-side pi_upload_batch/pi_upload_index contract makes this
        // replay idempotent. Missing records are repaired without prompting.
        await this.send({ handles, session, record }, true, true);
      } catch {
        this.active.delete(record.id);
        this.failed.add(record.id);
        this.lastError = "Automatic Honcho recovery is waiting for the service.";
        this.notify();
      }
    }
    await this.inspect(handles);
  }

  async retry(handles: HonchoHandles, allowMissing = false): Promise<void> {
    await this.flush();
    const records = await this.outbox.list(handles);
    for (const record of records) {
      this.active.add(record.id);
      this.notify();
      try {
        const session = await handles.honcho.session(record.sessionKey);
        await this.send({ handles, session, record }, true, allowMissing);
      } catch {
        this.active.delete(record.id);
        this.failed.add(record.id);
        this.lastError = "Cannot reconnect stored upload; local evidence retained.";
        this.notify();
      }
    }
    await this.inspect(handles);
  }

  reset(): void {
    this.turnCount = 0;
  }
}
