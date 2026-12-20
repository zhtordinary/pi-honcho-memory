import type { HonchoHandles } from "./client.js";
import { projectSearchQuery, type SemanticProject } from "./projects.ts";
import { legacySessionKeysFor } from "./session.ts";
import {
  INJECTABLE_MEMORY_LEVEL_SET,
  INJECTABLE_MEMORY_PATTERN_TYPE,
  injectableMemoryFilters,
} from "./memory-policy.js";

const sanitizeSessionKey = (value: string): string => value.replace(/[^a-zA-Z0-9_-]/g, "_");
export const curatedMemorySessionKey = (sessionKey: string): string =>
  sanitizeSessionKey(`curated_${sessionKey}`);
export const globalCuratedMemorySessionKey = (): string => "curated_global";

// Automatic recall must stay inside the explicit global preference session or active project session.
export const LONG_TERM_MEMORY_MAX_DISTANCE = 0.35;
const PROJECT_MEMORY_MAX_DISTANCE = 0.30;

interface ConclusionResult {
  id?: unknown;
  content?: unknown;
  level?: unknown;
  session_id?: unknown;
  sessionId?: unknown;
  distance?: unknown;
  metadata?: { pattern_type?: unknown };
  internal_metadata?: { pattern_type?: unknown };
}

export interface MemoryRecallDiagnostic {
  query: string;
  recallQuery: string;
  project: { id: string; name: string } | null;
  activeSession: string;
  sessionFilters: Array<{ sessionId: string; filters: Record<string, unknown> }>;
  distance: number;
  candidateCount: number;
  eligibleCount: number;
  injectedCount: number;
  injected: string[];
  candidates: Array<{
    id: string | null;
    sessionId: string;
    level: string | null;
    distance: number | null;
    content: string;
  }>;
  skippedReason?: string;
  error?: string;
  durationMs: number;
}

interface MemoryState {
  cachedMemory: string | null;
  preferenceStarts: number[] | null;
  restoredPreferenceCount: number | null;
  renderedPreferenceCount: number | null;
  lastRecallDiagnostics: MemoryRecallDiagnostic | null;
}

const newMemoryState = (): MemoryState => ({
  cachedMemory: null, preferenceStarts: [], restoredPreferenceCount: null,
  renderedPreferenceCount: 0, lastRecallDiagnostics: null,
});
const defaultState = newMemoryState();
export const getRenderedPreferenceCount = (state = defaultState): number | null => state.renderedPreferenceCount;
export const getLastRecallDiagnostics = (state = defaultState): MemoryRecallDiagnostic | null => state.lastRecallDiagnostics;
export const clearRecallDiagnostics = (state = defaultState): void => { state.lastRecallDiagnostics = null; };
const LOW_INFORMATION_PROMPT = /^(?:你好|您好|嗨|hello|hi|hey|继续(?:处理|推进|执行)?|好的|收到|谢谢|在吗|ok|okay)[\s.!！?？,，。]*$/iu;

export const shouldRecallLongTermMemory = (query: string): boolean => {
  const normalized = query.trim();
  return normalized.length > 0 && !LOW_INFORMATION_PROMPT.test(normalized);
};

const normalizeBaseURL = (value: string): string => value.replace(/\/+$/, "");

const queryConclusionEndpoint = async (
  handles: HonchoHandles,
  query: string,
  filters: Record<string, unknown>,
  distance: number,
): Promise<ConclusionResult[]> => {
  const endpoint = `${normalizeBaseURL(handles.honcho.baseURL)}/v3/workspaces/${encodeURIComponent(handles.config.workspace)}/conclusions/query`;
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(handles.config.apiKey ? { Authorization: `Bearer ${handles.config.apiKey}` } : {}),
    },
    body: JSON.stringify({
      query: query.trim().slice(0, handles.config.dialecticMaxInputChars),
      top_k: handles.config.searchLimit,
      distance,
      filters,
    }),
  });

  if (!response.ok) throw new Error(`Honcho conclusions query failed: HTTP ${response.status}`);
  const payload = await response.json() as unknown;
  return Array.isArray(payload) ? payload as ConclusionResult[] : [];
};

