import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { stripTypeScriptTypes } from 'node:module';
import { createHash } from 'node:crypto';
import { classifyProject, projectSessionKey } from '../extensions/projects.ts';
import { shouldRecallLongTermMemory } from '../extensions/context.ts';
import { isCurrentMemoryContext, MEMORY_CONTEXT_MESSAGE_TYPE, MEMORY_CONTEXT_SOURCE, MEMORY_CONTEXT_POLICY, MEMORY_CONTEXT_VERSION } from '../extensions/memory-policy.js';

const source = await fs.readFile(new URL('../extensions/index.ts', import.meta.url), 'utf8');
const code = stripTypeScriptTypes(source.slice(source.indexOf('const setStatus ='))
  .replace('export default function honchoMemory', 'globalThis.honchoMemory = function honchoMemory'));
const projects = [{ id: 'reader', name: 'Reader' }, { id: 'hub', name: 'Hub' }];
const cwd = '/isolated/project';
const memory = '[Persistent memory]\nRelevant long-term preferences:\n1. scoped synthetic preference';
const details = { source: MEMORY_CONTEXT_SOURCE, policy: MEMORY_CONTEXT_POLICY, version: MEMORY_CONTEXT_VERSION, injectedPreferences: 1 };

export function makeRuntime(shared, entries = [], header = {}, manager = null) {
  const handlers = new Map();
  let cached = null;
  let branch = entries;
  const handles = {
    session: {}, sessionKey: 'base', baseSessionKey: 'base',
    config: { injectionFrequency: 'every-turn', peerName: 'tester', aiPeer: 'tester-ai', workspace: shared.workspace ?? 'workspace-a',
      baseURL: 'http://isolated.test', environment: 'production', sessionPeerPrefix: false, contextTokens: 800, recallMode: 'hybrid',
      writeFrequency: 'async', saveMessages: shared.saveMessages ?? false, logging: false },
  };
  const tools = new Map();
  const pi = {
    on(name, handler) { handlers.set(name, handler); },
    registerTool(tool) { tools.set(tool.name, tool); },
    appendEntry(customType, data) {
      if (manager) return manager.appendCustomEntry(customType, data);
      const entry = { type: 'custom', customType, data };
      entries.push(entry);
      if (branch !== entries) branch.push(entry);
    },
  };
  const ctx = {
    cwd: manager?.getCwd() ?? cwd,
    mode: 'rpc',
    hasUI: true,
    isProjectTrusted: () => true,
    ui: {
      setStatus() {},
      async select(_title, options) {
        shared.selects = (shared.selects ?? 0) + 1;
        return Object.hasOwn(shared, 'selection') ? shared.selection : options.at(-1);
      },
      async input() { return shared.input ?? ''; },
      notify(message, type) { (shared.notifications ??= []).push({ message, type }); },
    },
    sessionManager: manager ?? {
      getHeader: () => header,
      getEntries: () => entries,
      getBranch: () => branch,
      buildContextEntries: () => branch,
      buildSessionProjection: () => ({ messages: branch.filter(e => e.type === 'custom_message').map(e => ({
        role: 'custom', customType: e.customType, content: e.content, details: e.details, display: e.display, timestamp: 1,
      })) }),
    },
  };
  const sandbox = vm.createContext({
    console, join: path.join, homedir: () => '/isolated', access: async () => {}, createHash,
    createMemoryContext: () => ({
      clearCachedContext: () => { cached = null; }, clearRecallDiagnostics() {},
      getRenderedPreferenceCount: () => cached ? 1 : 0,
      restoreCachedContext: content => { cached = content; return typeof content === 'string' && content.length > 0; },
      renderCachedContext: () => cached,
      refreshLongTermMemory: async (_handles, query) => { shared.recalls.push(query); cached = shared.nextMemory; },
    }),
    shouldRecallLongTermMemory,
    classifyProject, projectSessionKey, readProjectRegistry: async () => projects,
    deriveSessionKey: async () => shared.savedMapping?.sessionName ?? 'base',
    findManualSession: () => null,
    isGeneratedDirectorySessionKey: () => Boolean(shared.unregistered && !shared.savedMapping),
    projectIdentity: async () => ({ key: 'a'.repeat(64), root: cwd, repoName: 'project' }),
    canonicalPath: value => value,
    projectCandidatesFor: async () => ({
      identity: { key: 'a'.repeat(64), root: cwd, repoName: 'project' },
      candidates: shared.candidates ?? [],
    }),
    isEphemeralTestEnvironment: () => Boolean(shared.ephemeral),
    saveProjectMapping: async (identity, sessionName) => { shared.savedMapping = { identity, sessionName }; },
    saveSessionMapping: async (mappedCwd, sessionName) => { shared.savedPathMapping = { cwd: mappedCwd, sessionName }; },
    setActiveSessionKey: (h, key) => { h.sessionKey = key; h.session = null; },
    selectSession: async (h, key) => { h.sessionKey = key; },
    ensureSession: async h => { shared.ensuredSessions = (shared.ensuredSessions ?? 0) + 1; return h.session; },
    resolveConfig: async () => ({ ...handles.config, enabled: shared.online, apiKey: 'fixture-only', projectMappings: shared.savedMapping ? { [shared.savedMapping.identity]: shared.savedMapping.sessionName } : {} }),
    isSubagentProcess: () => Boolean(shared.subagentProcess),
    sanitizeCredentials: text => text,
    bootstrap: async () => {
      shared.bootstraps = (shared.bootstraps ?? 0) + 1;
      if (shared.savedMapping) handles.sessionKey = shared.savedMapping.sessionName;
      return handles;
    },
    registerTools: shared.registerTools ?? (() => {}),
    registerCommands: shared.registerCommands ?? ((_pi, state) => { shared.commandState = state; }),
    WriteScheduler: shared.WriteScheduler ?? class { reset() {} hasUploadableTurn() { return true; } async inspect(h) { shared.inspected?.push(h.sessionKey); } async recover() {} async flush() {} },
    uploadStatusState: () => 'connected',
    isCurrentMemoryContext, MEMORY_CONTEXT_MESSAGE_TYPE, MEMORY_CONTEXT_SOURCE, MEMORY_CONTEXT_POLICY, MEMORY_CONTEXT_VERSION,
  });
  vm.runInContext(code, sandbox);
  sandbox.honchoMemory(pi);
  handlers.get('session_start')({}, ctx);
  return {
    entries, ctx, handlers, tools, commandState: shared.commandState,
    async prompt(text) {
      const result = await handlers.get('before_agent_start')({ messageType: 'user', prompt: text }, ctx);
      if (manager) {
        manager.appendMessage({ role: 'user', content: text, timestamp: Date.now() });
        if (result?.message) {
          const message = result.message;
          manager.appendCustomMessageEntry(message.customType, message.content, message.display, message.details);
        }
        return result;
      }
      const user = { type: 'message', message: { role: 'user', content: text } };
      entries.push(user);
      if (branch !== entries) branch.push(user);
      if (result?.message) {
        const message = { type: 'custom_message', ...result.message };
        entries.push(message);
        if (branch !== entries) branch.push(message);
      }
      return result;
    },
    async tree(selected) {
      branch = selected;
      await handlers.get('session_tree')({}, ctx);
    },
    visible() {
      if (manager) {
        const messages = manager.buildSessionProjection().messages;
        return handlers.get('context')({ messages }, ctx)?.messages ?? messages;
      }
      const messages = branch.filter(e => e.type === 'custom_message').map(e => ({
        role: 'custom', customType: e.customType, content: e.content, details: e.details, display: e.display, timestamp: 1,
      }));
      const result = handlers.get('context')({ messages }, ctx);
      return result?.messages ?? messages;
    },
  };
}

