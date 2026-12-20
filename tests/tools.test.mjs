import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import vm from "node:vm";
import { stripTypeScriptTypes } from "node:module";
import { sanitizeCredentials } from "../extensions/upload.ts";
import { globalCuratedMemorySessionKey, curatedMemorySessionKey } from "../extensions/context.ts";

const source = await fs.readFile(new URL("../extensions/tools.ts", import.meta.url), "utf8");
const helperStart = source.indexOf("const TRUNCATION_NOTICE");
const helperEnd = source.indexOf("export const dynamicLevel", helperStart);
assert.ok(helperStart >= 0 && helperEnd > helperStart);
const helperCode = stripTypeScriptTypes(source.slice(helperStart, helperEnd).replace("export const truncateAtBoundary", "const truncateAtBoundary"));
const context = vm.createContext({});
vm.runInContext(`${helperCode}\nglobalThis.truncateAtBoundary = truncateAtBoundary;`, context);
const truncateAtBoundary = context.truncateAtBoundary;

test("truncateAtBoundary keeps a complete boundary and reports clipping", () => {
  const result = truncateAtBoundary("第一句完整结束。第二句完整结束。第三句后面还有很多内容。".repeat(10), 100);
  assert.equal(result.truncated, true);
  assert.ok(result.text.length <= 100);
  assert.match(result.text, /第一句完整结束。/);
  assert.match(result.text, /\[Honcho context truncated at output limit\]/);
});

test("truncateAtBoundary bounds the complete combined context result", () => {
  const sections = [
    `=== [pi] ===\n${"本地回答完整结束。".repeat(100)}`,
    `=== [air] ===\n${"Air 回答完整结束。".repeat(100)}`,
    `=== [debian] ===\n${"Debian 回答完整结束。".repeat(100)}`,
  ];
  const result = truncateAtBoundary(sections.join("\n\n"), 180);
  assert.equal(result.truncated, true);
  assert.ok(result.text.length <= 180);
  assert.match(result.text, /=== \[pi\] ===/);
  assert.match(result.text, /\[Honcho context truncated at output limit\]/);
});