interface NormalizedConclusion {
  content: string;
  entry: ConclusionResult;
}

const normalizeConclusionEntries = (
  payloads: ConclusionResult[],
  allowedLevels?: ReadonlySet<string>,
  requirePreferenceMetadata = false,
): NormalizedConclusion[] => {
  const seen = new Set<string>();
  const normalized: NormalizedConclusion[] = [];
  for (const entry of payloads) {
    if (allowedLevels && (typeof entry.level !== "string" || !allowedLevels.has(entry.level))) continue;
    if (requirePreferenceMetadata) {
      const metadata = entry.metadata ?? entry.internal_metadata;
      // The current conclusions API omits internal metadata from responses;
      // the server-side metadata filter remains authoritative in that case.
      if (metadata && metadata.pattern_type !== INJECTABLE_MEMORY_PATTERN_TYPE) continue;
    }
    const content = typeof entry.content === "string" ? entry.content.trim() : "";
    if (!content || seen.has(content)) continue;
    seen.add(content);
    normalized.push({ content, entry });
  }
  return normalized;
};

const normalizeConclusions = (
  payloads: ConclusionResult[],
  allowedLevels?: ReadonlySet<string>,
  requirePreferenceMetadata = false,
): string[] => normalizeConclusionEntries(payloads, allowedLevels, requirePreferenceMetadata)
  .map(({ content }) => content);

interface AutomaticMemoryScope {
  sessionId: string;
  filters: Record<string, unknown>;
  allowedLevels: ReadonlySet<string>;
  requirePreferenceMetadata: boolean;
}

const automaticMemoryScopes = (handles: HonchoHandles): AutomaticMemoryScope[] => {
  const identityFilters = {
    observer_id: handles.aiPeer.id,
    observed_id: handles.userPeer.id,
  };
  const activeAndLegacy = [
    handles.sessionKey,
    ...legacySessionKeysFor(handles.sessionKey, handles.baseSessionKey ?? handles.sessionKey, handles.cwd, handles.config),
  ];
  return [
    {
      sessionId: globalCuratedMemorySessionKey(),
      filters: { ...identityFilters, session_id: globalCuratedMemorySessionKey(), level: "explicit" },
      allowedLevels: new Set(["explicit"]),
      requirePreferenceMetadata: false,
    },
    ...activeAndLegacy.map((sessionId) => ({
      sessionId,
      filters: { ...identityFilters, session_id: sessionId, ...injectableMemoryFilters() },
      allowedLevels: INJECTABLE_MEMORY_LEVEL_SET,
      requirePreferenceMetadata: true,
    })),
  ];
};

const diagnosticProject = (project?: SemanticProject | null): { id: string; name: string } | null =>
  project ? { id: project.id, name: project.name } : null;

const asString = (value: unknown): string | null => typeof value === "string" && value ? value : null;
const asNumber = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

