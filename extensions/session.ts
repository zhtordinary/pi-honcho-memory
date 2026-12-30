import { realpathSync } from "node:fs";
import { basename, resolve, sep } from "node:path";
import { createHash } from "node:crypto";
import type { HonchoConfig, SessionStrategy } from "./config.js";
import { execGit } from "./git.ts";
import { projectSessionKey, type SemanticProject } from "./projects.ts";
import { isReservedProjectSessionName } from "./session-key-policy.ts";

const hash = (value: string): string => createHash("sha256").update(value).digest("hex").slice(0, 8);
const sanitize = (value: string): string => value.replace(/[^a-zA-Z0-9_-]/g, "_");

export const canonicalPath = (value: string): string => {
  const resolved = resolve(value);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
};
const normalizeRemote = (value: string): string => value.trim().replace(/\.git$/, "").replace(/^(https?:\/\/)[^@]+@/, "$1");
const slugifyProjectId = (value: string): string => value
  .trim()
  .toLocaleLowerCase()
  .replace(/[^a-z0-9]+/g, "-")
  .replace(/^-+|-+$/g, "")
  .slice(0, 80);
const displayProjectName = (value: string): string => value
  .replace(/[-_]+/g, " ")
  .replace(/\s+/g, " ")
  .trim();

export interface ProjectIdentity {
  key: string;
  source: string;
  root: string;
  repoName: string | null;
}

export interface ProjectCandidate {
  id: string;
  name: string;
  sessionKey: string;
  source: "registry" | "repository" | "directory";
}

const repoNameFromRemote = (remote: string): string | null => {
  const value = normalizeRemote(remote).split(/[/:]/).filter(Boolean).pop();
  return value ? value : null;
};

export const projectIdentity = async (cwd: string): Promise<ProjectIdentity> => {
  const remote = await execGit(cwd, ["remote", "get-url", "origin"]);
  const rootResult = await execGit(cwd, ["rev-parse", "--show-toplevel"]);
  const root = rootResult?.code === 0 && rootResult.stdout.trim()
    ? canonicalPath(rootResult.stdout.trim())
    : canonicalPath(cwd);
  const normalizedRemote = remote?.code === 0 && remote.stdout.trim() ? normalizeRemote(remote.stdout) : null;
  const source = normalizedRemote ? `remote:${normalizedRemote}` : `path:${root}`;
  return {
    key: createHash("sha256").update(source).digest("hex"),
    source,
    root,
    repoName: normalizedRemote ? repoNameFromRemote(normalizedRemote) : null,
  };
};

export const isGeneratedDirectorySessionKey = (
  sessionKey: string,
  peerName?: string,
  sessionPeerPrefix = false,
): boolean => {
  const prefix = sessionPeerPrefix && peerName ? `${sanitize(peerName)}_` : "";
  const unprefixed = prefix && sessionKey.startsWith(prefix) ? sessionKey.slice(prefix.length) : sessionKey;
  return /^dir_.+_[0-9a-f]{8}$/i.test(unprefixed);
};

export const projectCandidatesFor = async (
  cwd: string,
  projects: SemanticProject[],
  peerName: string,
  sessionPeerPrefix: boolean,
): Promise<{ identity: ProjectIdentity; candidates: ProjectCandidate[] }> => {
  const identity = await projectIdentity(cwd);
  const rawNames = [...new Set([identity.repoName, basename(identity.root), basename(resolve(cwd))].filter((value): value is string => Boolean(value)))];
  const haystack = rawNames.map((value) => slugifyProjectId(value)).filter(Boolean);
  const candidates: ProjectCandidate[] = [];
  const seen = new Set<string>();
  const add = (id: string, name: string, source: ProjectCandidate["source"]) => {
    const safeId = slugifyProjectId(id);
    if (!safeId || seen.has(safeId) || isReservedProjectSessionName(safeId)) return;
    seen.add(safeId);
    candidates.push({
      id: safeId,
      name: name.trim() || displayProjectName(safeId),
      sessionKey: projectSessionKey({ id: safeId, name }, peerName, sessionPeerPrefix),
      source,
    });
  };

  for (const project of projects) {
    const terms = [project.id, project.name, ...(project.aliases ?? [])].map(slugifyProjectId).filter(Boolean);
    if (terms.some((term) => haystack.some((name) => name === term || name.includes(term) || term.includes(name)))) {
      add(project.id, project.name, "registry");
    }
  }
  if (identity.repoName) add(identity.repoName, displayProjectName(identity.repoName), "repository");
  for (const rawName of rawNames) add(rawName, displayProjectName(rawName), "directory");
  return { identity, candidates };
};

export const findManualSession = (cwd: string, sessions: Record<string, string>): string | null => {
  const normalizedCwd = canonicalPath(cwd);
  let best: { path: string; session: string } | null = null;

  for (const [path, session] of Object.entries(sessions)) {
    if (!session) continue;
    const normalizedPath = canonicalPath(path);
    const matches = normalizedCwd === normalizedPath || normalizedCwd.startsWith(`${normalizedPath}${sep}`);
    if (matches && (!best || normalizedPath.length > best.path.length)) {
      best = { path: normalizedPath, session };
    }
  }

  return best?.session ?? null;
};

