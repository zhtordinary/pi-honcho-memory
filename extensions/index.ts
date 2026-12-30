import { createHash } from "node:crypto";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  AgentEndEvent,
  BeforeAgentStartEvent,
  ContextEvent,
  ExtensionAPI,
  ExtensionContext,
  SessionStartEvent,
  SessionTreeEvent,
} from "@earendil-works/pi-coding-agent";
import { bootstrap, ensureSession, setActiveSessionKey, type HonchoHandles } from "./client.js";
import { registerCommands } from "./commands.js";
import {
  isEphemeralTestEnvironment,
  isSubagentProcess,
  resolveConfig,
  saveProjectMapping,
  saveSessionMapping,
  type HonchoConfig,
  type RecallMode,
} from "./config.js";
import { createMemoryContext, curatedMemorySessionKey, shouldRecallLongTermMemory, type MemoryContext } from "./context.js";
import {
  isCurrentMemoryContext,
  MEMORY_CONTEXT_MESSAGE_TYPE,
  MEMORY_CONTEXT_POLICY,
  MEMORY_CONTEXT_SOURCE,
  MEMORY_CONTEXT_VERSION,
} from "./memory-policy.js";
import { classifyProject, projectSessionKey, readProjectRegistry } from "./projects.js";
import {
  deriveSessionKey,
  findManualSession,
  isGeneratedDirectorySessionKey,
  projectCandidatesFor,
  projectIdentity,
  canonicalPath,
  type ProjectCandidate,
} from "./session.ts";
import { projectOutboxRoot } from "./project-workspace.js";
import { registerTools } from "./tools.js";
import { sanitizeCredentials, uploadStatusState, WriteScheduler, type UploadStatus } from "./upload.js";

const setStatus = (ctx: { mode?: string; ui: { setStatus(id: string, text: string): void } }, state: "off" | "connected" | "syncing" | "degraded" | "offline") => {
  const labels: Record<typeof state, string> = {
    off: "🧠 Honcho off",
    connected: "🧠 Honcho connected",
    syncing: "🧠 Honcho syncing",
    degraded: "🧠 Honcho connected · unconfirmed",
    offline: "🧠 Honcho offline",
  };
  try {
    // Once the session is replaced or reloaded every read on ctx throws, ctx.mode as well as ctx.ui.
    if (ctx.mode && ctx.mode !== "tui" && ctx.mode !== "rpc") return;
    ctx.ui.setStatus("honcho", labels[state]);
  } catch {
    // The session may have ended or been replaced while asynchronous initialization was running.
  }
};

const MIGRATION_DIR = join(homedir(), ".honcho", "migrations");
const MAX_MIGRATE_CHARS = 4000;

const migrateMemoryFiles = async (handles: HonchoHandles, cwd: string): Promise<void> => {
  const targetSessionKey = handles.sessionKey;
  if (!handles.config.enabled || !targetSessionKey) return;
  const markerPath = join(MIGRATION_DIR, createHash("sha256").update(targetSessionKey).digest("hex").slice(0, 16));
  try {
    await access(markerPath);
    return;
  } catch { /* marker doesn't exist, proceed */ }

  const filesToMigrate = ["MEMORY.md", "USER.md", "SOUL.md"];
  const conclusions: Array<{ content: string; sessionId: string }> = [];

  for (const filename of filesToMigrate) {
    try {
      const content = await readFile(join(cwd, filename), "utf8");
      const trimmed = sanitizeCredentials(content).trim();
      if (trimmed) {
        conclusions.push({
          content: `[Migrated from ${filename}]\n${trimmed.slice(0, MAX_MIGRATE_CHARS)}`,
          sessionId: curatedMemorySessionKey(targetSessionKey),
        });
      }
    } catch { /* file doesn't exist, skip */ }
  }

  if (conclusions.length > 0) {
    if (handles.sessionKey !== targetSessionKey) return;
    await ensureSession(handles);
    if (handles.sessionKey !== targetSessionKey) return;
    await handles.aiPeer.conclusionsOf(handles.userPeer).create(conclusions);
    await mkdir(MIGRATION_DIR, { recursive: true });
    await writeFile(markerPath, `migrated=${new Date().toISOString()}\n`, "utf8");
    if (handles.config.logging) {
      console.log(`[honcho-memory] Migrated ${conclusions.length} memory file(s) to Honcho.`);
    }
  }
};

