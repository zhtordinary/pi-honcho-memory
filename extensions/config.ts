import { realpathSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { readProjectWorkspace } from "./project-workspace.ts";
import { assertProjectSessionName } from "./session-key-policy.ts";

export type SessionStrategy = "per-directory" | "git-branch" | "pi-session" | "per-repo" | "global";
export type RecallMode = "hybrid" | "context" | "tools";
export type ReasoningLevel = "minimal" | "low" | "medium" | "high" | "max";
export type WriteFrequency = "async" | "turn" | "session";
export type ObservationMode = "directional" | "unified";

export interface PiHostConfig {
  workspace: string;
  aiPeer: string;
  linkedHosts?: string[];
  endpoint?: string;
  sessionStrategy?: SessionStrategy;
  recallMode?: RecallMode;
  contextTokens?: number;
  maxMessageLength?: number;
  searchLimit?: number;
  toolPreviewLength?: number;
  observeMe?: boolean;
  observeOthers?: boolean;
  aiObserveMe?: boolean;
  aiObserveOthers?: boolean;
  reasoningLevel?: ReasoningLevel;
  contextInjectionInterval?: number;
  // Phase 1 additions
  saveMessages?: boolean;
  writeFrequency?: WriteFrequency | number;
  dialecticDynamic?: boolean;
  dialecticMaxChars?: number;
  dialecticMaxInputChars?: number;
  sessionPeerPrefix?: boolean;
  observationMode?: ObservationMode;
  contextCadence?: number;
  dialecticCadence?: number;
  reasoningLevelCap?: ReasoningLevel;
  environment?: "local" | "production";
  logging?: boolean;
}

export interface HonchoConfigFile {
  apiKey?: string;
  peerName?: string;
  baseUrl?: string;
  sessions?: Record<string, string>;
  projectMappings?: Record<string, string>;
  sessionAliases?: Record<string, string[]>;
  sessionStrategy?: SessionStrategy;
  globalOverride?: boolean;
  contextRefresh?: { messageThreshold?: number };
  logging?: boolean;
  hosts?: {
    [key: string]: Partial<PiHostConfig> | undefined;
    pi?: Partial<PiHostConfig>;
  };
}

export interface HonchoConfig {
  enabled: boolean;
  apiKey?: string;
  peerName: string;
  baseURL?: string;
  workspace: string;
  aiPeer: string;
  projectWorkspace: boolean;
  linkedHosts: string[];
  sessionStrategy: SessionStrategy;
  recallMode: RecallMode;
  contextTokens: number;
  maxMessageLength: number;
  searchLimit: number;
  toolPreviewLength: number;
  observeMe: boolean;
  observeOthers: boolean;
  aiObserveMe: boolean;
  aiObserveOthers: boolean;
  reasoningLevel: ReasoningLevel;
  contextInjectionInterval: number;
  // Phase 1 additions
  saveMessages: boolean;
  writeFrequency: WriteFrequency | number;
  dialecticDynamic: boolean;
  dialecticMaxChars: number;
  dialecticMaxInputChars: number;
  sessionPeerPrefix: boolean;
  observationMode: ObservationMode;
  contextCadence: number;
  dialecticCadence: number;
  reasoningLevelCap: ReasoningLevel | null;
  environment: "local" | "production";
  logging: boolean;
  sessions: Record<string, string>;
  projectMappings: Record<string, string>;
  sessionAliases: Record<string, string[]>;
  contextRefreshMessageThreshold: number | null;
}

export const isSubagentProcess = (env: NodeJS.ProcessEnv = process.env): boolean =>
  env.PI_SUBAGENT_CHILD === "1"
  || Boolean(env.PI_SUBAGENT_RUNNER_PID?.trim())
  || Boolean(env.PI_SUBAGENT_EXTENSION_BINDINGS?.trim())
  || Boolean(env.PI_SUBAGENT_PARENT_SESSION?.trim());

const normalizePathCandidates = (target: string): string[] => {
  const resolved = resolve(target);
  try {
    const real = realpathSync(resolved);
    return real === resolved ? [resolved] : [resolved, real];
  } catch {
    return [resolved];
  }
};

const isPathInside = (candidate: string, root: string): boolean => {
  const trimmed = root.length > 1 && root.endsWith(sep) ? root.slice(0, -1) : root;
  return candidate === trimmed || candidate.startsWith(`${trimmed}${sep}`);
};

const hasProbePathSegment = (candidate: string): boolean => {
  const segments = candidate.split(sep).filter(Boolean);
  if (segments.some((seg) => seg.startsWith(".pi-reader-cache-probe"))) return true;
  const piIndex = segments.indexOf(".pi");
  return piIndex >= 0 && segments.slice(piIndex + 1).some((seg) => seg.startsWith("reader-cache-probe"));
};

export const isEphemeralTestEnvironment = (
  cwd?: string,
  env: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = process.argv,
): boolean => {
  if (argv.includes("--no-session")) return true;
  if (env.PI_HONCHO_DISABLE === "1" || env.PI_HONCHO_DISABLE === "true") return true;
  if (env.NODE_ENV === "test" || Boolean(env.VITEST) || Boolean(env.JEST_WORKER_ID)) return true;
  if (!cwd?.trim()) return false;

  const roots = new Set<string>();
  const addRoot = (value: string | undefined) => {
    if (!value?.trim()) return;
    for (const candidate of normalizePathCandidates(value.trim())) roots.add(candidate);
  };
  addRoot(tmpdir());
  addRoot("/tmp");
  addRoot("/private/tmp");
  addRoot("/var/folders");
  addRoot("/private/var/folders");
  addRoot(join(homedir(), ".local", "share", "pi-web-reader", "logs"));
  addRoot(join(homedir(), ".local", "share", "pi-web-reader", "build"));
  addRoot(env.PI_SUBAGENTS_TEMP_ROOT);

  for (const candidate of normalizePathCandidates(cwd)) {
    if (hasProbePathSegment(candidate)) return true;
    for (const root of roots) {
      if (isPathInside(candidate, root)) return true;
    }
  }
  return false;
};

const normalizeSessionAliases = (raw: unknown): Record<string, string[]> => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const result: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const cleanKey = key.trim();
    if (!cleanKey || !Array.isArray(value)) continue;
    const aliases = [...new Set(value.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim()))];
    if (aliases.length > 0) result[cleanKey] = aliases;
  }
  return result;
};