const cloned = entries => structuredClone(entries);

test('only the initial question recalls; reopen, fork, side and promote reuse its scoped snapshot', async () => {
  const shared = { recalls: [], nextMemory: memory, online: true };
  const parent = makeRuntime(shared);
  const first = await parent.prompt('Reader 的首个问题');
  assert.equal(first?.message?.content, memory);
  assert.equal(shared.recalls.length, 1);
  const before = parent.visible();
  assert.equal(before.length, 1);
  const original = before[0];
  assert.equal(parent.handlers.get('context')({ messages: [original] }, parent.ctx).messages[0], original);
  assert.equal(parent.handlers.get('context')({ messages: [] }, parent.ctx).messages.length, 0, 'a removed message is not reinserted');
  shared.nextMemory = '[Persistent memory]\nRelevant long-term preferences:\n1. a later preference';
  await parent.prompt('继续处理');
  assert.equal(shared.recalls.length, 1, 'even every-turn legacy configuration cannot recall again');
  assert.equal(parent.visible()[0].content, memory);

  const reopened = makeRuntime(shared, cloned(parent.entries));
  await reopened.prompt('继续之前的任务');
  assert.equal(shared.recalls.length, 1, 'reopening must not query again');
  assert.equal(reopened.visible()[0].content, memory);
  for (const label of ['fork', 'side', 'promote']) {
    const child = makeRuntime(shared, cloned(parent.entries), { parentSession: '/isolated/parent.jsonl' });
    const result = await child.prompt('继续之前的任务');
    assert.equal(result?.message, undefined, `${label} must not inject another message`);
    assert.equal(child.visible()[0].content, memory, `${label} must retain the original scoped snapshot`);
    assert.equal(shared.recalls.length, 1, `${label} must not query again`);
  }
});