const MEMORY_ATTEMPT_ENTRY = "honcho-memory-attempt";
const MEMORY_SCOPE_ENTRY = "honcho-memory-scope";
const CUSTOM_PROJECT_NAME_OPTION = "自定义项目名称（建立新的本地绑定）";
const SKIP_PROJECT_ENROLLMENT_OPTION = "本次跳过项目登记";

const projectCandidateLabel = (candidate: ProjectCandidate, recommended: boolean): string => {
  const source = candidate.source === "registry"
    ? "复用已登记项目"
    : candidate.source === "repository"
      ? "按仓库名建立本地绑定"
      : "按目录名建立本地绑定";
  return `${recommended ? "推荐" : "候选"}：${source}：${candidate.name}（${candidate.sessionKey}）`;
};

const nonMemoryReason = (ctx: Pick<ExtensionContext, "sessionManager">): string | null => {
  if (isSubagentProcess()) return "subagent";
  try {
    for (const entry of ctx.sessionManager.getEntries() as Array<{ type?: string; customType?: string }>) {
      if (entry.type !== "custom") continue;
      if (entry.customType === "pi-web:subagent") return "subagent";
      if (entry.customType === "pi-web:side") return "side-chat";
    }
  } catch {
    return null;
  }
  return null;
};

const isMainEnrollmentSession = (ctx: ExtensionContext): boolean => {
  if (!ctx.hasUI || (ctx.mode !== "tui" && ctx.mode !== "rpc")) return false;
  if (nonMemoryReason(ctx) || isEphemeralTestEnvironment(ctx.cwd)) return false;
  try {
    return !ctx.sessionManager.getHeader()?.parentSession;
  } catch {
    return false;
  }
};

type MemoryScope = { cwd: string; projectId: string | null; identity: string | null };

const connectionIdentity = (config: Pick<HonchoConfig, "baseURL" | "environment" | "workspace" | "peerName" | "aiPeer">): string =>
  createHash("sha256").update(JSON.stringify([config.baseURL ?? "", config.environment, config.workspace, config.peerName, config.aiPeer])).digest("hex");

const memoryScope = (value: unknown): MemoryScope | null => {
  if (!value || typeof value !== "object") return null;
  const scope = value as { cwd?: unknown; projectId?: unknown; identity?: unknown };
  if (typeof scope.cwd !== "string" || !scope.cwd || (scope.projectId !== null && typeof scope.projectId !== "string") ||
      typeof scope.identity !== "string" || !/^[a-f0-9]{64}$/.test(scope.identity)) return null;
  return { cwd: scope.cwd, projectId: scope.projectId, identity: scope.identity };
};

const sameMemoryScope = (left: MemoryScope | null, right: MemoryScope | null): boolean =>
  Boolean(left && right && left.identity && left.cwd === right.cwd && left.projectId === right.projectId && left.identity === right.identity);

const readSessionMemoryState = (ctx: Pick<ExtensionContext, "cwd" | "sessionManager">) => {
  let activeScope: MemoryScope = { cwd: ctx.cwd, projectId: null, identity: null };
  try {
    const entries = ctx.sessionManager.getEntries();
    const branch = ctx.sessionManager.getBranch();
    let attempted = Boolean(ctx.sessionManager.getHeader()?.parentSession);
    for (const entry of entries) {
      if (entry.type === "custom" && entry.customType === MEMORY_ATTEMPT_ENTRY) attempted = true;
      if (entry.type === "custom_message" && entry.customType === MEMORY_CONTEXT_MESSAGE_TYPE) attempted = true;
      if (entry.type !== "message" || entry.message.role !== "user") continue;
      const content = entry.message.content;
      const text = typeof content === "string" ? content : content.map((part: { type: string; text?: string }) => part.type === "text" ? part.text ?? "" : "").join("\n");
      if (shouldRecallLongTermMemory(text)) attempted = true;
    }
    for (const entry of branch) {
      if (entry.type !== "custom" || (entry.customType !== MEMORY_ATTEMPT_ENTRY && entry.customType !== MEMORY_SCOPE_ENTRY)) continue;
      const scope = memoryScope((entry.data as { scope?: unknown } | undefined)?.scope);
      if (scope && scope.cwd === ctx.cwd) activeScope = scope;
    }
    return { attempted, activeScope };
  } catch {
    return { attempted: true, activeScope };
  }
};