const normalizeProjectMappings = (raw: unknown): Record<string, string> => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const result: Record<string, string> = {};
  for (const [identity, session] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^[a-f0-9]{64}$/.test(identity) || typeof session !== "string" || !session.trim()) continue;
    result[identity] = session.trim();
  }
  return result;
};

export const CONFIG_DIR = join(homedir(), ".honcho");
export const CONFIG_PATH = join(CONFIG_DIR, "config.json");
const SYNC_ROOT = process.env.PI_SYNC_ROOT ?? join(homedir(), "Sync", "pi-state");
export const SHARED_CONFIG_PATH = join(SYNC_ROOT, "honcho", "config.json");
export const SHARED_CONFIG_LINK_PATH = join(CONFIG_DIR, "config.shared.json");
const DEFAULT_CONTEXT_TOKENS = 800;
const DEFAULT_MAX_MESSAGE_LENGTH = 25000;
const DEFAULT_SEARCH_LIMIT = 4;
const DEFAULT_TOOL_PREVIEW_LENGTH = 500;
const DEFAULT_DIALECTIC_MAX_CHARS = 3000;
const DEFAULT_DIALECTIC_MAX_INPUT_CHARS = 10000;

const toPositiveInt = (value: string | number | undefined, fallback: number): number => {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isInteger(parsed) && parsed > 0) return parsed;
  }
  return fallback;
};