test('an empty or offline first substantive attempt is never retried or announced', async () => {
  for (const scenario of ['empty', 'offline']) {
    const shared = { recalls: [], nextMemory: scenario === 'empty' ? null : memory, online: scenario !== 'offline' };
    const parent = makeRuntime(shared);
    assert.equal((await parent.prompt('Reader 的首个问题'))?.message, undefined);
    const initialCount = shared.recalls.length;
    shared.nextMemory = memory;
    shared.online = true;
    await parent.prompt('Reader 的另一个问题');
    assert.equal(shared.recalls.length, initialCount, `${scenario}: no second recall`);
    for (const header of [{}, { parentSession: '/isolated/parent.jsonl' }]) {
      const resumed = makeRuntime(shared, cloned(parent.entries), header);
      assert.equal((await resumed.prompt('Reader 的后续问题'))?.message, undefined);
      assert.equal(shared.recalls.length, initialCount, `${scenario}: no recall after reopen or fork`);
      assert.equal(resumed.visible().length, 0);
    }
  }
});

test('a greeting does not consume the first substantive recall', async () => {
  const shared = { recalls: [], nextMemory: memory, online: true };
  const parent = makeRuntime(shared);
  assert.equal((await parent.prompt('你好'))?.message, undefined);
  assert.equal(shared.recalls.length, 0);
  const resumed = makeRuntime(shared, cloned(parent.entries));
  assert.equal((await resumed.prompt('Reader 的首个问题'))?.message?.content, memory);
  assert.equal(shared.recalls.length, 1);
});

test('project changes hide the original snapshot without another injection, including after reopen', async () => {
  const shared = { recalls: [], nextMemory: memory, online: true, inspected: [] };
  const parent = makeRuntime(shared);
  await parent.prompt('Reader 的首个问题');
  assert.equal(parent.visible().length, 1);
  assert.equal((await parent.prompt('Hub 的另一个问题'))?.message, undefined);
  assert.deepEqual(shared.inspected, ['base', 'reader', 'hub'], 'upload status must follow the selected project');
  assert.equal(shared.recalls.length, 1, 'project routing must not start a new memory recall');
  assert.equal(parent.visible().length, 0, 'a project change must hide the prior scoped snapshot');
  const resumed = makeRuntime(shared, cloned(parent.entries), { parentSession: '/isolated/parent.jsonl' });
  assert.equal((await resumed.prompt('继续处理'))?.message, undefined);
  assert.equal(resumed.visible().length, 0, 'a reopened session must keep the prior snapshot out of the new scope');
  assert.equal(shared.recalls.length, 1);
});