/** Query only explicit global preferences and preference observations from the active project session. */
export const queryLongTermConclusions = async (
  handles: HonchoHandles,
  query: string,
  project?: SemanticProject | null,
  state = defaultState,
): Promise<string[]> => {
  const trimmedQuery = query.trim();
  if (handles.config.enabled === false || !handles.sessionKey || !trimmedQuery) return [];

  const started = Date.now();
  const recallQuery = trimmedQuery.slice(0, handles.config.dialecticMaxInputChars);
  const scopes = automaticMemoryScopes(handles);
  const sessionFilters = scopes.map(({ sessionId, filters }) => ({ sessionId, filters }));
  const diagnosticBase = {
    query: trimmedQuery,
    recallQuery,
    project: diagnosticProject(project),
    activeSession: handles.sessionKey,
    sessionFilters,
    distance: LONG_TERM_MEMORY_MAX_DISTANCE,
  };

  try {
    const scopedResults = await Promise.all(scopes.map(async (scope) => {
      const payload = await queryConclusionEndpoint(handles, recallQuery, scope.filters, LONG_TERM_MEMORY_MAX_DISTANCE);
      return {
        payload: payload.map((entry) => ({ ...entry, requestedSessionId: scope.sessionId })),
        normalized: normalizeConclusionEntries(payload, scope.allowedLevels, scope.requirePreferenceMetadata),
      };
    }));
    const payloads = scopedResults.flatMap(({ payload }) => payload);
    const normalized: NormalizedConclusion[] = [];
    const seen = new Set<string>();
    for (const { normalized: scoped } of scopedResults) {
      for (const item of scoped) {
        if (seen.has(item.content)) continue;
        seen.add(item.content);
        normalized.push(item);
      }
    }
    const conclusions = normalized.slice(0, handles.config.searchLimit);
    const injected = conclusions.map(({ content }) => content);
    state.lastRecallDiagnostics = {
      ...diagnosticBase,
      candidateCount: payloads.length,
      eligibleCount: normalized.length,
      injectedCount: injected.length,
      injected,
      candidates: payloads.map((entry) => ({
        id: asString(entry.id),
        sessionId: asString(entry.session_id) ?? asString(entry.sessionId) ?? entry.requestedSessionId,
        level: asString(entry.level),
        distance: asNumber(entry.distance),
        content: typeof entry.content === "string" ? entry.content.trim() : "",
      })),
      durationMs: Date.now() - started,
    };
    return injected;
  } catch (error) {
    state.lastRecallDiagnostics = {
      ...diagnosticBase,
      candidateCount: 0,
      eligibleCount: 0,
      injectedCount: 0,
      injected: [],
      candidates: [],
      error: error instanceof Error ? error.message : String(error),
      durationMs: Date.now() - started,
    };
    throw error;
  }
};

/** Query the explicitly selected project sessions for manual memory tools. */
export const queryProjectConclusions = async (handles: HonchoHandles, query: string): Promise<string[]> => {
  if (handles.config.enabled === false || !handles.sessionKey || !query.trim()) return [];

  const projectSessions = [
    handles.sessionKey,
    ...legacySessionKeysFor(handles.sessionKey, handles.baseSessionKey ?? handles.sessionKey, handles.cwd, handles.config),
  ];
  const sessionIds = [...new Set(projectSessions.flatMap((sessionKey) => [
    curatedMemorySessionKey(sessionKey),
    sessionKey,
  ]))];
  const payloads = await Promise.all(sessionIds.map((sessionId) => queryConclusionEndpoint(handles, query, {
    observer_id: handles.aiPeer.id,
    observed_id: handles.userPeer.id,
    session_id: sessionId,
  }, PROJECT_MEMORY_MAX_DISTANCE)));
  return normalizeConclusions(payloads.flat()).slice(0, handles.config.searchLimit);
};

const MEMORY_CONTEXT_HEADER = "[Persistent memory]\nRelevant long-term preferences:\n";

// ponytail: provider-neutral token estimate; replace with provider tokenizer only if measured bounds matter.
const approximateCharTokens = (char: string): number => {
  const codePoint = char.codePointAt(0) ?? 0;
  const isWide = (codePoint >= 0x2e80 && codePoint <= 0x9fff)
    || (codePoint >= 0xf900 && codePoint <= 0xfaff)
    || (codePoint >= 0x20000 && codePoint <= 0x2ffff)
    || codePoint >= 0x1f000;
  if (isWide) return 1;
  if (/[A-Za-z0-9]/.test(char) || /\s/u.test(char)) return 0.25;
  return 0.75;
};

export const approximateTokenCount = (text: string): number =>
  Math.ceil([...text].reduce((sum, char) => sum + approximateCharTokens(char), 0));

export const clearCachedContext = (state = defaultState): void => {
  state.cachedMemory = null;
  state.preferenceStarts = [];
  state.restoredPreferenceCount = null;
  state.renderedPreferenceCount = 0;
};

export const restoreCachedContext = (content: unknown, count?: unknown, state = defaultState): boolean => {
  if (typeof content !== "string" || !content.startsWith(MEMORY_CONTEXT_HEADER)) return false;
  const body = content.slice(MEMORY_CONTEXT_HEADER.length).trim();
  if (!body) return false;
  state.cachedMemory = body;
  state.preferenceStarts = null;
  state.restoredPreferenceCount = typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 ? count : null;
  state.renderedPreferenceCount = state.restoredPreferenceCount;
  return true;
};