const toBool = (value: string | boolean | undefined, fallback: boolean): boolean => {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") return value === "true";
  return fallback;
};

export const normalizeSessionStrategy = (value: string | undefined): SessionStrategy => {
  if (value === "per-directory" || value === "git-branch" || value === "pi-session" || value === "per-repo" || value === "global") return value;
  return "per-directory";
};

export const normalizeRecallMode = (value: string | undefined): RecallMode => {
  if (value === "hybrid" || value === "context" || value === "tools") return value;
  if (value === "auto") return "hybrid";
  return "hybrid";
};

export const normalizeReasoningLevel = (value: string | undefined): ReasoningLevel => {
  if (value === "minimal" || value === "low" || value === "medium" || value === "high" || value === "max") return value;
  if (value === "mid") return "medium";
  return "low";
};

const normalizeWriteFrequency = (value: string | number | undefined): WriteFrequency | number => {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) return value;
  if (typeof value === "string") {
    const n = Number(value);
    if (Number.isInteger(n) && n > 0) return n;
    if (value === "async" || value === "turn" || value === "session") return value;
  }
  return "async";
};

const normalizeObservationMode = (value: string | undefined): ObservationMode => {
  if (value === "directional" || value === "unified") return value;
  if (value === "shared") return "unified";
  if (value === "separate" || value === "cross") return "directional";
  return "directional";
};

export const resolveObservation = (
  mode: ObservationMode,
  explicit: { observeMe?: boolean; observeOthers?: boolean; aiObserveMe?: boolean; aiObserveOthers?: boolean },
): { observeMe: boolean; observeOthers: boolean; aiObserveMe: boolean; aiObserveOthers: boolean } => {
  const presets: Record<ObservationMode, { observeMe: boolean; observeOthers: boolean; aiObserveMe: boolean; aiObserveOthers: boolean }> = {
    directional: { observeMe: true, observeOthers: true, aiObserveMe: true, aiObserveOthers: true },
    unified: { observeMe: true, observeOthers: false, aiObserveMe: false, aiObserveOthers: true },
  };
  const base = presets[mode];
  return {
    observeMe: explicit.observeMe ?? base.observeMe,
    observeOthers: explicit.observeOthers ?? base.observeOthers,
    aiObserveMe: explicit.aiObserveMe ?? base.aiObserveMe,
    aiObserveOthers: explicit.aiObserveOthers ?? base.aiObserveOthers,
  };
};

const readJsonConfig = async (path: string): Promise<HonchoConfigFile | null> => {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as unknown;
    return typeof parsed === "object" && parsed !== null ? (parsed as HonchoConfigFile) : null;
  } catch {
    return null;
  }
};