test('a changed workspace or peer keeps the first snapshot without recalling again', async () => {
  const shared = { recalls: [], nextMemory: memory, online: true, workspace: 'workspace-a' };
  const parent = makeRuntime(shared);
  await parent.prompt('Reader 的首个问题');
  assert.equal(parent.visible().length, 1);
  shared.workspace = 'workspace-b';
  const resumed = makeRuntime(shared, cloned(parent.entries));
  assert.equal((await resumed.prompt('Reader 的后续问题'))?.message, undefined);
  assert.equal(resumed.visible().length, 0);
  assert.equal(shared.recalls.length, 1);
});

test('legacy snapshots without project provenance remain in history but are not sent to the model', async () => {
  const shared = { recalls: [], nextMemory: memory, online: true };
  const entries = [
    { type: 'message', message: { role: 'user', content: 'old question' } },
    { type: 'custom_message', customType: MEMORY_CONTEXT_MESSAGE_TYPE, content: memory, display: true, details },
  ];
  const resumed = makeRuntime(shared, entries);
  assert.equal((await resumed.prompt('Reader 的新问题'))?.message, undefined);
  assert.equal(shared.recalls.length, 0, 'old conversations must not get a fresh injection');
  assert.equal(resumed.visible().length, 0, 'unscoped legacy memory must be hidden');
  assert.equal(entries[1].content, memory, 'raw history must stay intact');
});

test('tree navigation before the snapshot cannot start a second family recall', async () => {
  const shared = { recalls: [], nextMemory: memory, online: true };
  const parent = makeRuntime(shared);
  await parent.prompt('你好');
  const earlierBranch = cloned(parent.entries);
  await parent.prompt('Reader 的首个问题');
  await parent.tree(earlierBranch);
  assert.equal((await parent.prompt('Reader 的另一个问题'))?.message, undefined);
  assert.equal(shared.recalls.length, 1);
  assert.equal(parent.visible().length, 0, 'tree navigation must not reinsert a missing card');
});

test('a child with parent identity never recalls even if its copied history has no marker', async () => {
  const shared = { recalls: [], nextMemory: memory, online: true };
  const child = makeRuntime(shared, [], { parentSession: '/isolated/parent.jsonl' });
  assert.equal((await child.prompt('Reader 的第一个分支问题'))?.message, undefined);
  assert.equal(shared.recalls.length, 0);
});

