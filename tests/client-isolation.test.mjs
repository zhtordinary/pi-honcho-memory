import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import { stripTypeScriptTypes } from 'node:module';

const source = await fs.readFile(new URL('../extensions/client.ts', import.meta.url), 'utf8');
const start = source.indexOf('const sessionPromises');
const end = source.indexOf('export const bootstrap', start);
assert.ok(start >= 0 && end > start);
const code = stripTypeScriptTypes(source.slice(start, end).replaceAll('export const ', 'const '));

function client() {
  const context = vm.createContext({});
  vm.runInContext(`${code}\nglobalThis.select = selectSession;`, context);
  return context.select;
}

test('concurrent sessions with the same key never share an in-flight Honcho session', async () => {
  const select = client();
  let release;
  const barrier = new Promise(resolve => { release = resolve; });
  const make = workspace => {
    const session = { workspace, addPeers: async () => {} };
    const handles = { session: null, sessionKey: 'initial', userPeer: {}, aiPeer: {},
      config: {}, honcho: { session: async () => { await barrier; return session; } } };
    return { handles, session };
  };
  const a = make('workspace-a'), b = make('workspace-b');
  const first = select(a.handles, 'same-key');
  const second = select(b.handles, 'same-key');
  release();
  assert.equal(await first, a.session);
  assert.equal(await second, b.session);
  assert.equal(a.handles.session, a.session);
  assert.equal(b.handles.session, b.session);
});

test('a late session result cannot overwrite a newer active session key', async () => {
  const select = client();
  let resolveA, resolveB;
  const sessionA = { id: 'project-a', addPeers: async () => {} };
  const sessionB = { id: 'project-b', addPeers: async () => {} };
  const handles = { session: null, sessionKey: 'project-a', userPeer: {}, aiPeer: {}, config: {},
    honcho: { session: async key => new Promise(resolve => { if (key === 'project-a') resolveA = () => resolve(sessionA); else resolveB = () => resolve(sessionB); }) } };
  const first = select(handles, 'project-a');
  handles.sessionKey = 'project-b';
  const second = select(handles, 'project-b');
  resolveA();
  resolveB();
  assert.equal(await first, sessionB);
  assert.equal(await second, sessionB);
  assert.equal(handles.sessionKey, 'project-b');
  assert.equal(handles.session, sessionB);
});

test('repeated selection on one session still coalesces in-flight work', async () => {
  const select = client();
  let calls = 0, release;
  const barrier = new Promise(resolve => { release = resolve; });
  const session = { addPeers: async () => {} };
  const handles = { session: null, sessionKey: 'initial', userPeer: {}, aiPeer: {}, config: {},
    honcho: { session: async () => { calls++; await barrier; return session; } } };
  const first = select(handles, 'same-key');
  const second = select(handles, 'same-key');
  release();
  assert.equal(await first, session);
  assert.equal(await second, session);
  assert.equal(calls, 1);
});