/** Shared policy wins; connection and path mappings stay device-local. */
export const mergeConfigFiles = (
  local: HonchoConfigFile | null,
  shared: HonchoConfigFile | null,
): HonchoConfigFile | null => {
  if (!local && !shared) return null;

  const localHosts = local?.hosts ?? {};
  const sharedHosts = shared?.hosts ?? {};
  const hosts: NonNullable<HonchoConfigFile["hosts"]> = {};
  for (const name of new Set([...Object.keys(localHosts), ...Object.keys(sharedHosts)])) {
    const localHost = localHosts[name];
    const sharedHost = sharedHosts[name];
    if (!localHost && !sharedHost) {
      hosts[name] = undefined;
      continue;
    }
    const mergedHost = { ...(localHost ?? {}), ...(sharedHost ?? {}) };
    if (localHost?.endpoint !== undefined) mergedHost.endpoint = localHost.endpoint;
    if (localHost?.linkedHosts !== undefined) mergedHost.linkedHosts = localHost.linkedHosts;
    hosts[name] = mergedHost;
  }

  const merged: HonchoConfigFile = { ...(local ?? {}), ...(shared ?? {}) };
  if (local?.apiKey !== undefined) merged.apiKey = local.apiKey;
  if (local?.baseUrl !== undefined) merged.baseUrl = local.baseUrl;
  if (local?.sessions || shared?.sessions) {
    merged.sessions = { ...(shared?.sessions ?? {}), ...(local?.sessions ?? {}) };
  }
  // Project identity mappings are device-local: absolute worktree paths and local confirmations
  // must not be promoted through the shared policy file.
  if (local?.projectMappings) merged.projectMappings = normalizeProjectMappings(local.projectMappings);
  else delete merged.projectMappings;
  if (local?.sessionAliases || shared?.sessionAliases) {
    const combined: Record<string, string[]> = {};
    const sharedAliases = normalizeSessionAliases(shared?.sessionAliases);
    const localAliases = normalizeSessionAliases(local?.sessionAliases);
    for (const key of new Set([...Object.keys(sharedAliases), ...Object.keys(localAliases)])) {
      combined[key] = [...new Set([...(sharedAliases[key] ?? []), ...(localAliases[key] ?? [])])];
    }
    merged.sessionAliases = combined;
  }
  if (local?.contextRefresh || shared?.contextRefresh) {
    merged.contextRefresh = { ...(local?.contextRefresh ?? {}), ...(shared?.contextRefresh ?? {}) };
  }
  if (Object.keys(hosts).length > 0) merged.hosts = hosts;
  return merged;
};

const writeJsonConfig = async (path: string, value: HonchoConfigFile): Promise<void> => {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await chmod(dirname(path), 0o700);
  await chmod(path, 0o600);
};

export const readConfigFile = async (): Promise<HonchoConfigFile | null> => {
  const [local, shared, linkedShared] = await Promise.all([
    readJsonConfig(CONFIG_PATH),
    readJsonConfig(SHARED_CONFIG_PATH),
    readJsonConfig(SHARED_CONFIG_LINK_PATH),
  ]);
  return mergeConfigFiles(local, shared ?? linkedShared);
};