const repoBase = async (cwd: string): Promise<string | null> => {
  const remote = await execGit(cwd, ["remote", "get-url", "origin"]);
  if (remote?.code === 0 && remote.stdout.trim()) {
    const url = remote.stdout.trim().replace(/\.git$/, "").replace(/^(https?:\/\/)[^@]+@/, "$1");
    return sanitize(url);
  }
  const root = await execGit(cwd, ["rev-parse", "--show-toplevel"]);
  if (root?.code === 0 && root.stdout.trim()) {
    const normalized = root.stdout.trim();
    return sanitize(`${normalized.split("/").pop() ?? "repo"}_${hash(normalized)}`);
  }
  return null;
};

const branchName = async (cwd: string): Promise<string | null> => {
  const result = await execGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const name = result?.code === 0 ? result.stdout.trim() : null;
  if (name && name !== "HEAD") return sanitize(name);
  return null;
};

const directoryKeyForPath = (path: string): string =>
  sanitize(`dir_${path.split("/").pop() ?? "project"}_${hash(path)}`);

const directoryKey = (cwd: string): string => directoryKeyForPath(canonicalPath(cwd));

const lexicalDirectorySessionKey = (cwd: string, peerName: string, sessionPeerPrefix: boolean): string | null => {
  const lexical = resolve(cwd);
  if (lexical === canonicalPath(cwd)) return null;
  const key = directoryKeyForPath(lexical);
  return sessionPeerPrefix ? sanitize(`${peerName}_${key}`) : key;
};

const MAX_LEGACY_SESSION_ALIASES = 6;

export const directorySessionKey = (cwd: string, peerName: string, sessionPeerPrefix: boolean): string => {
  const key = directoryKey(cwd);
  return sessionPeerPrefix ? sanitize(`${peerName}_${key}`) : key;
};

export const legacySessionKeysFor = (
  sessionKey: string,
  baseSessionKey: string,
  cwd: string | undefined,
  config: Partial<Pick<HonchoConfig, "peerName" | "sessionPeerPrefix" | "sessionAliases" | "sessions" | "projectWorkspace">>,
): string[] => {
  if (!sessionKey || config.projectWorkspace) return [];
  const aliases = config.sessionAliases ?? {};
  const peerPrefix = config.sessionPeerPrefix && config.peerName ? `${sanitize(config.peerName)}_` : "";
  const unprefixed = peerPrefix && sessionKey.startsWith(peerPrefix)
    ? sessionKey.slice(peerPrefix.length)
    : null;

  const candidates = [
    ...(aliases[sessionKey] ?? []),
    ...(unprefixed ? aliases[unprefixed] ?? [] : []),
  ].map((item) => sanitize(item));

  if (
    cwd
    && sessionKey === baseSessionKey
    && config.sessions
    && config.peerName
    && findManualSession(cwd, config.sessions)
  ) {
    candidates.push(directorySessionKey(cwd, config.peerName, Boolean(config.sessionPeerPrefix)));
    const lexicalKey = lexicalDirectorySessionKey(cwd, config.peerName, Boolean(config.sessionPeerPrefix));
    if (lexicalKey) candidates.push(lexicalKey);
  }

  const result: string[] = [];
  const seen = new Set<string>([sessionKey, "curated_global"]);
  for (const candidate of candidates) {
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    result.push(candidate);
    if (result.length >= MAX_LEGACY_SESSION_ALIASES) break;
  }
  return result;
};

export const deriveSessionKey = async (cwd: string, strategy: SessionStrategy, config: HonchoConfig): Promise<string> => {
  // Longest matching path prefix wins, so mapped project roots cover their subdirectories.
  const manual = findManualSession(cwd, config.sessions);
  if (manual) {
    const key = sanitize(manual);
    return config.sessionPeerPrefix ? sanitize(`${config.peerName}_${key}`) : key;
  }

  if (!config.projectWorkspace) {
    const mapped = config.projectMappings?.[(await projectIdentity(cwd)).key];
    if (mapped) return sanitize(mapped);
  }

  // Priority 2: algorithmic derivation
  let key: string;
  if (strategy === "global") key = "global";
  else if (strategy === "pi-session") key = sanitize(`pi_${hash(cwd)}_${Date.now().toString(36)}`);
  else if (strategy === "per-directory") key = directoryKey(cwd);
  else if (strategy === "per-repo") key = (await repoBase(cwd)) ?? directoryKey(cwd);
  else {
    const repo = (await repoBase(cwd)) ?? directoryKey(cwd);
    const branch = await branchName(cwd);
    key = branch ? `${repo}__branch_${branch}` : repo;
  }

  return config.sessionPeerPrefix ? sanitize(`${config.peerName}_${key}`) : key;
};
