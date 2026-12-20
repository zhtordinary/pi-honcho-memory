import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { createHash } from 'node:crypto';
import { stripTypeScriptTypes } from 'node:module';
import { isCurrentMemoryContext, MEMORY_CONTEXT_MESSAGE_TYPE, MEMORY_CONTEXT_SOURCE, MEMORY_CONTEXT_POLICY, MEMORY_CONTEXT_VERSION } from '../extensions/memory-policy.js';

const source = await fs.readFile(new URL('../extensions/index.ts', import.meta.url), 'utf8');
const code = stripTypeScriptTypes(source.slice(source.indexOf('const setStatus ='))
  .replace('export default function honchoMemory', 'globalThis.honchoMemory = function honchoMemory'));

test('one cached extension factory keeps concurrent runtime identities and snapshots independent', async () => {
  let release;
  const barrier = new Promise(resolve => { release = resolve; });
  const sandbox = vm.createContext({
    console, createHash, join: path.join, homedir: () => '/isolated', access: async () => {},
    shouldRecallLongTermMemory: () => true,
    classifyProject: () => null, projectSessionKey: () => 'unused', readProjectRegistry: async () => [],
    deriveSessionKey: async () => 'same-key', findManualSession: () => null,
    isGeneratedDirectorySessionKey: () => false,
    projectIdentity: async () => ({ key: 'a'.repeat(64), root: '/same-project', repoName: 'project' }),
    projectCandidatesFor: async () => ({ identity: { key: 'a'.repeat(64), root: '/same-project', repoName: 'project' }, candidates: [] }),
    isEphemeralTestEnvironment: () => false,
    saveProjectMapping: async () => {}, saveSessionMapping: async () => {},
    resolveConfig: async ctx => ({ enabled: true, apiKey: 'fixture-only', workspace: ctx.workspace,
      peerName: 'test-user', aiPeer: 'test-assistant', baseURL: 'http://fixture', projectWorkspace: true,
      recallMode: 'hybrid', writeFrequency: 'async', contextTokens: 800, saveMessages: false, projectMappings: {} }),
    isSubagentProcess: () => false,
    sanitizeCredentials: text => text,
    bootstrap: async config => ({ config, session: {}, sessionKey: 'same-key' }),
    setActiveSessionKey: (h, key) => { h.sessionKey = key; h.session = null; },
    ensureSession: async h => h.session,
    selectSession: async () => {}, projectOutboxRoot: async () => '/isolated/outbox',
    createMemoryContext: () => {
      let cached = null;
      return {
        clearCachedContext() { cached = null; }, clearRecallDiagnostics() {},
        getRenderedPreferenceCount: () => cached ? 1 : 0,
        restoreCachedContext: () => false,
        refreshLongTermMemory: async handles => { await barrier; cached = `memory-${handles.config.workspace}`; },
        renderCachedContext: () => cached,
      };
    },
    registerTools: (pi, getHandles, getMode) => { pi.toolState = { getHandles, getMode }; },
    registerCommands: (pi, state) => { pi.commandState = state; },
    WriteScheduler: class { reset() {} async inspect() {} async recover() {} async flush() {} },
    uploadStatusState: () => 'connected', isCurrentMemoryContext,
    MEMORY_CONTEXT_MESSAGE_TYPE, MEMORY_CONTEXT_SOURCE, MEMORY_CONTEXT_POLICY, MEMORY_CONTEXT_VERSION,
  });
  vm.runInContext(code, sandbox);
  function runtime(workspace) {
    const handlers = new Map();
    const pi = { on: (name, handler) => handlers.set(name, handler), appendEntry() {} };
    const ctx = { cwd: '/same-project', workspace, mode: 'rpc', hasUI: true, isProjectTrusted: () => true,
      ui: { setStatus() {} }, sessionManager: { getEntries: () => [], getBranch: () => [], getHeader: () => null, buildContextEntries: () => [] } };
    sandbox.honchoMemory(pi);
    handlers.get('session_start')({}, ctx);
    return { handlers, ctx, pi };
  }
  const a = runtime('workspace-a'), b = runtime('workspace-b');
  const first = a.handlers.get('before_agent_start')({ messageType: 'user', prompt: 'question A' }, a.ctx);
  const second = b.handlers.get('before_agent_start')({ messageType: 'user', prompt: 'question B' }, b.ctx);
  release();
  assert.equal((await first)?.message?.content, 'memory-workspace-a');
  assert.equal((await second)?.message?.content, 'memory-workspace-b');
  assert.equal(a.pi.toolState.getHandles().config.workspace, 'workspace-a');
  assert.equal(b.pi.commandState.getHandles().config.workspace, 'workspace-b');
});