const restoreSessionMemoryContext = (
  ctx: Pick<ExtensionContext, "sessionManager">,
  memory: MemoryContext,
  expectedScope: MemoryScope | null,
): boolean => {
  try {
    const entries = ctx.sessionManager.buildContextEntries();
    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index];
      if (entry.type !== "custom_message" || !isCurrentMemoryContext(entry)) continue;
      const details = entry.details as { injectedPreferences?: unknown; snapshotScope?: unknown } | undefined;
      const snapshotScope = memoryScope(details?.snapshotScope);
      if (!sameMemoryScope(snapshotScope, expectedScope)) continue;
      return memory.restoreCachedContext(entry.content, details?.injectedPreferences);
    }
  } catch {
    // Session context may be unavailable during early startup.
  }
  return false;
};

export default function honchoMemory(pi: ExtensionAPI): void {
  let initializing: Promise<void> | null = null;
  let initializationGeneration = 0;
  let preferenceRecallAttempted = false;
  let activeScope: MemoryScope | null = null;
  let memoryIdentity: string | null = null;
  let sessionHandles: HonchoHandles | null = null;
  let currentConfig: HonchoConfig | null = null;
  let disabledReason: string | null = null;
  let enrollmentRequired = false;
  let enrollmentSkipped = false;
  let enrollmentInFlight: Promise<boolean> | null = null;
  let recallMode: RecallMode = "hybrid";
  let injectedPreferences: number | null = 0;
  let scheduler: WriteScheduler | null = null;
  const memoryContext = createMemoryContext();

  const connect = async (ctx: ExtensionContext, config: HonchoConfig, isCurrent = () => true): Promise<void> => {
    scheduler?.reset();
    scheduler = null;
    sessionHandles = null;
    memoryIdentity = connectionIdentity(config);
    recallMode = config.recallMode;
    const updateUploadStatus = (status: UploadStatus) => {
      if (!isCurrent()) return;
      setStatus(ctx, uploadStatusState(status));
    };
    const outboxRoot = config.projectWorkspace ? await projectOutboxRoot(ctx.cwd, memoryIdentity ?? connectionIdentity(config)) : undefined;
    if (!isCurrent()) return;
    scheduler = new WriteScheduler(config.writeFrequency, { onStatus: updateUploadStatus, outboxRoot });
    const handles = await bootstrap(config, ctx.cwd);
    if (!isCurrent()) return;
    currentConfig = config;
    sessionHandles = handles;
    if (!config.projectWorkspace) {
      migrateMemoryFiles(handles, ctx.cwd).catch((error) => {
        if (config.logging) {
          console.error("[honcho-memory] migration failed:", error instanceof Error ? error.message : error);
        }
      });
    }
    await scheduler.inspect(handles);
    const recovery = scheduler.recover(handles);
    recovery.catch((error) => {
      if (config.logging) {
        console.error("[honcho-memory] automatic outbox recovery failed:", error instanceof Error ? error.message : error);
      }
    });
  };

  const enrollProject = async (ctx: ExtensionContext, config: HonchoConfig): Promise<boolean> => {
    if (enrollmentInFlight) return enrollmentInFlight;
    enrollmentInFlight = (async () => {
      if (!isMainEnrollmentSession(ctx)) {
        enrollmentSkipped = true;
        disabledReason = "Project enrollment is disabled outside a real main session.";
        return false;
      }
      const projects = await readProjectRegistry();
      const { identity, candidates } = await projectCandidatesFor(ctx.cwd, projects, config.peerName, config.sessionPeerPrefix);
      const labels = new Map<string, ProjectCandidate>();
      const options = candidates.map((candidate, index) => {
        const label = projectCandidateLabel(candidate, index === 0);
        labels.set(label, candidate);
        return label;
      });
      options.push(CUSTOM_PROJECT_NAME_OPTION, SKIP_PROJECT_ENROLLMENT_OPTION);
      const selected = await ctx.ui.select("登记当前项目的长期记忆名称", options);
      if (!selected || selected === SKIP_PROJECT_ENROLLMENT_OPTION) {
        enrollmentSkipped = true;
        disabledReason = "本次已跳过项目登记；可用 /honcho:enroll 重新登记。";
        try {
          ctx.ui.notify("项目登记已取消，本次不会启用 Honcho；下次新建会话仍会询问。可用 /honcho:enroll 重新登记。", "warning");
        } catch { /* the UI may have closed with the dialog */ }
        return false;
      }

      let candidate = labels.get(selected);
      if (!candidate && selected === CUSTOM_PROJECT_NAME_OPTION) {
        const displayName = (await ctx.ui.input("正式项目名称", candidates[0]?.name ?? "项目"))?.trim() ?? "";
        if (!displayName) {
          enrollmentSkipped = true;
          disabledReason = "本次已跳过项目登记；可用 /honcho:enroll 重新登记。";
          try {
            ctx.ui.notify("项目登记已取消，本次不会启用 Honcho；下次新建会话仍会询问。可用 /honcho:enroll 重新登记。", "warning");
          } catch { /* the UI may have closed with the dialog */ }
          return false;
        }
        let id = displayName.toLocaleLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80);
        if (!id) {
          id = (await ctx.ui.input("项目 ID（仅英文、数字和短横线）", "project"))?.trim().toLocaleLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) ?? "";
        }
        if (!id) {
          enrollmentSkipped = true;
          disabledReason = "本次已跳过项目登记；可用 /honcho:enroll 重新登记。";
          try {
            ctx.ui.notify("项目登记已取消，本次不会启用 Honcho；下次新建会话仍会询问。可用 /honcho:enroll 重新登记。", "warning");
          } catch { /* the UI may have closed with the dialog */ }
          return false;
        }
        candidate = {
          id,
          name: displayName,
          sessionKey: projectSessionKey({ id, name: displayName }, config.peerName, config.sessionPeerPrefix),
          source: "directory",
        };
      }
      if (!candidate) {
        enrollmentSkipped = true;
        disabledReason = "项目登记未完成；可用 /honcho:enroll 重新登记。";
        try {
          ctx.ui.notify("项目登记未完成，本次不会启用 Honcho；可用 /honcho:enroll 重新登记。", "warning");
        } catch { /* the UI may have closed with the dialog */ }
        return false;
      }

      await saveProjectMapping(identity.key, candidate.sessionKey);
      await saveSessionMapping(identity.root, candidate.sessionKey);
      if (identity.root !== canonicalPath(ctx.cwd)) await saveSessionMapping(ctx.cwd, candidate.sessionKey);
      enrollmentRequired = false;
      enrollmentSkipped = false;
      disabledReason = null;
      return true;
    })();
    try {
      return await enrollmentInFlight;
    } finally {
      enrollmentInFlight = null;
    }
  };

  registerTools(pi, () => sessionHandles, () => recallMode, () => disabledReason);
  registerCommands(pi, {
    getHandles: () => sessionHandles,
    setHandles: handles => {
      sessionHandles = handles;
      currentConfig = handles?.config ?? currentConfig;
      memoryIdentity = handles ? connectionIdentity(handles.config) : null;
    },
    getScheduler: () => scheduler,
    getInjectedPreferences: () => injectedPreferences,
    getDisabledReason: () => disabledReason,
    waitForInitialization: async () => { await initializing; },
    connect: async (ctx: ExtensionContext) => {
      const config = await resolveConfig(ctx);
      if (!config.enabled || !config.apiKey) throw new Error("Honcho is not configured.");
      await connect(ctx, config);
    },
    requestEnrollment: async ctx => {
      const config = currentConfig ?? await resolveConfig(ctx);
      currentConfig = config;
      const identity = await projectIdentity(ctx.cwd);
      const derivedSessionKey = await deriveSessionKey(ctx.cwd, config.sessionStrategy, config);
      const needsEnrollment = !config.projectWorkspace
        && !findManualSession(ctx.cwd, config.sessions)
        && !config.projectMappings?.[identity.key]
        && isGeneratedDirectorySessionKey(derivedSessionKey, config.peerName, config.sessionPeerPrefix);
      if (!needsEnrollment) {
        enrollmentRequired = false;
        enrollmentSkipped = false;
        disabledReason = null;
        if (!sessionHandles && config.enabled && config.apiKey) await connect(ctx, config);
        ctx.ui.notify("当前项目已经使用正式 Honcho 名称，无需重新登记。", "info");
        return;
      }
      enrollmentSkipped = false;
      enrollmentRequired = true;
      if (!isMainEnrollmentSession(ctx)) {
        ctx.ui.notify("项目登记只允许在真实主会话中进行。", "warning");
        return;
      }
      if (await enrollProject(ctx, config)) {
        const refreshed = await resolveConfig(ctx);
        currentConfig = refreshed;
        await connect(ctx, refreshed);
        ctx.ui.notify(`项目已登记：${sessionHandles?.sessionKey ?? "已保存"}`, "info");
      }
    },
    setRecallMode: mode => { recallMode = mode; },
    memory: memoryContext,
  });

  const initialize = (ctx: ExtensionContext) => {
    const generation = ++initializationGeneration;
    const isCurrent = () => generation === initializationGeneration;
    initializing = (async () => {
      try {
        sessionHandles = null;
        currentConfig = null;
        disabledReason = null;
        enrollmentRequired = false;
        enrollmentSkipped = false;
        memoryIdentity = null;
        activeScope = null;
        memoryContext.clearCachedContext();
        memoryContext.clearRecallDiagnostics();
        const state = readSessionMemoryState(ctx);
        preferenceRecallAttempted = state.attempted;
        scheduler?.reset();
        scheduler = null;
        injectedPreferences = 0;

        const config = await resolveConfig(ctx);
        if (!isCurrent()) return;
        memoryIdentity = connectionIdentity(config);
        activeScope = { ...state.activeScope, identity: memoryIdentity };
        injectedPreferences = restoreSessionMemoryContext(ctx, memoryContext, activeScope) ? memoryContext.getRenderedPreferenceCount() : 0;
        const nonMemory = nonMemoryReason(ctx);
        const notConfigured = !config.apiKey && !config.baseURL;
        const explicitlyDisabled = (typeof process !== "undefined" && process.env.HONCHO_ENABLED === "false")
          || (!config.enabled && !notConfigured);
        if (nonMemory || explicitlyDisabled || notConfigured) {
          disabledReason = nonMemory
            ? `Honcho is disabled in ${nonMemory} sessions.`
            : explicitlyDisabled
              ? "Honcho is disabled in this environment."
              : null;
          setStatus(ctx, "off");
          return;
        }
        currentConfig = config;
        const identity = await projectIdentity(ctx.cwd);
        const derivedSessionKey = await deriveSessionKey(ctx.cwd, config.sessionStrategy, config);
        enrollmentRequired = !config.projectWorkspace
          && !findManualSession(ctx.cwd, config.sessions)
          && !config.projectMappings?.[identity.key]
          && isGeneratedDirectorySessionKey(derivedSessionKey, config.peerName, config.sessionPeerPrefix);
        if (enrollmentRequired) {
          disabledReason = "Project name confirmation required before Honcho can be used.";
          enrollmentSkipped = false;
          setStatus(ctx, "off");
          return;
        }
        await connect(ctx, config, isCurrent);
      } catch (error) {
        if (!isCurrent()) return;
        console.error("[honcho-memory] initialization failed:", error instanceof Error ? error.message : error);
        setStatus(ctx, "offline");
      } finally {
        if (isCurrent()) initializing = null;
      }
    })();
  };

  pi.on("session_start", async (_event: SessionStartEvent, ctx: ExtensionContext) => {
    initialize(ctx);
  });

  pi.on("session_tree", async (_event: SessionTreeEvent, ctx: ExtensionContext) => {
    const state = readSessionMemoryState(ctx);
    preferenceRecallAttempted = state.attempted;
    activeScope = { ...state.activeScope, identity: memoryIdentity };
    memoryContext.clearCachedContext();
    injectedPreferences = restoreSessionMemoryContext(ctx, memoryContext, activeScope) ? memoryContext.getRenderedPreferenceCount() : 0;
  });

  pi.on("before_agent_start", async (event: BeforeAgentStartEvent, ctx: ExtensionContext) => {
    if (event.messageType === "custom") return;
    if (initializing) await initializing;
    if (nonMemoryReason(ctx)) return;
    const prompt = "prompt" in event ? event.prompt : "";
    const projects = await readProjectRegistry();
    const classified = classifyProject(prompt, projects);

    if (!sessionHandles && enrollmentRequired && !enrollmentSkipped) {
      try {
        if (classified) {
          const config = currentConfig ?? await resolveConfig(ctx);
          await connect(ctx, config);
          enrollmentRequired = false;
          disabledReason = null;
        } else if (shouldRecallLongTermMemory(prompt)) {
          const config = currentConfig ?? await resolveConfig(ctx);
          if (await enrollProject(ctx, config)) {
            const refreshed = await resolveConfig(ctx);
            currentConfig = refreshed;
            await connect(ctx, refreshed);
          }
        }
      } catch (error) {
        disabledReason = "Project enrollment could not be completed.";
        if (currentConfig?.logging) {
          console.error("[honcho-memory] project enrollment failed:", error instanceof Error ? error.message : error);
        }
      }
    }
    if (!sessionHandles) return;

    const previousScope = activeScope && activeScope.cwd === ctx.cwd ? activeScope : { cwd: ctx.cwd, projectId: null, identity: memoryIdentity };
    const nextScope = { cwd: ctx.cwd, projectId: classified?.id ?? previousScope.projectId, identity: memoryIdentity };
    if (!sameMemoryScope(activeScope, nextScope)) {
      activeScope = nextScope;
      if (preferenceRecallAttempted) pi.appendEntry(MEMORY_SCOPE_ENTRY, { scope: activeScope });
      memoryContext.clearCachedContext();
      injectedPreferences = restoreSessionMemoryContext(ctx, memoryContext, activeScope) ? memoryContext.getRenderedPreferenceCount() : 0;
    }

    const attempt = !preferenceRecallAttempted && shouldRecallLongTermMemory(prompt);
    if (attempt) {
      // Persist before contacting Honcho so an interrupted request cannot trigger another recall.
      pi.appendEntry(MEMORY_ATTEMPT_ENTRY, { scope: activeScope });
      preferenceRecallAttempted = true;
    }

    const handles = sessionHandles;
    if (!handles) return;
    const project = classified ?? projects.find(item => item.id === activeScope?.projectId) ?? null;
    const desiredSessionKey = project
      ? projectSessionKey(project, handles.config.peerName, handles.config.sessionPeerPrefix)
      : handles.sessionKey;
    if (handles.sessionKey && desiredSessionKey && handles.sessionKey !== desiredSessionKey) {
      setActiveSessionKey(handles, desiredSessionKey);
      await scheduler?.inspect(handles);
      const recovery = scheduler?.recover(handles);
      recovery?.catch((error) => {
        if (handles.config.logging) {
          console.error("[honcho-memory] automatic session recovery failed:", error instanceof Error ? error.message : error);
        }
      });
    }
    if (!attempt || recallMode === "tools" || !handles.sessionKey) return;

    await memoryContext.refreshLongTermMemory(handles, prompt, project);
    const memory = memoryContext.renderCachedContext(handles.config.contextTokens);
    injectedPreferences = memoryContext.getRenderedPreferenceCount();
    if (!memory) return;
    return {
      message: {
        customType: MEMORY_CONTEXT_MESSAGE_TYPE,
        content: memory,
        display: true,
        details: {
          source: MEMORY_CONTEXT_SOURCE,
          policy: MEMORY_CONTEXT_POLICY,
          version: MEMORY_CONTEXT_VERSION,
          injectedPreferences,
          snapshotScope: activeScope,
        },
      },
    };
  });

  // Only the snapshot belonging to the current verified scope may enter model context.
  // Side sessions retain the parent card when their inherited scope matches exactly.
  pi.on("context", (event: ContextEvent) => {
    let snapshot = -1;
    if (recallMode !== "tools") {
      for (let index = 0; index < event.messages.length; index++) {
        const message = event.messages[index] as { customType?: string; details?: unknown };
        const details = message.details as { snapshotScope?: unknown } | undefined;
        if (isCurrentMemoryContext(message) && sameMemoryScope(memoryScope(details?.snapshotScope), activeScope)) {
          snapshot = index;
          break;
        }
      }
    }
    return {
      messages: event.messages.filter((message: ContextEvent["messages"][number], index: number) =>
        (message as { customType?: string }).customType !== MEMORY_CONTEXT_MESSAGE_TYPE || index === snapshot),
    };
  });

  pi.on("agent_end", async (event: AgentEndEvent, ctx: ExtensionContext) => {
    const handles = sessionHandles;
    if (!handles) return;
    if (!handles.config.saveMessages || nonMemoryReason(ctx)) return;
    if (!(scheduler?.hasUploadableTurn(handles, event.messages) ?? false)) return;

    // Lazily create the Honcho session only when a real turn is ready to upload.
    // If it fails, onTurnEnd still retains the sanitized turn in the outbox.
    try {
      await ensureSession(handles);
    } catch {
      // Continue so the scheduler can persist evidence for later recovery.
    }

    setStatus(ctx, "syncing");
    try {
      await scheduler?.onTurnEnd(handles, event.messages);
      const recovery = scheduler?.recover(handles);
      recovery?.catch((error) => {
        if (handles.config.logging) {
          console.error("[honcho-memory] automatic turn recovery failed:", error instanceof Error ? error.message : error);
        }
      });
    } catch (error) {
      if (handles.config.logging) {
        console.error("[honcho-memory] upload failed:", error instanceof Error ? error.message : error);
      }
      setStatus(ctx, "offline");
    }
  });

  const flush = async () => {
    await scheduler?.flush();
  };

  pi.on("session_shutdown", flush);
  pi.on("session_before_switch", flush);
  pi.on("session_before_fork", flush);
  pi.on("session_before_compact", flush);
}