export const refreshLongTermMemory = async (
  handles: HonchoHandles,
  query: string,
  project?: SemanticProject | null,
  state = defaultState,
): Promise<void> => {
  clearCachedContext(state);
  if (!shouldRecallLongTermMemory(query)) {
    state.lastRecallDiagnostics = {
      query: query.trim(),
      recallQuery: "",
      project: diagnosticProject(project),
      activeSession: handles.sessionKey,
      sessionFilters: [],
      distance: LONG_TERM_MEMORY_MAX_DISTANCE,
      candidateCount: 0,
      eligibleCount: 0,
      injectedCount: 0,
      injected: [],
      candidates: [],
      skippedReason: "low-information-prompt",
      durationMs: 0,
    };
    return;
  }

  try {
    const recallQuery = project ? projectSearchQuery(query, project) : query;
    const conclusions = await queryLongTermConclusions(handles, recallQuery, project, state);
    if (state.lastRecallDiagnostics) {
      state.lastRecallDiagnostics = {
        ...state.lastRecallDiagnostics,
        query: query.trim(),
        recallQuery,
        project: diagnosticProject(project),
      };
    }
    let offset = 0;
    const entries = conclusions.map((content, index) => {
      state.preferenceStarts?.push(offset);
      const entry = `${index + 1}. ${content}`;
      offset += entry.length + 2;
      return entry;
    });
    state.cachedMemory = entries.length > 0 ? entries.join("\n\n") : null;
    if (state.lastRecallDiagnostics) {
      state.lastRecallDiagnostics = {
        ...state.lastRecallDiagnostics,
        injectedCount: entries.length,
        injected: conclusions,
      };
    }
  } catch (error) {
    console.error("[honcho-memory] long-term memory refresh failed:", error instanceof Error ? error.message : error);
  }
};

const truncateText = (text: string, maxTokens: number): string => {
  if (approximateTokenCount(text) <= maxTokens) return text;
  const marker = "\n...[truncated]...\n";
  const budget = Math.max(1, maxTokens - approximateTokenCount(marker));
  let used = 0;
  let end = 0;
  for (const char of text) {
    const next = used + approximateCharTokens(char);
    if (next > budget) break;
    used = next;
    end += char.length;
  }
  return `${text.slice(0, end)}${marker}`;
};

export const renderCachedContext = (contextTokens: number, state = defaultState): string | null => {
  if (!state.cachedMemory) return null;
  const maxTokens = Math.max(1, Math.floor(contextTokens));
  const body = truncateText(state.cachedMemory, Math.max(1, maxTokens - approximateTokenCount(MEMORY_CONTEXT_HEADER)));
  const visibleLength = body === state.cachedMemory ? body.length : body.length - "\n...[truncated]...\n".length;
  state.renderedPreferenceCount = state.preferenceStarts
    ? state.preferenceStarts.filter(start => start < visibleLength).length
    : body === state.cachedMemory ? state.restoredPreferenceCount : null;
  return `${MEMORY_CONTEXT_HEADER}${body}`;
};

export const createMemoryContext = () => {
  const state = newMemoryState();
  return {
    clearCachedContext: () => clearCachedContext(state),
    clearRecallDiagnostics: () => clearRecallDiagnostics(state),
    getLastRecallDiagnostics: () => getLastRecallDiagnostics(state),
    getRenderedPreferenceCount: () => getRenderedPreferenceCount(state),
    refreshLongTermMemory: (handles: HonchoHandles, query: string, project?: SemanticProject | null) => refreshLongTermMemory(handles, query, project, state),
    renderCachedContext: (tokens: number) => renderCachedContext(tokens, state),
    restoreCachedContext: (content: unknown, count?: unknown) => restoreCachedContext(content, count, state),
  };
};

export type MemoryContext = ReturnType<typeof createMemoryContext>;