export const resolveConfig = async (ctx?: { cwd: string; isProjectTrusted?: () => boolean }): Promise<HonchoConfig> => {
  const project = ctx ? await readProjectWorkspace(ctx) : null;
  const file = await readConfigFile();
  const host = file?.hosts?.pi ?? {};
  const apiKey = process.env.HONCHO_API_KEY ?? file?.apiKey;
  const peerName = project?.peerName ?? process.env.HONCHO_PEER_NAME ?? file?.peerName ?? userInfo().username ?? "user";
  const baseURL = process.env.HONCHO_URL ?? host.endpoint ?? file?.baseUrl;
  const inheritedWorkspace = process.env.HONCHO_WORKSPACE_ID ?? host.workspace ?? "pi";
  if (project && project.workspace === inheritedWorkspace) throw new Error("Project workspace must differ from the shared workspace");
  const workspace = project?.workspace ?? inheritedWorkspace;
  const aiPeer = project?.aiPeer ?? process.env.HONCHO_AI_PEER ?? host.aiPeer ?? "pi";
  const linkedHosts = project ? [] : host.linkedHosts ?? [];
  const sessionStrategy = normalizeSessionStrategy(process.env.HONCHO_SESSION_STRATEGY ?? host.sessionStrategy);
  const recallMode = normalizeRecallMode(process.env.HONCHO_RECALL_MODE ?? host.recallMode);
  const contextTokens = toPositiveInt(process.env.HONCHO_CONTEXT_TOKENS ?? host.contextTokens, DEFAULT_CONTEXT_TOKENS);
  const maxMessageLength = toPositiveInt(
    process.env.HONCHO_MAX_MESSAGE_LENGTH ?? host.maxMessageLength,
    DEFAULT_MAX_MESSAGE_LENGTH,
  );
  const searchLimit = toPositiveInt(process.env.HONCHO_SEARCH_LIMIT ?? host.searchLimit, DEFAULT_SEARCH_LIMIT);
  const toolPreviewLength = toPositiveInt(process.env.HONCHO_TOOL_PREVIEW_LENGTH ?? host.toolPreviewLength, DEFAULT_TOOL_PREVIEW_LENGTH);
  const reasoningLevel = normalizeReasoningLevel(process.env.HONCHO_REASONING_LEVEL ?? host.reasoningLevel);
  const contextInjectionInterval = toPositiveInt(process.env.HONCHO_CONTEXT_INJECTION_INTERVAL ?? host.contextInjectionInterval, 1);

  // Observation: preset first, then explicit overrides
  const obsMode = normalizeObservationMode(process.env.HONCHO_OBSERVATION_MODE ?? host.observationMode);
  const explicitObs = {
    observeMe: host.observeMe !== undefined ? toBool(process.env.HONCHO_OBSERVE_ME ?? host.observeMe, true) : undefined,
    observeOthers: host.observeOthers !== undefined ? toBool(process.env.HONCHO_OBSERVE_OTHERS ?? host.observeOthers, true) : undefined,
    aiObserveMe: host.aiObserveMe !== undefined ? toBool(process.env.HONCHO_AI_OBSERVE_ME ?? host.aiObserveMe, true) : undefined,
    aiObserveOthers: host.aiObserveOthers !== undefined ? toBool(process.env.HONCHO_AI_OBSERVE_OTHERS ?? host.aiObserveOthers, true) : undefined,
  };
  const obs = resolveObservation(obsMode, explicitObs);

  const ephemeral = isEphemeralTestEnvironment(ctx?.cwd);
  const subagent = isSubagentProcess();

  // Phase 1 additions
  const saveMessages = !ephemeral && !subagent && toBool(process.env.HONCHO_SAVE_MESSAGES ?? host.saveMessages, true);
  const writeFrequency = normalizeWriteFrequency(process.env.HONCHO_WRITE_FREQUENCY ?? host.writeFrequency);
  const dialecticDynamic = toBool(process.env.HONCHO_DIALECTIC_DYNAMIC ?? host.dialecticDynamic, true);
  const dialecticMaxChars = toPositiveInt(process.env.HONCHO_DIALECTIC_MAX_CHARS ?? host.dialecticMaxChars, DEFAULT_DIALECTIC_MAX_CHARS);
  const dialecticMaxInputChars = toPositiveInt(process.env.HONCHO_DIALECTIC_MAX_INPUT_CHARS ?? host.dialecticMaxInputChars, DEFAULT_DIALECTIC_MAX_INPUT_CHARS);
  const sessionPeerPrefix = toBool(process.env.HONCHO_SESSION_PEER_PREFIX ?? host.sessionPeerPrefix, false);
  const contextCadence = toPositiveInt(process.env.HONCHO_CONTEXT_CADENCE ?? host.contextCadence, 1);
  const dialecticCadence = toPositiveInt(process.env.HONCHO_DIALECTIC_CADENCE ?? host.dialecticCadence, 1);
  const reasoningLevelCapRaw = process.env.HONCHO_REASONING_LEVEL_CAP ?? host.reasoningLevelCap;
  const reasoningLevelCap = reasoningLevelCapRaw ? normalizeReasoningLevel(reasoningLevelCapRaw) : null;
  const envRaw = process.env.HONCHO_ENVIRONMENT ?? host.environment ?? "production";
  const environment: "local" | "production" = envRaw === "local" ? "local" : "production";
  const logging = toBool(process.env.HONCHO_LOGGING ?? file?.logging, true);
  const sessions = file?.sessions ?? {};
  const projectMappings = project ? {} : normalizeProjectMappings(file?.projectMappings);
  const sessionAliases = project ? {} : normalizeSessionAliases(file?.sessionAliases);
  const contextRefreshMessageThreshold = file?.contextRefresh?.messageThreshold ?? null;

  const enabled = !ephemeral && !subagent && (process.env.HONCHO_ENABLED ? process.env.HONCHO_ENABLED === "true" : Boolean(apiKey || baseURL));

  return {
    enabled,
    apiKey,
    peerName,
    baseURL,
    workspace,
    aiPeer,
    projectWorkspace: Boolean(project),
    linkedHosts,
    sessionStrategy,
    recallMode,
    contextTokens,
    maxMessageLength,
    searchLimit,
    toolPreviewLength,
    ...obs,
    observationMode: obsMode,
    reasoningLevel,
    contextInjectionInterval,
    saveMessages,
    writeFrequency,
    dialecticDynamic,
    dialecticMaxChars,
    dialecticMaxInputChars,
    sessionPeerPrefix,
    contextCadence,
    dialecticCadence,
    reasoningLevelCap,
    environment,
    logging,
    sessions,
    projectMappings,
    sessionAliases,
    contextRefreshMessageThreshold,
  };
};