test('subagent and side-chat sessions stay completely isolated across bootstrap, recall, upload, and tools', async () => {
  const toolsSource = await fs.readFile(new URL('../extensions/tools.ts', import.meta.url), 'utf8');
  const registerToolsCode = stripTypeScriptTypes(
    toolsSource.slice(toolsSource.indexOf('export const registerTools')).replace('export const registerTools =', 'globalThis.registerTools ='),
  );
  const toolsSandbox = vm.createContext({
    curatedMemorySessionKey: key => `curated_${key}`,
    globalCuratedMemorySessionKey: () => 'curated_global',
    queryProjectConclusions: async () => [],
    ensureSession: async () => { throw new Error('must not ensureSession'); },
    sanitizeCredentials: text => text,
    dynamicLevel: () => 'low',
    nextLevel: () => null,
    truncateAtBoundary: text => ({ text, truncated: false }),
    Type: { Object: p => p, String: o => o, Optional: i => i, Union: i => i, Literal: v => v },
  });
  vm.runInContext(registerToolsCode, toolsSandbox);
  const registerTools = toolsSandbox.registerTools;
  const parentEntries = [
    { type: 'message', message: { role: 'user', content: '父会话首问' } },
    { type: 'custom_message', customType: MEMORY_CONTEXT_MESSAGE_TYPE, content: memory, display: true, details: { ...details, snapshotScope: { cwd, projectId: null, identity: createHash('sha256').update(JSON.stringify(['http://isolated.test', 'production', 'workspace-a', 'tester', 'tester-ai'])).digest('hex') } } },
  ];
  for (const scenario of [
    { name: 'runner subagent env', subagentProcess: true, online: true, entries: [], header: {}, expectVisible: 0 },
    { name: 'reader subagent entry', subagentProcess: false, online: true, entries: [{ type: 'custom', customType: 'pi-web:subagent', data: { version: 1 } }], header: {}, expectVisible: 0 },
    { name: 'reader side-chat entry', subagentProcess: false, online: true, entries: [{ type: 'custom', customType: 'pi-web:side', data: { version: 1, parentSessionId: 'p', createdAt: '2026-11-25T00:00:00.000Z' } }, ...cloned(parentEntries)], header: { parentSession: '/isolated/parent.jsonl' }, expectVisible: 1 },
    { name: 'ephemeral test env', subagentProcess: false, online: false, entries: [], header: {}, expectVisible: 0 },
    { name: 'normal user session', subagentProcess: false, online: true, entries: [], header: {}, expectVisible: 1 },
  ]) {
    const uploads = [];
    const shared = {
      recalls: [], nextMemory: memory, online: scenario.online, saveMessages: true,
      subagentProcess: scenario.subagentProcess,
      registerTools,
      WriteScheduler: class {
        reset() {}
        hasUploadableTurn(_handles, messages) { return Array.isArray(messages) && messages.length > 0; }
        async inspect() {}
        async recover() {}
        async flush() {}
        async onTurnEnd(_handles, messages) { uploads.push(messages); }
      },
    };
    const runtime = makeRuntime(shared, scenario.entries, scenario.header);
    const result = await runtime.prompt('正常业务问题');
    await runtime.handlers.get('agent_end')({ messages: [{ role: 'user', content: 'task' }, { role: 'assistant', content: 'done' }] }, runtime.ctx);
    const isolated = scenario.name !== 'normal user session';
    assert.equal(uploads.length, isolated ? 0 : 1, scenario.name);
    assert.equal(shared.ensuredSessions ?? 0, isolated ? 0 : 1, `${scenario.name}: isolated session must not materialize Honcho session`);
    assert.equal(shared.bootstraps ?? 0, isolated ? 0 : 1, `${scenario.name}: isolated session must not bootstrap Honcho`);
    assert.equal(shared.recalls.length, isolated ? 0 : 1, `${scenario.name}: isolated session must not recall`);
    assert.equal(runtime.visible().length, scenario.expectVisible, `${scenario.name}: visible memory card count`);
    if (scenario.name === 'reader side-chat entry') {
      assert.equal(result?.message, undefined, 'side-chat must not inject a duplicate memory card');
      assert.equal(runtime.visible()[0].content, memory, 'side-chat must retain parent snapshot for cache prefix');
    }
    if (isolated) {
      assert.equal(
        runtime.entries.some(e => e.type === 'custom' && e.customType === 'honcho-memory-attempt') && scenario.name !== 'ephemeral test env',
        false,
        `${scenario.name}: subagent/side must not record recall attempt marker`,
      );
      for (const toolName of ['honcho_profile', 'honcho_search', 'honcho_context', 'honcho_conclude', 'honcho_seed_identity']) {
        const tool = runtime.tools.get(toolName);
        assert.ok(tool, `tool ${toolName} should be registered`);
        await assert.rejects(
          tool.execute('call-isolated', { query: 'test', content: 'do not save', scope: 'global' }),
          /disabled/i,
          `${scenario.name}: ${toolName} must fail closed`,
        );
      }
      assert.equal(shared.ensuredSessions ?? 0, 0, `${scenario.name}: tool calls must not ensureSession`);
    }
  }
});

