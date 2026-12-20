import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WriteScheduler } from "../extensions/upload.ts";
import {
  approximateTokenCount,
  clearCachedContext,
  createMemoryContext,
  getLastRecallDiagnostics,
  getRenderedPreferenceCount,
  queryProjectConclusions,
  refreshLongTermMemory,
  renderCachedContext,
  restoreCachedContext,
  shouldRecallLongTermMemory,
} from "../extensions/context.ts";
import {
  isCurrentMemoryContext,
  MEMORY_CONTEXT_MESSAGE_TYPE,
  MEMORY_CONTEXT_POLICY,
  MEMORY_CONTEXT_SOURCE,
  MEMORY_CONTEXT_VERSION,
} from "../extensions/memory-policy.js";

const fakeHandles = () => {
  const writes = [];
  const session = { id: "current-project", addMessages: async (messages) => { writes.push(messages); } };
  const userPeer = { id: "haitao", message: (text) => ({ role: "user", text }) };
  const aiPeer = { id: "pi", message: (text) => ({ role: "assistant", text }) };
  return {
    writes,
    handles: {
      session,
      sessionKey: "current-project",
      userPeer,
      aiPeer,
      honcho: { baseURL: "http://honcho.test" },
      config: {
        apiKey: "test-key",
        baseURL: "http://honcho.test",
        workspace: "pi",
        maxMessageLength: 25000,
        dialecticMaxInputChars: 10000,
        searchLimit: 8,
      },
    },
  };
};

test("restores current memory without adding another wrapper", () => {
  clearCachedContext();
  assert.equal(restoreCachedContext("[Persistent memory]\nRelevant long-term preferences:\n1. 保持缓存稳定。"), true);

  const rendered = renderCachedContext(80) || "";
  assert.equal((rendered.match(/\[Persistent memory\]/g) || []).length, 1);
  assert.match(rendered, /保持缓存稳定/);
  assert.ok(approximateTokenCount(rendered) <= 80);
});

test("skips automatic recall for low-information prompts", async () => {
  clearCachedContext();
  const originalFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => {
    requests++;
    return new Response(JSON.stringify([{ content: "must not be used", level: "inductive", metadata: { pattern_type: "preference" } }]));
  };

  try {
    const { handles } = fakeHandles();
    assert.equal(shouldRecallLongTermMemory("你好"), false);
    assert.equal(shouldRecallLongTermMemory("继续"), false);
    assert.equal(shouldRecallLongTermMemory("根据主线升级公开版本"), true);
    await refreshLongTermMemory(handles, "你好");
    assert.equal(requests, 0);
    assert.equal(renderCachedContext(500), null);
  } finally {
    globalThis.fetch = originalFetch;
    clearCachedContext();
  }
});

test("automatic recall uses the SDK-resolved endpoint", async () => {
  clearCachedContext();
  const originalFetch = globalThis.fetch;
  let requestedUrl = "";
  const { handles } = fakeHandles();
  handles.config.baseURL = "https://public.example.invalid";
  handles.honcho.baseURL = "http://localhost:8000";
  globalThis.fetch = async (url) => {
    requestedUrl = String(url);
    return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    await refreshLongTermMemory(handles, "请查询记忆");
    assert.equal(new URL(requestedUrl).origin, "http://localhost:8000");
  } finally {
    globalThis.fetch = originalFetch;
    clearCachedContext();
  }
});

test("restored history reports only recorded counts, not numbered text guesses", () => {
  clearCachedContext();
  const content = '[Persistent memory]\nRelevant long-term preferences:\n1. first\n2. embedded example';
  restoreCachedContext(content);
  renderCachedContext(500);
  assert.equal(getRenderedPreferenceCount(), null);
  restoreCachedContext(content, 1);
  renderCachedContext(500);
  assert.equal(getRenderedPreferenceCount(), 1);
});

test("preference counts track source item boundaries after token truncation", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify([
    { content: 'first\n1. nested example\n2. nested example ' + '偏好'.repeat(500), level: 'inductive', metadata: { pattern_type: 'preference' } },
    { content: 'second', level: 'inductive', metadata: { pattern_type: 'preference' } },
  ]));
  try {
    await refreshLongTermMemory(fakeHandles().handles, 'preferences');
    renderCachedContext(80);
    assert.equal(getRenderedPreferenceCount(), 1);
    renderCachedContext(2000);
    assert.equal(getRenderedPreferenceCount(), 2);
  } finally { globalThis.fetch = originalFetch; clearCachedContext(); }
});

test("legacy memory context messages are rejected by the current policy", () => {
  assert.equal(isCurrentMemoryContext({
    customType: MEMORY_CONTEXT_MESSAGE_TYPE,
    details: { source: "long-term-memory" },
  }), false);
  assert.equal(isCurrentMemoryContext({
    customType: MEMORY_CONTEXT_MESSAGE_TYPE,
    details: { source: MEMORY_CONTEXT_SOURCE },
  }), false);
  assert.equal(isCurrentMemoryContext({
    customType: MEMORY_CONTEXT_MESSAGE_TYPE,
    details: {
      source: MEMORY_CONTEXT_SOURCE,
      policy: MEMORY_CONTEXT_POLICY,
      version: MEMORY_CONTEXT_VERSION,
    },
  }), true);
});

