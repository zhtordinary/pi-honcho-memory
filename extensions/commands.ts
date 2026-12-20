import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Honcho } from "./dependencies.js";
import type { HonchoHandles } from "./client.js";
import { normalizeRecallMode, resolveConfig, saveConfig, saveSessionMapping, type RecallMode } from "./config.js";
import { globalCuratedMemorySessionKey, type MemoryContext } from "./context.js";
import { deriveSessionKey, findManualSession, legacySessionKeysFor } from "./session.js";
import { sanitizeCredentials, type WriteScheduler } from "./upload.js";

const parseCsv = (value: string | undefined, fallback: string[]): string[] => {
  if (!value) return fallback;
  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
};

interface CommandState {
  getHandles(): HonchoHandles | null;
  setHandles(handles: HonchoHandles | null): void;
  getScheduler(): WriteScheduler | null;
  getInjectedPreferences(): number | null;
  getDisabledReason?(): string | null;
  waitForInitialization?(): Promise<void>;
  connect(ctx: ExtensionContext): Promise<void>;
  requestEnrollment(ctx: ExtensionCommandContext): Promise<void>;
  setRecallMode(mode: RecallMode): void;
  memory: MemoryContext;
}

const statusText = async (ctx: ExtensionContext, state: CommandState): Promise<string> => {
  const handles = state.getHandles();
  const config = handles?.config ?? await resolveConfig(ctx);
  const scheduler = state.getScheduler();
  const injectedPreferences = state.getInjectedPreferences();
  const cache = state.memory.renderCachedContext(config.contextTokens);
  const recall = state.memory.getLastRecallDiagnostics();
  const manualSession = findManualSession(ctx.cwd, config.sessions);
  const sessionSource = manualSession ? `manual:${manualSession}` : "derived";
  const legacyAliases = handles
    ? legacySessionKeysFor(handles.sessionKey, handles.baseSessionKey ?? handles.sessionKey, ctx.cwd, config)
    : [];
  const recallSummary = recall
    ? recall.skippedReason
      ? `skipped (${recall.skippedReason})`
      : `${recall.injectedCount}/${recall.candidateCount} injected from ${recall.sessionFilters.map(({ sessionId }) => sessionId).join(", ")}`
    : "none";
  const recallFilters = recall
    ? JSON.stringify(recall.sessionFilters.map(({ sessionId, filters }) => ({ sessionId, filters })))
    : "none";
  const recallSources = recall
    ? JSON.stringify(recall.candidates.map(({ sessionId, level, distance }) => ({ sessionId, level, distance })))
    : "none";
  const recallEntries = recall?.injected.length
    ? recall.injected.map((entry, index) => `${index + 1}. ${entry.replace(/\s+/gu, " ").slice(0, 180)}`).join(" | ")
    : "none";
  const disabledReason = state.getDisabledReason?.();
  return [
    `Enabled: ${config.enabled ? "yes" : "no"}`,
    ...(disabledReason ? [`Disabled reason: ${disabledReason}`] : []),
    `Connected: ${handles ? "yes" : "no"}`,
    `Workspace: ${config.workspace}`,
    `Peer: ${config.peerName}`,
    `AI peer: ${config.aiPeer}`,
    `Linked hosts: ${config.linkedHosts.length > 0 ? config.linkedHosts.join(", ") : "none"}`,
    `Strategy: ${config.sessionStrategy}`,
    `Recall mode: ${config.recallMode}`,
    `Write frequency: ${config.writeFrequency}`,
    "Injection: once per session family",
    `Injected preference items: ${injectedPreferences === null ? 'unknown (restored history)' : injectedPreferences} (limit ${config.searchLimit}, budget ${config.contextTokens} tokens)`,
    `Recall candidates: curated_global explicit + active session inductive/preference; see diagnostics for filters`,
    `Dialectic dynamic: ${config.dialecticDynamic ? "on" : "off"}`,
    `Reasoning level: ${config.reasoningLevel}${config.reasoningLevelCap ? ` (cap: ${config.reasoningLevelCap})` : ""}`,
    `Max message length: ${config.maxMessageLength}`,
    `Save messages: ${config.saveMessages ? "yes" : "no"}`,
    `Session key: ${handles?.sessionKey ?? "uninitialized"} (${sessionSource})`,
    `Legacy read aliases: ${legacyAliases.length > 0 ? legacyAliases.join(", ") : "none"}`,
    `Cache: ${cache ? `${cache.length} chars` : "empty"}`,
    `Last recall: ${recallSummary}`,
    `Recall query: ${recall?.query || "none"}`,
    `Recall distance: ${recall?.distance ?? "none"}`,
    `Recall filters: ${recallFilters}`,
    `Recall sources: ${recallSources}`,
    `Recall entries: ${recallEntries}`,
    `Uploads: ${scheduler ? `${scheduler.status.pending} pending, ${scheduler.status.failed} unconfirmed` : "unavailable"}`,
    `Upload error: ${scheduler?.status.error ?? "none"}`,
  ].join("\n");
};