test('unknown main projects can be skipped temporarily and enrolled later without creating a hash session', async () => {
  const shared = {
    recalls: [], nextMemory: memory, online: true, saveMessages: true, unregistered: true,
    candidates: [{ id: 'formal-project', name: 'Formal Project', sessionKey: 'haitao_formal-project', source: 'directory' }],
    selection: '本次跳过项目登记',
  };
  const runtime = makeRuntime(shared);
  await runtime.prompt('请处理这个新项目');
  assert.equal(shared.selects, 1, 'only the real main session may ask for enrollment');
  assert.match(shared.notifications?.[0]?.message ?? '', /项目登记已取消/);
  assert.equal(shared.bootstraps ?? 0, 0, 'skip must not bootstrap or create a session');
  assert.equal(shared.recalls.length, 0, 'skip must not recall memory');

  await runtime.prompt('继续处理');
  assert.equal(shared.selects, 1, '本次跳过 must not repeat the dialog in the same session');

  shared.selection = '推荐：按目录名建立本地绑定：Formal Project（haitao_formal-project）';
  await runtime.commandState.requestEnrollment(runtime.ctx);
  assert.equal(shared.selects, 2, 'explicit enrollment may reopen the dialog');
  assert.deepEqual(shared.savedMapping, { identity: 'a'.repeat(64), sessionName: 'haitao_formal-project' });
  assert.equal(shared.bootstraps, 1);
  assert.equal(runtime.ctx.sessionManager.getEntries().some(entry => entry.customType === 'honcho-memory-attempt'), false);
  await runtime.prompt('继续这个正式项目');
  assert.equal(shared.recalls.length, 1, 'the enrolled main session can recall normally');

  const reopened = makeRuntime(shared);
  await reopened.prompt('再次打开正式项目');
  assert.equal(shared.selects, 2, 'a confirmed project reopens without another dialog');
  assert.equal(shared.bootstraps, 2, 'the confirmed mapping connects directly');
  assert.equal(reopened.ctx.sessionManager.getHeader()?.parentSession, undefined);
});

test('closing the enrollment dialog reports an explicit cancellation', async () => {
  const shared = {
    recalls: [], nextMemory: memory, online: true, saveMessages: true, unregistered: true,
    candidates: [{ id: 'formal-project', name: 'Formal Project', sessionKey: 'haitao_formal-project', source: 'directory' }],
    selection: undefined,
  };
  const runtime = makeRuntime(shared);
  await runtime.prompt('请处理这个新项目');
  assert.match(shared.notifications?.[0]?.message ?? '', /项目登记已取消/);
  assert.equal(shared.bootstraps ?? 0, 0);
});

test('side, subagent, and ephemeral sessions never open project enrollment dialogs', async () => {
  for (const scenario of [
    { entries: [{ type: 'custom', customType: 'pi-web:subagent', data: { version: 1 } }], subagentProcess: false, ephemeral: false },
    { entries: [{ type: 'custom', customType: 'pi-web:side', data: { version: 1 } }], subagentProcess: false, ephemeral: false, header: {} },
    { entries: [], subagentProcess: false, ephemeral: true, header: {} },
    { entries: [], subagentProcess: false, ephemeral: false, header: { parentSession: '/isolated/parent.jsonl' } },
  ]) {
    const shared = { recalls: [], nextMemory: memory, online: true, saveMessages: true, unregistered: true, ...scenario };
    const runtime = makeRuntime(shared, scenario.entries, scenario.header);
    await runtime.prompt('请测试这个临时目录');
    assert.equal(shared.selects ?? 0, 0);
    assert.equal(shared.bootstraps ?? 0, 0);
    assert.equal(shared.recalls.length, 0);
  }
});

test('lazy session initialization skips ensureSession during startup, recall, and empty turns', async () => {
  const uploads = [];
  const shared = {
    recalls: [], nextMemory: memory, online: true, saveMessages: true, ensuredSessions: 0,
    WriteScheduler: class {
      reset() {}
      hasUploadableTurn(_handles, messages) { return Array.isArray(messages) && messages.some(m => m.content); }
      async inspect() {}
      async recover() {}
      async flush() {}
      async onTurnEnd(_handles, messages) { uploads.push(messages); }
    },
  };
  const runtime = makeRuntime(shared);
  await runtime.prompt('Reader 的首个问题');
  await runtime.prompt('Hub 的另一个问题');
  assert.equal(shared.ensuredSessions, 0, 'startup, recall, and project switch must not create a session');
  await runtime.handlers.get('agent_end')({ messages: [] }, runtime.ctx);
  assert.equal(shared.ensuredSessions, 0, 'empty turn must not create a session');
  await runtime.handlers.get('agent_end')({ messages: [{ role: 'user', content: 'hello' }] }, runtime.ctx);
  assert.equal(shared.ensuredSessions, 1, 'first uploadable turn lazily creates the session');
  assert.equal(uploads.length, 1);
});
