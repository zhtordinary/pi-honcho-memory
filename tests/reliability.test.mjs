import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { UploadOutbox } from '../extensions/outbox.ts';
import { chunkTextSmart, sanitizeCredentials, stripToolOutput, uploadStatusState, WriteScheduler } from '../extensions/upload.ts';

const fixture = async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'honcho-outbox-test-'));
  const writes = [], states = [], stored = [];
  let failed = false, ambiguous = false, retryableFailures = 0;
  const session = {
    id: 'project-a',
    addMessages: async messages => {
      writes.push(messages);
      if (messages.some(message => message.content.length > 25000)) {
        const error = new Error('synthetic server validation failure');
        error.status = 422;
        throw error;
      }
      if (ambiguous) { stored.push(...messages); throw new Error('synthetic lost response'); }
      if (retryableFailures > 0) {
        retryableFailures--;
        const error = new Error('synthetic transient failure');
        error.name = 'ConnectionError';
        throw error;
      }
      if (failed) throw new Error('synthetic offline');
      stored.push(...messages);
      return messages;
    },
    messages: async ({ filters }) => ({ items: stored.filter(row => row.metadata?.pi_upload_batch === filters.metadata.pi_upload_batch), hasNextPage: false }),
  };
  const handles = {
    session, sessionKey: session.id,
    userPeer: { id: 'haitao', message: (text, options) => ({ peerId: 'haitao', content: text, text, ...options }) },
    aiPeer: { id: 'pi', message: (text, options) => ({ peerId: 'pi', content: text, text, ...options }) },
    config: { workspace: 'pi', baseURL: 'http://fixture', peerName: 'haitao', aiPeer: 'pi', maxMessageLength: 25000 },
    honcho: { baseURL: 'http://fixture', session: async id => { assert.equal(id, session.id); return session; } },
  };
  return { root, handles, writes, states, stored, setFailure: value => { failed = value; }, setAmbiguous: value => { ambiguous = value; }, setRetryableFailures: value => { retryableFailures = value; },
    scheduler: () => new WriteScheduler('async', { outboxRoot: root, onStatus: status => states.push(status), retryDelaysMs: [0, 0] }),
    cleanup: () => fs.rm(root, { recursive: true, force: true }),
  };
};
const turn = [{ role: 'user', content: 'api_key=sk-fixturesecretthatmustberedacted' }, { role: 'assistant', content: 'current response' }];

test('historical unconfirmed uploads do not mask a live Honcho connection', () => {
  assert.equal(uploadStatusState({ pending: 0, failed: 0, error: null }), 'connected');
  assert.equal(uploadStatusState({ pending: 1, failed: 0, error: null }), 'syncing');
  assert.equal(uploadStatusState({ pending: 0, failed: 1, error: 'retained' }), 'degraded');
  assert.equal(uploadStatusState({ pending: 1, failed: 1, error: 'retained' }), 'syncing');
});