test("non-empty tool results use one bounded render instead of per-source hard slicing", () => {
  assert.match(source, /const sections = \[/);
  assert.match(source, /const rendered = truncateAtBoundary\(sections\.join/);
  assert.doesNotMatch(source, /reply\?\.slice\(0, handles\.config\.dialecticMaxChars\)/);
  assert.doesNotMatch(source, /hostReply\.slice\(0, handles\.config\.dialecticMaxChars\)/);
  assert.match(source, /if \(!reply\?\.trim\(\)\)/);
});

test("honcho_conclude requires explicit scope, user confirmation, and redacts credentials before saving", async () => {
  const saved = [];
  const seeded = [];
  const sessionsRequested = [];
  const confirmations = [];
  let ensured = 0;
  let nextConfirm = true;
  const registerCode = stripTypeScriptTypes(source.slice(source.indexOf("export const registerTools")).replace("export const registerTools =", "globalThis.registerTools ="));
  const tools = new Map();
  const fakeHandles = {
    session: { addMessages: async messages => { seeded.push(messages); } },
    sessionKey: "haitao_pi-web-reader",
    userPeer: { id: "haitao" },
    aiPeer: {
      id: "pi",
      message: (text) => ({ content: text }),
      conclusionsOf: () => ({
        create: async (entry) => { saved.push(entry); },
      }),
    },
    honcho: { session: async (key) => { sessionsRequested.push(key); return key; } },
    config: { dialecticMaxChars: 3000, dialecticMaxInputChars: 10000, reasoningLevel: "low", dialecticDynamic: false, reasoningLevelCap: null },
    linked: [],
  };
  const sandbox = vm.createContext({
    curatedMemorySessionKey,
    globalCuratedMemorySessionKey,
    queryProjectConclusions: async () => [],
    ensureSession: async () => { ensured++; return fakeHandles.session; },
    sanitizeCredentials,
    dynamicLevel: () => "low",
    nextLevel: () => null,
    truncateAtBoundary: (text) => ({ text, truncated: false }),
    Type: {
      Object: (props) => props,
      String: (opts) => opts,
      Optional: (inner) => inner,
      Union: (items) => items,
      Literal: (val) => val,
    },
  });
  vm.runInContext(registerCode, sandbox);
  sandbox.registerTools({ registerTool: (tool) => tools.set(tool.name, tool) }, () => fakeHandles, () => "hybrid");
  const conclude = tools.get("honcho_conclude");
  const search = tools.get("honcho_search");
  const seed = tools.get("honcho_seed_identity");
  assert.ok(conclude && search && seed);
  assert.match(conclude.description, /Never store single-task bug fixes/);
  assert.match(conclude.description, /confirmation before writing/);

  const interactiveCtx = {
    hasUI: true,
    ui: {
      confirm: async (title, message) => {
        confirmations.push({ title, message });
        return nextConfirm;
      },
    },
  };

  await search.execute("call-0", { query: "Reader 状态" });
  assert.equal(ensured, 0, "honcho_search must stay read-only without creating a session");

  await assert.rejects(
    conclude.execute("call-missing-scope", { content: "不应缺少 scope" }, undefined, undefined, interactiveCtx),
    /Explicit scope/,
  );
  assert.equal(confirmations.length, 0);

  await assert.rejects(
    conclude.execute("call-no-ui", { content: "无 UI 禁止默认写入", scope: "project" }, undefined, undefined, { hasUI: false }),
    /User confirmation UI is required/,
  );
  assert.equal(saved.length, 0);
  assert.equal(sessionsRequested.length, 0);

  nextConfirm = false;
  const cancelledRes = await conclude.execute(
    "call-declined",
    { content: "用户取消时不写入", scope: "project" },
    undefined,
    undefined,
    interactiveCtx,
  );
  assert.equal(cancelledRes.details.saved, false);
  assert.equal(cancelledRes.details.cancelled, true);
  assert.equal(saved.length, 0);
  assert.equal(sessionsRequested.length, 0);

  nextConfirm = true;
  const globalRes = await conclude.execute("call-1", {
    content: '默认用通俗语言回答，禁止泄露 "access_token": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxIn0.signature12345"',
    scope: "global",
  }, undefined, undefined, interactiveCtx);
  assert.equal(saved[0].sessionId, "curated_global");
  assert.doesNotMatch(saved[0].content, /signature12345/);
  assert.doesNotMatch(confirmations[1].message, /signature12345/);
  assert.match(confirmations[1].message, /全局偏好 \(curated_global\)/);
  assert.equal(globalRes.details.scope, "global");
  assert.equal(globalRes.details.saved, true);
  assert.equal(globalRes.details.confirmed, true);
  assert.equal(ensured, 0, "honcho_conclude must not create an empty base session");

  const projectRes = await conclude.execute(
    "call-2",
    { content: "Reader 构建仍在 Debian", scope: "project" },
    undefined,
    undefined,
    interactiveCtx,
  );
  assert.equal(saved[1].sessionId, "curated_haitao_pi-web-reader");
  assert.match(confirmations[2].message, /项目固化 \(curated_haitao_pi-web-reader\)/);
  assert.equal(projectRes.details.scope, "project");
  assert.equal(projectRes.details.saved, true);

  await seed.execute("call-3", { content: 'identity "api_key": "sk-identitysecretthatmustberedacted"' });
  assert.equal(seeded.length, 1);
  assert.doesNotMatch(seeded[0][0].content, /sk-identitysecretthatmustberedacted/);
});

test("memory tools reject disabled ephemeral/subagent/side sessions before reading handles or ensuring sessions", async () => {
  const registerCode = stripTypeScriptTypes(source.slice(source.indexOf("export const registerTools")).replace("export const registerTools =", "globalThis.registerTools ="));
  const tools = new Map();
  let ensured = 0;
  let concluded = 0;
  const fakeHandles = {
    session: { addMessages: async () => { throw new Error("must not upload"); } },
    sessionKey: "should-not-touch",
    userPeer: { id: "haitao" },
    aiPeer: { id: "pi", conclusionsOf: () => ({ create: async () => { concluded++; } }) },
    honcho: { session: async (key) => key },
    config: { dialecticMaxChars: 3000, dialecticMaxInputChars: 10000, reasoningLevel: "low", dialecticDynamic: false, reasoningLevelCap: null },
    linked: [],
  };
  const sandbox = vm.createContext({
    curatedMemorySessionKey,
    globalCuratedMemorySessionKey,
    queryProjectConclusions: async () => { throw new Error("must not query"); },
    ensureSession: async () => { ensured++; return fakeHandles.session; },
    sanitizeCredentials,
    dynamicLevel: () => "low",
    nextLevel: () => null,
    truncateAtBoundary: (text) => ({ text, truncated: false }),
    Type: { Object: (p) => p, String: (o) => o, Optional: (i) => i, Union: (i) => i, Literal: (v) => v },
  });
  vm.runInContext(registerCode, sandbox);
  sandbox.registerTools(
    { registerTool: (tool) => tools.set(tool.name, tool) },
    () => fakeHandles,
    () => "hybrid",
    () => "Honcho is disabled in side-chat sessions.",
  );
  for (const name of ["honcho_profile", "honcho_search", "honcho_context", "honcho_conclude", "honcho_seed_identity"]) {
    await assert.rejects(
      tools.get(name).execute("call-disabled", { query: "q", content: "c", scope: "global" }),
      /Honcho is disabled in side-chat sessions/,
    );
  }
  assert.equal(ensured, 0);
  assert.equal(concluded, 0);
});

test("honcho_enable activates the 5 deferred Honcho tools without dropping active tools and fails closed when disabled", async () => {
  const registerCode = stripTypeScriptTypes(source.slice(source.indexOf("export const registerTools")).replace("export const registerTools =", "globalThis.registerTools ="));
  const tools = new Map();
  let active = ["read", "edit", "honcho_enable"];
  let disabled = null;
  const fakeHandles = { session: {}, sessionKey: "haitao_pi-web-reader", config: {}, linked: [] };
  const sandbox = vm.createContext({
    curatedMemorySessionKey,
    globalCuratedMemorySessionKey,
    queryProjectConclusions: async () => [],
    ensureSession: async () => fakeHandles.session,
    sanitizeCredentials,
    dynamicLevel: () => "low",
    nextLevel: () => null,
    truncateAtBoundary: (text) => ({ text, truncated: false }),
    Type: { Object: (p) => p, String: (o) => o, Optional: (i) => i, Union: (i) => i, Literal: (v) => v },
  });
  vm.runInContext(registerCode, sandbox);
  sandbox.registerTools(
    {
      registerTool: (tool) => tools.set(tool.name, tool),
      getAllTools: () => [...tools.values()],
      getActiveTools: () => active,
      setActiveTools: (next) => { active = [...next]; },
    },
    () => fakeHandles,
    () => "hybrid",
    () => disabled,
  );
  const enable = tools.get("honcho_enable");
  assert.ok(enable);
  assert.equal(enable.exposure, "model-only");
  assert.notEqual(enable.defaultActive, false);
  for (const name of ["honcho_profile", "honcho_search", "honcho_context", "honcho_conclude", "honcho_seed_identity"]) {
    assert.equal(tools.get(name).defaultActive, false);
  }
  const result = await enable.execute("enable-call", {});
  assert.deepEqual(active, ["read", "edit", "honcho_enable", "honcho_profile", "honcho_search", "honcho_context", "honcho_conclude", "honcho_seed_identity"]);
  assert.match(result.content[0].text, /Enabled: honcho_profile/);

  disabled = "Honcho is disabled in side-chat sessions.";
  active = ["read", "honcho_enable"];
  await assert.rejects(enable.execute("enable-disabled", {}), /Honcho is disabled in side-chat sessions/);
  assert.deepEqual(active, ["read", "honcho_enable"]);
});