export const registerCommands = (pi: ExtensionAPI, state: CommandState): void => {
  const registerCommand = (name: string, command: {
    description: string;
    handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> | void;
  }): void => {
    pi.registerCommand(name, {
      ...command,
      handler: async (args: string, ctx: ExtensionCommandContext) => {
        await state.waitForInitialization?.();
        await command.handler(args, ctx);
      },
    });
  };

  registerCommand("honcho:status", {
    description: "Show Honcho connection and cache status",
    handler: async (_args: string, ctx: ExtensionCommandContext) => {
      const handles = state.getHandles();
      const scheduler = state.getScheduler();
      if (handles && scheduler) await scheduler.inspect(handles);
      ctx.ui.notify(await statusText(ctx, state), "info");
    }
  });

  registerCommand("honcho:retry", {
    description: "Reconcile retained uploads; resend missing messages only after confirmation",
    handler: async (_args: string, ctx: ExtensionCommandContext) => {
      const handles = state.getHandles();
      const scheduler = state.getScheduler();
      if (!handles || !scheduler) {
        ctx.ui.notify("Honcho upload scheduler is unavailable.", "warning");
        return;
      }
      await scheduler.retry(handles);
      if (scheduler.status.failed > 0) {
        const confirmed = await ctx.ui.confirm("Retry unconfirmed Honcho uploads?",
          "The server may have accepted a timed-out request. Missing messages will be checked again before resend; a still-running server write can cause duplicates. Keep the local evidence if unsure.");
        if (confirmed) await scheduler.retry(handles, true);
      }
      ctx.ui.notify(await statusText(ctx, state), scheduler.status.failed > 0 ? "warning" : "info");
    },
  });

  registerCommand("honcho:enroll", {
    description: "Register the current project with a confirmed Honcho session name",
    handler: async (_args: string, ctx: ExtensionCommandContext) => {
      await state.requestEnrollment(ctx);
    },
  });

  registerCommand("honcho:setup", {
    description: "Interactive first-time setup for Honcho in PI",
    handler: async (_args: string, ctx: ExtensionCommandContext) => {
      const disabledReason = state.getDisabledReason?.();
      if (disabledReason) {
        ctx.ui.notify(disabledReason, "warning");
        return;
      }
      const existing = await resolveConfig(ctx);
      if (existing.projectWorkspace) {
        ctx.ui.notify("Global Honcho setup is unavailable in an isolated project.", "warning");
        return;
      }
      const maskedKey = existing.apiKey ? `${existing.apiKey.slice(0, 6)}...` : "hch-...";
      const apiKeyInput = await ctx.ui.input("Honcho API key", maskedKey);
      const apiKey = apiKeyInput === maskedKey ? existing.apiKey : apiKeyInput;
      if (!apiKey) {
        ctx.ui.notify("Setup cancelled: API key is required.", "warning");
        return;
      }
      const peerName = await ctx.ui.input("Your peer name", existing.peerName);
      const workspace = await ctx.ui.input("Honcho workspace", existing.workspace);
      const aiPeer = await ctx.ui.input("AI peer name", existing.aiPeer);
      const endpoint = await ctx.ui.input("Endpoint (optional)", existing.baseURL ?? "");
      const linkedHosts = await ctx.ui.input(
        "Linked hosts (comma-separated, optional)",
        existing.linkedHosts.join(", "),
      );
      const strategyInput = await ctx.ui.input(
        "Session strategy (per-directory / git-branch / pi-session)",
        existing.sessionStrategy,
      );
      await saveConfig({
        apiKey,
        peerName: peerName ?? existing.peerName,
        workspace: workspace ?? existing.workspace,
        aiPeer: aiPeer ?? existing.aiPeer,
        endpoint: endpoint || undefined,
        linkedHosts: parseCsv(linkedHosts, existing.linkedHosts),
        sessionStrategy:
          strategyInput === "git-branch" || strategyInput === "pi-session" || strategyInput === "per-directory"
            ? strategyInput
            : existing.sessionStrategy,
      });
      await state.connect(ctx);
      await state.requestEnrollment(ctx);
      ctx.ui.notify("Honcho setup saved and connection initialized.", "info");
    }
  });

  registerCommand("honcho:config", {
    description: "Show the current effective Honcho config for PI",
    handler: async (_args: string, ctx: ExtensionCommandContext) => {
      const config = await resolveConfig(ctx);
      const safe = { ...config, apiKey: config.apiKey ? `${config.apiKey.slice(0, 6)}...redacted` : undefined };
      ctx.ui.notify(JSON.stringify(safe, null, 2), "info");
    }
  });

  registerCommand("honcho:interview", {
    description: "Save a durable global work preference through a short interview",
    handler: async (_args: string, ctx: ExtensionCommandContext) => {
      const disabledReason = state.getDisabledReason?.();
      if (disabledReason) {
        ctx.ui.notify(disabledReason, "warning");
        return;
      }
      const handles = state.getHandles();
      if (!handles) {
        ctx.ui.notify("Connect Honcho first with /honcho:setup.", "warning");
        return;
      }
      const rawPreference = await ctx.ui.input("What should PI remember about how you like to work?");
      if (!rawPreference) {
        ctx.ui.notify("Interview cancelled.", "warning");
        return;
      }
      const preference = sanitizeCredentials(rawPreference).trim();
      if (!preference) {
        ctx.ui.notify("Interview cancelled.", "warning");
        return;
      }
      const curatedSession = await handles.honcho.session(globalCuratedMemorySessionKey());
      await handles.aiPeer.conclusionsOf(handles.userPeer).create({
        content: `User preference: ${preference}`,
        sessionId: curatedSession,
      });
      ctx.ui.notify("Saved global preference to Honcho.", "info");
    }
  });

  registerCommand("honcho:doctor", {
    description: "Run a quick Honcho preflight for config, connectivity, and session mapping",
    handler: async (_args: string, ctx: ExtensionCommandContext) => {
      const disabledReason = state.getDisabledReason?.();
      const config = await resolveConfig(ctx);
      const checks: string[] = [];

      checks.push(`api_key: ${config.apiKey ? "ok" : "missing"}`);
      checks.push(`workspace: ${config.workspace}`);
      checks.push(`session_strategy: ${config.sessionStrategy}`);
      checks.push(`linked_hosts: ${config.linkedHosts.length > 0 ? config.linkedHosts.join(", ") : "none"}`);
      if (disabledReason) {
        ctx.ui.notify([...checks, `connectivity: skipped (${disabledReason})`].join("\n"), "warning");
        return;
      }

      if (!config.enabled || !config.apiKey) {
        ctx.ui.notify([...checks, "connectivity: skipped (Honcho not configured)"].join("\n"), "warning");
        return;
      }

      try {
        const honcho = new Honcho({ apiKey: config.apiKey, baseURL: config.baseURL, workspaceId: config.workspace, environment: config.environment });
        const sessionKey = await deriveSessionKey(ctx.cwd, config.sessionStrategy, config);
        await Promise.all([
          honcho.peer(config.peerName),
          honcho.peer(config.aiPeer),
        ]);
        checks.push(`connectivity: ok`);
        checks.push(`session_key: ${sessionKey}`);
        ctx.ui.notify(checks.join("\n"), "info");
      } catch (error) {
        checks.push(`connectivity: failed`);
        checks.push(`error: ${error instanceof Error ? error.message : String(error)}`);
        ctx.ui.notify(checks.join("\n"), "error");
      }
    }
  });

  registerCommand("honcho:mode", {
    description: "Switch recall mode (hybrid / context / tools)",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const mode = normalizeRecallMode(args?.trim());
      state.setRecallMode(mode);
      ctx.ui.notify(`Recall mode set to: ${mode}`, "info");
    },
  });

  registerCommand("honcho:map", {
    description: "Map the current directory to a custom Honcho session name",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const disabledReason = state.getDisabledReason?.();
      if (disabledReason) {
        ctx.ui.notify(disabledReason, "warning");
        return;
      }
      if ((await resolveConfig(ctx)).projectWorkspace) {
        ctx.ui.notify("Global Honcho mapping is unavailable in an isolated project.", "warning");
        return;
      }
      const name = args?.trim();
      if (!name) {
        ctx.ui.notify("Usage: /honcho:map <session-name>", "warning");
        return;
      }
      await saveSessionMapping(ctx.cwd, name);
      ctx.ui.notify(`Session mapping saved: ${ctx.cwd} → ${name}`, "info");
    },
  });

  registerCommand("honcho:sync", {
    description: "Clear memory diagnostics without changing the session snapshot",
    handler: async (_args: string, ctx: ExtensionCommandContext) => {
      if (!state.getHandles()) {
        ctx.ui.notify("Connect Honcho first with /honcho:setup.", "warning");
        return;
      }
      state.memory.clearCachedContext();
      state.memory.clearRecallDiagnostics();
      ctx.ui.notify("Memory diagnostics cleared; this session keeps its original memory snapshot.", "info");
    },
  });
};