export const saveConfig = async (input: {
  apiKey?: string;
  peerName?: string;
  workspace?: string;
  aiPeer?: string;
  endpoint?: string;
  linkedHosts?: string[];
  sessionStrategy?: SessionStrategy;
}): Promise<void> => {
  const currentLocal = (await readJsonConfig(CONFIG_PATH)) ?? {};
  const nextLocal: HonchoConfigFile = { ...currentLocal };
  if (input.apiKey) nextLocal.apiKey = input.apiKey;
  if (input.endpoint) nextLocal.baseUrl = input.endpoint;

  const localPi: Partial<PiHostConfig> = { ...(currentLocal.hosts?.pi ?? {}) };
  if (input.endpoint) localPi.endpoint = input.endpoint;
  if (input.linkedHosts) localPi.linkedHosts = input.linkedHosts;
  nextLocal.hosts = { ...(currentLocal.hosts ?? {}), pi: localPi };
  await writeJsonConfig(CONFIG_PATH, nextLocal);

  const currentShared = (await readJsonConfig(SHARED_CONFIG_PATH)) ?? {};
  const nextShared: HonchoConfigFile = { ...currentShared };
  const sharedPi: Partial<PiHostConfig> = { ...(currentShared.hosts?.pi ?? {}) };
  let sharedChanged = false;
  if (input.peerName) {
    nextShared.peerName = input.peerName;
    sharedChanged = true;
  }
  if (input.workspace) {
    sharedPi.workspace = input.workspace;
    sharedChanged = true;
  }
  if (input.aiPeer) {
    sharedPi.aiPeer = input.aiPeer;
    sharedChanged = true;
  }
  if (input.sessionStrategy) {
    sharedPi.sessionStrategy = input.sessionStrategy;
    nextShared.sessionStrategy = input.sessionStrategy;
    sharedChanged = true;
  }
  if (sharedChanged) {
    nextShared.hosts = { ...(currentShared.hosts ?? {}), pi: sharedPi };
    await writeJsonConfig(SHARED_CONFIG_PATH, nextShared);
  }
};

export const saveSessionMapping = async (cwd: string, sessionName: string): Promise<void> => {
  assertProjectSessionName(sessionName);
  const current = (await readJsonConfig(CONFIG_PATH)) ?? {};
  const sessions = { ...(current.sessions ?? {}), [resolve(cwd)]: sessionName };
  await writeJsonConfig(CONFIG_PATH, { ...current, sessions });
};

export const saveProjectMapping = async (identity: string, sessionName: string): Promise<void> => {
  if (!/^[a-f0-9]{64}$/.test(identity)) throw new Error("Invalid project identity");
  assertProjectSessionName(sessionName);
  const current = (await readJsonConfig(CONFIG_PATH)) ?? {};
  const projectMappings = { ...(current.projectMappings ?? {}), [identity]: sessionName };
  await writeJsonConfig(CONFIG_PATH, { ...current, projectMappings });
};