test('session status ignores retained uploads from another Honcho session', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'honcho-session-scope-test-'));
  try {
    const store = new UploadOutbox(root);
    const scope = { endpoint: 'http://fixture', workspace: 'pi', userPeer: 'haitao', aiPeer: 'pi' };
    const record = (id, sessionKey) => ({
      id, ...scope, sessionKey, createdAt: new Date().toISOString(), attempted: true,
      payload: [{ role: 'user', text: sessionKey }],
    });
    await store.save(record('11111111-1111-4111-8111-111111111111', 'project-a'));
    await store.save(record('22222222-2222-4222-8222-222222222222', 'project-b'));

    const scheduler = new WriteScheduler('async', { outboxRoot: root });
    await scheduler.inspect({
      sessionKey: 'project-a',
      config: { baseURL: scope.endpoint, workspace: scope.workspace },
      honcho: { baseURL: scope.endpoint },
      userPeer: { id: scope.userPeer },
      aiPeer: { id: scope.aiPeer },
    });
    assert.equal(scheduler.status.failed, 1);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('retryable transport failures use bounded automatic retries', async () => {
  const f = await fixture();
  try {
    f.setRetryableFailures(2);
    const scheduler = f.scheduler();
    await scheduler.onTurnEnd(f.handles, turn); await scheduler.flush();
    assert.equal(f.writes.length, 3);
    assert.equal(scheduler.status.failed, 0);
    assert.equal((await fs.readdir(f.root)).filter(name => name.endsWith('.json')).length, 0);
  } finally { await f.cleanup(); }
});

test('a turn is retained when lazy session initialization fails', async () => {
  const f = await fixture();
  try {
    f.handles.session = null;
    const scheduler = f.scheduler();
    await scheduler.onTurnEnd(f.handles, turn);
    assert.equal(scheduler.status.failed, 1);
    assert.equal((await fs.readdir(f.root)).filter(file => file.endsWith('.json')).length, 1);
    f.setFailure(false);
    await scheduler.recover(f.handles);
    assert.equal(scheduler.status.failed, 0);
    assert.equal(f.writes.length, 1);
  } finally { await f.cleanup(); }
});

test('automatic retry exhaustion retains the local batch', async () => {
  const f = await fixture();
  try {
    f.setRetryableFailures(3);
    const scheduler = f.scheduler();
    await scheduler.onTurnEnd(f.handles, turn); await scheduler.flush();
    assert.equal(f.writes.length, 3);
    assert.equal(scheduler.status.failed, 1);
    assert.equal((await fs.readdir(f.root)).filter(name => name.endsWith('.json')).length, 1);
  } finally { await f.cleanup(); }
});

test('failed writes survive scheduler restart and remain available to recovery', async () => {
  const f = await fixture();
  try {
    f.setFailure(true);
    const scheduler = f.scheduler();
    await scheduler.onTurnEnd(f.handles, turn); await scheduler.flush();
    assert.equal(f.writes.length, 1, 'no blind POST retry');
    assert.equal(scheduler.status.failed, 1);
    const files = (await fs.readdir(f.root)).filter(file => file.endsWith('.json'));
    assert.equal(files.length, 1);
    const filename = path.join(f.root, files[0]);
    const record = JSON.parse(await fs.readFile(filename, 'utf8'));
    assert.equal(record.sessionKey, 'project-a');
    assert(!JSON.stringify(record).includes('sk-fixturesecretthatmustberedacted'));
    assert.equal((await fs.stat(filename)).mode & 0o777, 0o600);
    assert.equal((await fs.stat(f.root)).mode & 0o777, 0o700);
    await scheduler.flush(); assert.equal(f.writes.length, 1, 'shutdown does not retry a failed task');
    f.setFailure(false);
    const resumed = f.scheduler();
    await resumed.inspect(f.handles);
    assert.equal(resumed.status.failed, 1);
    assert.equal(f.writes.length, 1, 'startup does not retry stored evidence');
    await resumed.retry(f.handles, false);
    assert.equal(f.writes.length, 1, 'unconfirmed missing/ambiguous results cannot be replayed');
    await resumed.retry(f.handles, true);
    assert.equal(f.writes.length, 2);
    assert.equal(resumed.status.failed, 0);
    assert.equal((await fs.readdir(f.root)).filter(name => name.endsWith('.json')).length, 0);
    assert(f.states.some(state => state.failed === 1));
  } finally { await f.cleanup(); }
});

test('chunking keeps continuation markers inside the server message limit', () => {
  const chunks = chunkTextSmart('x'.repeat(50_000), 25_000);
  assert(chunks.length > 1);
  assert(chunks.every(chunk => chunk.length <= 25_000));
});

test('automatic recovery drains retained batches without user confirmation', async () => {
  const f = await fixture();
  try {
    f.setFailure(true);
    const failed = f.scheduler();
    await failed.onTurnEnd(f.handles, turn); await failed.flush();
    assert.equal((await fs.readdir(f.root)).filter(name => name.endsWith('.json')).length, 1);

    f.setFailure(false);
    const resumed = f.scheduler();
    await resumed.inspect(f.handles);
    await resumed.recover(f.handles);
    assert.equal(f.writes.length, 2);
    assert.equal(resumed.status.failed, 0);
    assert.equal((await fs.readdir(f.root)).filter(name => name.endsWith('.json')).length, 0);
  } finally { await f.cleanup(); }
});

test('automatic recovery repairs an oversized legacy batch when no chunk was accepted', async () => {
  const f = await fixture();
  try {
    const store = new UploadOutbox(f.root);
    await store.save({
      id: '33333333-3333-4333-8333-333333333333',
      endpoint: 'http://fixture', workspace: 'pi', sessionKey: 'project-a', userPeer: 'haitao', aiPeer: 'pi',
      createdAt: new Date().toISOString(), attempted: true,
      payload: [{ role: 'user', text: 'x'.repeat(25_008) }, { role: 'assistant', text: 'y'.repeat(25_012) }],
    });
    const scheduler = f.scheduler();
    await scheduler.recover(f.handles);
    assert.equal(f.writes.length, 1);
    assert(f.writes[0].every(message => message.content.length <= 25_000));
    assert.equal(scheduler.status.failed, 0);
    assert.equal((await fs.readdir(f.root)).filter(name => name.endsWith('.json')).length, 0);
  } finally { await f.cleanup(); }
});

test('automatic recovery reclaims a stale legacy lock before draining evidence', async () => {
  const f = await fixture();
  try {
    f.setFailure(true);
    const failed = f.scheduler();
    await failed.onTurnEnd(f.handles, turn); await failed.flush();
    const filename = (await fs.readdir(f.root)).find(file => file.endsWith('.json'));
    assert.ok(filename);
    const lock = path.join(f.root, `${filename}.lock`);
    await fs.mkdir(lock);
    const stale = new Date(Date.now() - 25 * 60 * 60 * 1000);
    await fs.utimes(lock, stale, stale);

    f.setFailure(false);
    const resumed = f.scheduler();
    await resumed.recover(f.handles);
    assert.equal(f.writes.length, 2);
    assert.equal(resumed.status.failed, 0);
    assert.equal((await fs.readdir(f.root)).filter(name => name.endsWith('.json')).length, 0);
  } finally { await f.cleanup(); }
});

test('lost response reconciles accepted messages without replay', async () => {
  const f = await fixture();
  try {
    f.setAmbiguous(true);
    const scheduler = f.scheduler();
    await scheduler.onTurnEnd(f.handles, turn); await scheduler.flush();
    assert.equal(scheduler.status.failed, 1);
    f.setAmbiguous(false);
    await scheduler.retry(f.handles, false);
    assert.equal(f.writes.length, 1);
    assert.equal(scheduler.status.failed, 0);
  } finally { await f.cleanup(); }
});

test('different service/workspace cannot consume stored evidence', async () => {
  const f = await fixture();
  try {
    f.setFailure(true);
    const scheduler = f.scheduler();
    await scheduler.onTurnEnd(f.handles, turn); await scheduler.flush();
    f.setFailure(false);
    await scheduler.retry({ ...f.handles, config: { ...f.handles.config, workspace: 'other' } }, true);
    assert.equal(f.writes.length, 1);
    assert.equal((await fs.readdir(f.root)).filter(name => name.endsWith('.json')).length, 1);
  } finally { await f.cleanup(); }
});

test('large turns obey the server 100-message limit without losing stable chunk IDs', async () => {
  const f = await fixture();
  try {
    f.handles.config.maxMessageLength = 10;
    const scheduler = f.scheduler();
    await scheduler.onTurnEnd(f.handles, [{ role: 'user', content: 'x'.repeat(1300) }, { role: 'assistant', content: 'y'.repeat(1300) }]);
    await scheduler.flush();
    assert.equal(f.writes.length, 3);
    assert(f.writes.every(batch => batch.length <= 100));
    assert.equal(f.stored.length, 260);
    assert.equal(new Set(f.stored.map(row => row.metadata.pi_upload_index)).size, 260);
    assert.equal(scheduler.status.failed, 0);
  } finally { await f.cleanup(); }
});

test('pending writes keep original session and do not report connected before completion', async () => {
  const f = await fixture();
  try {
    let finish, started;
    const entered = new Promise(resolve => { started = resolve; });
    f.handles.session.addMessages = () => new Promise(resolve => { finish = resolve; started(); });
    const scheduler = f.scheduler();
    await scheduler.onTurnEnd(f.handles, turn);
    assert.equal(scheduler.status.pending, 1);
    await entered;
    f.handles.session = { id: 'project-b' };
    finish([]); await scheduler.flush();
    assert.equal(scheduler.status.pending, 0);
    assert.equal(scheduler.status.failed, 0);
  } finally { await f.cleanup(); }
});

// A session replacement invalidates the extension ctx: every property read on it
// throws. 2026-10-17 a stale ctx reached the catch of initialize(), setStatus read
// ctx.mode outside its try, the rejection went unhandled and took the whole pi-web
// process down (exit 7) with every other session in it.
const staleCtx = () => {
  const stale = () => { throw new Error('This extension ctx is stale after session replacement or reload.'); };
  return {
    get cwd() { return stale(); }, get mode() { return stale(); }, get ui() { return stale(); },
    sessionManager: { buildContextEntries: () => [] },
  };
};
const loadFromIndex = async (from, to, context) => {
  const { stripTypeScriptTypes } = await import('node:module');
  const source = await fs.readFile(new URL('../extensions/index.ts', import.meta.url), 'utf8');
  const a = source.indexOf(from), b = source.indexOf(to, a);
  assert.ok(a >= 0 && b > a, `index.ts section not found: ${from}`);
  return vm.runInContext(stripTypeScriptTypes(source.slice(a, b)), context);
};

test('status updates tolerate a ctx invalidated by session replacement', async () => {
  const context = vm.createContext({});
  await loadFromIndex('const setStatus =', 'const MIGRATION_DIR', context);
  const setStatus = vm.runInContext('setStatus', context);
  assert.doesNotThrow(() => setStatus(staleCtx(), 'offline'));
  assert.doesNotThrow(() => setStatus({ mode: 'rpc', get ui() { throw new Error('stale'); } }, 'syncing'));

  const shown = [];
  const ui = { setStatus: (id, text) => shown.push([id, text]) };
  setStatus({ mode: 'rpc', ui }, 'connected');
  setStatus({ mode: 'tui', ui }, 'degraded');
  setStatus({ ui }, 'off');
  setStatus({ mode: 'json', ui }, 'offline');
  assert.deepEqual(shown, [
    ['honcho', '🧠 Honcho connected'],
    ['honcho', '🧠 Honcho connected · unconfirmed'],
    ['honcho', '🧠 Honcho off'],
  ]);
});

test('initialization with a ctx invalidated mid-flight settles without an unhandled rejection', async () => {
  const logged = [];
  const context = vm.createContext({
    console: { error: (...args) => logged.push(args.join(' ')), log() {} },
    isCurrentMemoryContext: () => false,
    projectIdentity: async () => { throw new Error('stale'); },
    resolveConfig: async () => ({ enabled: true, apiKey: 'test-key', recallMode: 'hybrid', writeFrequency: 'async' }),
    bootstrap: async () => ({}),
    uploadStatusState: () => 'connected', WriteScheduler: class { reset() {} },
  });
  await loadFromIndex('const setStatus =', 'const MIGRATION_DIR', context);
  vm.runInContext('let initializing = null; let initializationGeneration = 0; let preferenceRecallAttempted = false; let activeScope = null; let memoryIdentity = null; let sessionHandles = null; let recallMode = "hybrid"; let injectedPreferences = 0; let scheduler = null;' +
    'const memoryContext = { clearCachedContext() {}, clearRecallDiagnostics() {}, getRenderedPreferenceCount: () => 0 }; const connectionIdentity = () => "identity";' +
    'const readSessionMemoryState = () => ({ attempted: true, activeScope: { cwd: "/isolated", projectId: null, identity: null } }); const restoreSessionMemoryContext = () => false; const nonMemoryReason = () => null;', context);
  await loadFromIndex('  const initialize = (ctx', '  pi.on("session_start"', context);
  vm.runInContext('globalThis.run = ctx => { initialize(ctx); return initializing; };', context);
  await assert.doesNotReject(context.run(staleCtx()));
  assert.equal(logged.length, 1);
  assert.match(logged[0], /initialization failed: .*stale/);
});

test('credential sanitization redacts JSON token fields, JWTs, and fenced credential dumps idempotently', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
  const input = JSON.stringify({
    access_token: jwt,
    refresh_token: 'refresh-fixture-secret-value-1234',
    id_token: 'id-fixture-secret-value-5678',
    token_count: 42,
  });
  const once = sanitizeCredentials(`${input}\nbare ${jwt}`);
  assert.doesNotMatch(once, /eyJhbGciOi/);
  assert.doesNotMatch(once, /refresh-fixture-secret-value-1234/);
  assert.doesNotMatch(once, /id-fixture-secret-value-5678/);
  assert.match(once, /"token_count":42/);
  assert.equal(sanitizeCredentials(once), once);
  const spaced = sanitizeCredentials("DATABASE_URL = postgres://user:secret@db.example/production");
  assert.doesNotMatch(spaced, /postgres:\/\/user:secret@db\.example/);

  const fenced = '```json\n' + 'x'.repeat(500) + `\n"access_token": "${jwt}"\n` + '```';
  assert.equal(stripToolOutput(fenced), '```\n[tool output redacted — contained potential credentials]\n```');
});
