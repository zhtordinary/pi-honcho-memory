import type { AgentToolResult, AgentToolUpdateCallback, ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { curatedMemorySessionKey, globalCuratedMemorySessionKey, queryProjectConclusions } from "./context.js";
import { Type } from "./dependencies.js";
import { ensureSession, type HonchoHandles } from "./client.js";
import { type ReasoningLevel, type RecallMode } from "./config.js";
import { sanitizeCredentials } from "./upload.js";

const REASONING_LEVELS: readonly ReasoningLevel[] = ["minimal", "low", "medium", "high", "max"];

const bumpLevel = (level: ReasoningLevel, steps: number): ReasoningLevel => {
  const idx = REASONING_LEVELS.indexOf(level);
  const target = Math.min(idx + steps, REASONING_LEVELS.length - 1);
  return REASONING_LEVELS[Math.max(0, target)];
};

const nextLevel = (level: string): ReasoningLevel | null => {
  const idx = REASONING_LEVELS.indexOf(level as ReasoningLevel);
  return idx >= 0 && idx < REASONING_LEVELS.length - 1 ? REASONING_LEVELS[idx + 1] : null;
};

const TRUNCATION_NOTICE = "\n\n[Honcho context truncated at output limit]";
const MIN_BOUNDARY_RATIO = 0.45;

const lastBoundaryEnd = (text: string): number => Math.max(
  text.lastIndexOf("\n\n") + 2,
  text.lastIndexOf("\n") + 1,
  text.lastIndexOf("。") + 1,
  text.lastIndexOf("！") + 1,
  text.lastIndexOf("？") + 1,
  text.lastIndexOf(". ") + 1,
  text.lastIndexOf("! ") + 1,
  text.lastIndexOf("? ") + 1,
  0,
);

export const truncateAtBoundary = (text: string, maxChars: number): { text: string; truncated: boolean } => {
  if (text.length <= maxChars) return { text, truncated: false };
  if (maxChars <= TRUNCATION_NOTICE.length + 1) return { text: text.slice(0, maxChars), truncated: true };

  const bodyLimit = maxChars - TRUNCATION_NOTICE.length;
  const candidate = text.slice(0, bodyLimit);
  const boundaryEnd = lastBoundaryEnd(candidate);
  const cutoff = boundaryEnd >= Math.floor(bodyLimit * MIN_BOUNDARY_RATIO) ? boundaryEnd : bodyLimit;
  return {
    text: `${candidate.slice(0, cutoff).trimEnd()}${TRUNCATION_NOTICE}`,
    truncated: true,
  };
};

export const dynamicLevel = (
  query: string,
  baseLevel: ReasoningLevel,
  dynamic: boolean,
  cap: ReasoningLevel | null,
): ReasoningLevel => {
  if (!dynamic) return baseLevel;
  const len = query.length;
  let level = baseLevel;
  if (len >= 120) level = bumpLevel(level, 1);
  if (len >= 400) level = bumpLevel(level, 1);
  if (cap) {
    const capIdx = REASONING_LEVELS.indexOf(cap);
    const levelIdx = REASONING_LEVELS.indexOf(level);
    if (levelIdx > capIdx) level = cap;
  }
  return level;
};

export const registerTools = (
  pi: ExtensionAPI,
  getHandles: () => HonchoHandles | null,
  getRecallMode: () => RecallMode,
  getDisabledReason?: () => string | null,
): void => {
  const ensureReadyHandles = () => {
    if (getRecallMode() === "context") throw new Error("Memory tools are disabled in context-only recall mode.");
    const disabled = getDisabledReason?.();
    if (disabled) throw new Error(disabled);
    const handles = getHandles();
    if (!handles) throw new Error("Honcho is not connected. Run /honcho:setup first.");
    return handles;
  };
  const ensureHandles = async () => {
    const handles = ensureReadyHandles();
    await ensureSession(handles);
    return handles;
  };
  const HONCHO_TOOL_NAMES = [
    "honcho_profile",
    "honcho_search",
    "honcho_context",
    "honcho_conclude",
    "honcho_seed_identity",
  ] as const;

  pi.registerTool({
    name: "honcho_enable",
    label: "Enable Honcho Memory",
    description:
      "Enable Honcho long-term memory tools (honcho_profile, honcho_search, honcho_context, honcho_conclude, honcho_seed_identity) " +
      "for querying user/project memory, synthesizing cross-workspace context, saving durable rules/preferences, or seeding AI identity. " +
      "Enabled tools appear on the next model request.",
    promptSnippet: "Call honcho_enable before querying Honcho long-term memory or saving durable rules/preferences with honcho_conclude.",
    exposure: "model-only",
    parameters: Type.Object({}),
    async execute() {
      ensureReadyHandles();
      if (typeof pi.getAllTools !== "function" || typeof pi.getActiveTools !== "function" || typeof pi.setActiveTools !== "function") {
        throw new Error("Dynamic tool activation is unavailable in this host.");
      }
      const registered = new Set(pi.getAllTools().map((tool: { name: string }) => tool.name));
      const unavailable = HONCHO_TOOL_NAMES.filter((name) => !registered.has(name));
      if (unavailable.length > 0) {
        throw new Error(`Cannot enable unavailable Honcho tools: ${unavailable.join(", ")}.`);
      }
      pi.setActiveTools([...new Set([...pi.getActiveTools(), ...HONCHO_TOOL_NAMES])]);
      const active = new Set(pi.getActiveTools());
      const missing = HONCHO_TOOL_NAMES.filter((name) => !active.has(name));
      if (missing.length > 0) {
        throw new Error(`Honcho tools remained inactive after activation: ${missing.join(", ")}.`);
      }
      return {
        content: [{ type: "text", text: `Enabled: ${HONCHO_TOOL_NAMES.join(", ")}. They are available from your next call.` }],
        details: { enabled: [...HONCHO_TOOL_NAMES] },
      };
    },
  });

  pi.registerTool({
    name: "honcho_profile",
    label: "Honcho Profile",
    defaultActive: false,
    description: "Retrieve what Honcho currently knows about the user profile from this and linked workspaces.",
    parameters: Type.Object({}),
    async execute() {
      const handles = await ensureHandles();
      const context = await handles.session!.context({
        summary: false,
        peerPerspective: handles.aiPeer,
        peerTarget: handles.userPeer,
        tokens: handles.config.contextTokens,
      });
      let result = `=== [pi] ===\n${context.peerRepresentation?.trim() || "No profile memory available yet."}`;

      for (const lh of handles.linked) {
        try {
          const rep = await lh.aiPeer.representation({ target: lh.userPeer });
          if (rep?.trim()) {
            result += `\n\n=== [${lh.name}] ===\n${rep.trim()}`;
          }
        } catch (err) {
          if (handles.config.logging) {
            console.error(`[honcho-memory] ${lh.name} profile read failed:`, err instanceof Error ? err.message : err);
          }
        }
      }

      return {
        content: [{ type: "text", text: result }],
        details: {},
      };
    },
  });

  pi.registerTool({
    name: "honcho_search",
    label: "Honcho Search",
    defaultActive: false,
    description: "Search explicitly curated long-term memory for the current project.",
    parameters: Type.Object({ query: Type.String({ description: "Search query" }) }),
    async execute(_toolCallId: string, params: { query: string }) {
      const handles = ensureReadyHandles();
      const conclusions = await queryProjectConclusions(handles, params.query);

      return {
        content: [{
          type: "text",
          text: conclusions.length > 0
            ? conclusions.map((content, index) => `${index + 1}. ${content}`).join("\n\n")
            : "No relevant long-term memory found in the current project.",
        }],
        details: { count: conclusions.length, projectSession: handles.sessionKey },
      };
    },
  });

  pi.registerTool({
    name: "honcho_context",
    label: "Honcho Context",
    defaultActive: false,
    description: "Ask Honcho to synthesize memory context for the current question across all linked workspaces.",
    parameters: Type.Object({
      query: Type.String({ description: "Question to ask about long-term memory" }),
      reasoningLevel: Type.Optional(Type.Union([
        Type.Literal("minimal"),
        Type.Literal("low"),
        Type.Literal("medium"),
        Type.Literal("high"),
        Type.Literal("max"),
      ])),
    }),
    async execute(_toolCallId: string, params: { query: string; reasoningLevel?: ReasoningLevel }) {
      const handles = await ensureHandles();
      const truncatedQuery = params.query.slice(0, handles.config.dialecticMaxInputChars);
      const level = params.reasoningLevel
        ?? dynamicLevel(truncatedQuery, handles.config.reasoningLevel, handles.config.dialecticDynamic, handles.config.reasoningLevelCap);

      let reply = await handles.aiPeer.chat(truncatedQuery, {
        target: handles.userPeer,
        session: handles.session!,
        reasoningLevel: level,
      });
      if (!reply?.trim()) {
        const bumped = nextLevel(level);
        if (bumped) {
          reply = await handles.aiPeer.chat(truncatedQuery, {
            target: handles.userPeer,
            session: handles.session!,
            reasoningLevel: bumped,
          });
        }
      }
      const sections = [`=== [pi] ===\n${reply?.trim() || "No additional context available."}`];

      for (const lh of handles.linked) {
        try {
          let hostReply = await lh.aiPeer.chat(truncatedQuery, {
            target: lh.userPeer,
            reasoningLevel: level,
          });
          if (!hostReply?.trim()) {
            const bumped = nextLevel(level);
            if (bumped) {
              hostReply = await lh.aiPeer.chat(truncatedQuery, {
                target: lh.userPeer,
                reasoningLevel: bumped,
              });
            }
          }
          if (hostReply?.trim()) {
            sections.push(`=== [${lh.name}] ===\n${hostReply.trim()}`);
          }
        } catch (err) {
          if (handles.config.logging) {
            console.error(`[honcho-memory] ${lh.name} context failed:`, err instanceof Error ? err.message : err);
          }
        }
      }

      const rendered = truncateAtBoundary(sections.join("\n\n"), handles.config.dialecticMaxChars);
      return {
        content: [{ type: "text", text: rendered.text }],
        details: { truncated: rendered.truncated, maxChars: handles.config.dialecticMaxChars },
      };
    },
  });

  pi.registerTool({
    name: "honcho_conclude",
    label: "Honcho Conclude",
    defaultActive: false,
    description:
      "Store a durable boundary, architecture decision, or explicit user preference in Honcho after explicit user confirmation. " +
      "Requires explicit scope: \"project\" (strictly for the current active project) or \"global\" (cross-project user preferences). " +
      "Never store single-task bug fixes, UI/CSS tweaks, release/commit changelogs, one-off investigations, temporary stops, " +
      "facts belonging to a different project, or rules already documented in AGENTS.md/project docs. " +
      "Calling this tool always prompts the user for confirmation before writing.",
    parameters: Type.Object({
      content: Type.String({
        description: "Concise durable rule, boundary, architecture decision, or explicit preference to store (no transient task/bug logs)",
      }),
      scope: Type.Union([
        Type.Literal("project"),
        Type.Literal("global"),
      ], {
        description: "Required target scope: \"project\" (current active project only) or \"global\" (cross-project user preferences)",
      }),
    }),
    async execute(
      _toolCallId: string,
      params: { content: string; scope: "project" | "global" },
      _signal?: AbortSignal,
      _onUpdate?: AgentToolUpdateCallback<{ saved: boolean; cancelled: boolean; confirmed: boolean; scope: "project" | "global"; sessionId: string }>,
      ctx?: ExtensionToolContext,
    ): Promise<AgentToolResult<{ saved: boolean; cancelled: boolean; confirmed: boolean; scope: "project" | "global"; sessionId: string }>> {
      const handles = ensureReadyHandles();
      if (params.scope !== "project" && params.scope !== "global") {
        throw new Error('Explicit scope ("project" or "global") is required.');
      }
      const cleaned = sanitizeCredentials(params.content).trim();
      if (!cleaned) throw new Error("Durable memory content must not be empty.");
      if (!ctx?.hasUI || typeof ctx.ui?.confirm !== "function") {
        throw new Error("User confirmation UI is required before saving durable memory to Honcho.");
      }

      const targetKey = params.scope === "global"
        ? globalCuratedMemorySessionKey()
        : curatedMemorySessionKey(handles.sessionKey);
      const scopeLabel = params.scope === "global"
        ? "全局偏好 (curated_global)"
        : `项目固化 (${targetKey})`;
      const confirmed = await ctx.ui.confirm(
        "确认写入 Honcho 长期记忆",
        `写入范围：${scopeLabel}\n\n待写入内容：\n${cleaned}`,
      );
      if (!confirmed) {
        return {
          content: [{ type: "text", text: "Cancelled: user declined saving durable memory to Honcho." }],
          details: { saved: false, cancelled: true, confirmed: false, scope: params.scope, sessionId: targetKey },
        };
      }

      const curatedSession = await handles.honcho.session(targetKey);
      await handles.aiPeer.conclusionsOf(handles.userPeer).create({
        content: cleaned,
        sessionId: curatedSession,
      });
      return {
        content: [{ type: "text", text: `Saved durable ${params.scope} memory: ${cleaned}` }],
        details: { saved: true, cancelled: false, confirmed: true, scope: params.scope, sessionId: targetKey },
      };
    },
  });

  pi.registerTool({
    name: "honcho_seed_identity",
    label: "Honcho Seed Identity",
    defaultActive: false,
    description: "Seed the AI peer's identity representation in Honcho.",
    parameters: Type.Object({ content: Type.String({ description: "AI identity description" }) }),
    async execute(_toolCallId: string, params: { content: string }) {
      const handles = await ensureHandles();
      const cleaned = sanitizeCredentials(params.content).trim();
      if (!cleaned) throw new Error("AI identity content must not be empty.");
      const tagged = `<ai_identity_seed source="manual">\n${cleaned}\n</ai_identity_seed>`;
      await handles.session!.addMessages([handles.aiPeer.message(tagged)]);
      return {
        content: [{ type: "text", text: "AI identity seeded." }],
        details: {},
      };
    },
  });
};