test("uploads only the current conversation turn as derivation evidence", async (t) => {
  const { handles, writes } = fakeHandles();
  const outboxRoot = await mkdtemp(join(tmpdir(), 'honcho-boundary-'));
  t.after(() => rm(outboxRoot, { recursive: true, force: true }));
  const scheduler = new WriteScheduler("turn", { outboxRoot });
  await scheduler.onTurnEnd(handles, [
    { role: "user", content: "old question" },
    { role: "assistant", content: "old answer" },
    { role: "user", content: "current question" },
    { role: "assistant", content: "current answer" },
  ]);
  assert.deepEqual(writes[0].map((message) => message.text), ["current question", "current answer"]);
});

test("automatic recall stays inside curated global and active project sessions", async () => {
  clearCachedContext();
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    requests.push({ url, body });
    const sessionId = body.filters.session_id;
    const content = sessionId === "curated_global"
      ? [{ content: "A manually curated global work preference.", level: "explicit" }]
      : [{
        content: "A preference inferred from the active project.",
        level: "inductive",
        metadata: { pattern_type: "preference" },
      }, {
        content: "A current project activity summary that must stay out of automatic recall.",
        level: "deductive",
      }, {
        content: "A behavioral pattern that must stay out of automatic recall.",
        level: "inductive",
        metadata: { pattern_type: "behavior" },
      }];
    return new Response(JSON.stringify(content), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  try {
    const { handles } = fakeHandles();
    await refreshLongTermMemory(handles, "What durable preferences matter?");

    assert.equal(requests.length, 2);
    assert.deepEqual(requests.map(({ body }) => body.filters.session_id), ["curated_global", "current-project"]);
    assert.deepEqual(requests.map(({ body }) => body.distance), [0.35, 0.35]);
    assert.deepEqual(requests[0].body.filters, {
      observer_id: "pi",
      observed_id: "haitao",
      session_id: "curated_global",
      level: "explicit",
    });
    assert.deepEqual(requests[1].body.filters, {
      observer_id: "pi",
      observed_id: "haitao",
      session_id: "current-project",
      level: "inductive",
      metadata: { pattern_type: "preference" },
    });
    const rendered = renderCachedContext(500) || "";
    assert.match(rendered, /manually curated global work preference/);
    assert.match(rendered, /preference inferred from the active project/);
    assert.match(rendered, /Relevant long-term preferences/);
    assert.doesNotMatch(rendered, /activity summary/);
    assert.doesNotMatch(rendered, /behavioral pattern/);

    const diagnostic = getLastRecallDiagnostics();
    assert.equal(diagnostic?.query, "What durable preferences matter?");
    assert.deepEqual(diagnostic?.sessionFilters.map(({ sessionId }) => sessionId), ["curated_global", "current-project"]);
    assert.deepEqual(diagnostic?.injected, [
      "A manually curated global work preference.",
      "A preference inferred from the active project.",
    ]);
    assert.equal(diagnostic?.candidates.every(({ sessionId }) => ["curated_global", "current-project"].includes(sessionId)), true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("automatic recall includes the classified project in its query", async () => {
  clearCachedContext();
  const originalFetch = globalThis.fetch;
  let request;
  globalThis.fetch = async (_url, options) => {
    request = JSON.parse(options.body);
    return new Response("[]", { headers: { "Content-Type": "application/json" } });
  };

  try {
    const { handles } = fakeHandles();
    await refreshLongTermMemory(handles, "升级公开版本", {
      id: "pi-ecosystem",
      name: "Pi 生态",
      relatedProjects: ["honcho-memory"],
    });
    assert.match(request.query, /^\[project:pi-ecosystem name:Pi 生态 related:honcho-memory\]/);
  } finally {
    globalThis.fetch = originalFetch;
    clearCachedContext();
  }
});

test("concurrent sessions retain independent memory and diagnostics", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    const sessionId = body.filters.session_id;
    const result = sessionId === 'project-a' || sessionId === 'project-b'
      ? [{ content: `preference for ${sessionId}`, level: 'inductive', metadata: { pattern_type: 'preference' } }]
      : [];
    await new Promise(resolve => setImmediate(resolve));
    return new Response(JSON.stringify(result));
  };
  try {
    const a = fakeHandles().handles, b = fakeHandles().handles;
    a.sessionKey = 'project-a'; b.sessionKey = 'project-b';
    const first = createMemoryContext(), second = createMemoryContext();
    await Promise.all([first.refreshLongTermMemory(a, 'question A'), second.refreshLongTermMemory(b, 'question B')]);
    assert.match(first.renderCachedContext(500), /preference for project-a/);
    assert.doesNotMatch(first.renderCachedContext(500), /project-b/);
    assert.match(second.renderCachedContext(500), /preference for project-b/);
    assert.doesNotMatch(second.renderCachedContext(500), /project-a/);
    assert.equal(first.getLastRecallDiagnostics()?.activeSession, 'project-a');
    assert.equal(second.getLastRecallDiagnostics()?.activeSession, 'project-b');
    first.clearCachedContext();
    assert.match(second.renderCachedContext(500), /project-b/);
  } finally { globalThis.fetch = originalFetch; }
});

test("manual project search remains explicitly session-scoped", async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    requests.push(body);
    const content = body.filters.session_id === "curated_current-project"
      ? "User explicitly prefers deterministic project routing."
      : "Honcho inferred a fact from this project.";
    return new Response(JSON.stringify([{ content, level: "explicit" }]), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  try {
    const { handles } = fakeHandles();
    const conclusions = await queryProjectConclusions(handles, "How should this project route memory?");

    assert.equal(requests.length, 2);
    assert.deepEqual(requests.map(({ distance }) => distance), [0.30, 0.30]);
    assert.deepEqual(
      requests.map(({ filters }) => filters.session_id),
      ["curated_current-project", "current-project"],
    );
    assert.deepEqual(conclusions, [
      "User explicitly prefers deterministic project routing.",
      "Honcho inferred a fact from this project.",
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("uses conservative token bounds for long CJK memory", () => {
  clearCachedContext();
  assert.equal(restoreCachedContext(`[Persistent memory]\nRelevant long-term preferences:\n${"偏好。".repeat(500)}`), true);

  const rendered = renderCachedContext(80) || "";
  assert.match(rendered, /\.\.\.\[truncated\]\.\.\./);
  assert.ok(approximateTokenCount(rendered) <= 80);
});

test("injects nothing when the current project has no relevant conclusions", async () => {
  clearCachedContext();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("[]", {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });

  try {
    const { handles } = fakeHandles();
    await refreshLongTermMemory(handles, "你好");
    assert.equal(renderCachedContext(500), null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("legacy read aliases supplement active session preferences and manual search without cross-project leakage", async () => {
  clearCachedContext();
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    requests.push(body);
    const sid = body.filters.session_id;
    const rows = sid === "haitao_dir_pi-web-reader_29023473"
      ? [{ content: "Reader 历史偏好。", level: "inductive", metadata: { pattern_type: "preference" } }]
      : sid === "curated_haitao_dir_pi-web-reader_29023473"
        ? [{ content: "Reader 历史固化决策。", level: "explicit" }]
        : [];
    return new Response(JSON.stringify(rows), { status: 200, headers: { "Content-Type": "application/json" } });
  };

  try {
    const { handles } = fakeHandles();
    handles.sessionKey = "haitao_pi-web-reader";
    handles.baseSessionKey = "haitao_pi-web-reader";
    handles.config = {
      ...handles.config,
      peerName: "haitao",
      sessionPeerPrefix: true,
      sessionAliases: {
        "pi-web-reader": ["haitao_dir_pi-web-reader_29023473"],
        "other-project": ["haitao_dir_other_12345678"],
      },
    };
    await refreshLongTermMemory(handles, "检查 Reader 列表逻辑");
    assert.deepEqual(
      requests.map(({ filters }) => filters.session_id),
      ["curated_global", "haitao_pi-web-reader", "haitao_dir_pi-web-reader_29023473"],
    );
    assert.match(renderCachedContext(500) || "", /Reader 历史偏好/);
    assert.doesNotMatch(JSON.stringify(requests), /haitao_dir_other_12345678/);

    requests.length = 0;
    const found = await queryProjectConclusions(handles, "Reader 历史决策");
    assert.deepEqual(
      requests.map(({ filters }) => filters.session_id),
      [
        "curated_haitao_pi-web-reader",
        "haitao_pi-web-reader",
        "curated_haitao_dir_pi-web-reader_29023473",
        "haitao_dir_pi-web-reader_29023473",
      ],
    );
    assert.deepEqual(found, ["Reader 历史固化决策。", "Reader 历史偏好。"]);
  } finally {
    globalThis.fetch = originalFetch;
    clearCachedContext();
  }
});

test("automatic recall and honcho_search remain read-only when session is not yet materialized", async () => {
  clearCachedContext();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify([
    { content: "无空壳会话也能召回偏好。", level: "inductive", metadata: { pattern_type: "preference" } },
  ]), { status: 200, headers: { "Content-Type": "application/json" } });

  try {
    const { handles } = fakeHandles();
    handles.session = null;
    handles.config = { ...handles.config, enabled: true };
    await refreshLongTermMemory(handles, "检查懒加载召回");
    assert.match(renderCachedContext(500) || "", /无空壳会话也能召回偏好/);
    const found = await queryProjectConclusions(handles, "检查懒加载搜索");
    assert.deepEqual(found, ["无空壳会话也能召回偏好。"]);
  } finally {
    globalThis.fetch = originalFetch;
    clearCachedContext();
  }
});
