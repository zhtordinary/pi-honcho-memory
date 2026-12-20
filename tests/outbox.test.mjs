import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { UploadOutbox } from '../extensions/outbox.ts';

const setup = async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'honcho-outbox-boundary-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = new UploadOutbox(path.join(root, 'outbox'));
  const record = { id: randomUUID(), endpoint: 'http://fixture', workspace: 'pi', sessionKey: 'project', userPeer: 'haitao', aiPeer: 'pi', createdAt: new Date().toISOString(), attempted: false, payload: [{ role: 'user', text: 'fixture' }] };
  const handles = { sessionKey: record.sessionKey, config: { baseURL: 'http://fixture', workspace: 'pi' }, honcho: { baseURL: 'http://fixture' }, userPeer: { id: 'haitao' }, aiPeer: { id: 'pi' } };
  return { root, store, record, handles };
};

test('batch lock admits one writer and retains another writer request', async t => {
  const { store, record, handles } = await setup(t);
  await store.save(record);
  const unlock = await store.lock(record);
  await assert.rejects(store.lock(record), /locked/);
  assert.equal((await store.list(handles)).length, 1);
  await unlock();
  const next = await store.lock(record); await next();
});

test('stale legacy lock is reclaimed without deleting the upload evidence', async t => {
  const { store, record } = await setup(t);
  await store.save(record);
  const lock = path.join(store.root, `${record.id}.json.lock`);
  await fs.mkdir(lock);
  const stale = new Date(Date.now() - 25 * 60 * 60 * 1000);
  await fs.utimes(lock, stale, stale);

  const unlock = await store.lock(record);
  await unlock();
  assert.equal((await fs.readdir(store.root)).filter(name => name.endsWith('.json')).length, 1);
});

test('dead owner lock is reclaimed but a live owner lock is retained', async t => {
  const { store, record } = await setup(t);
  await store.save(record);
  const lock = path.join(store.root, `${record.id}.json.lock`);
  await fs.mkdir(lock);
  await fs.writeFile(path.join(lock, 'owner.json'), JSON.stringify({
    pid: 2147483647,
    token: 'dead-owner',
    acquiredAt: new Date(Date.now() - 60_000).toISOString(),
  }));
  const unlock = await store.lock(record);
  await unlock();

  const active = await store.lock(record);
  await assert.rejects(store.lock(record), /locked/);
  await active();
});

test('stale outbox snapshots fail closed instead of replaying or deleting another writer result', async t => {
  const { store, record, handles } = await setup(t);
  await store.save(record);
  const stale = (await store.list(handles))[0];
  assert.ok(stale);

  const writer = await store.lock(stale);
  const changed = { ...stale, attempted: true };
  await writer.save(changed, stale);
  await writer();

  await assert.rejects(store.lock(stale), /changed/);
  assert.equal((await store.list(handles))[0].attempted, true);

  const remover = await store.lock(changed);
  await remover.remove(changed);
  await remover();
  await assert.rejects(store.lock(changed), /changed/);
});

test('outbox symlinks and invalid records fail closed without reading outside content', async t => {
  const { root, store, record, handles } = await setup(t);
  const outside = path.join(root, 'outside.json');
  await fs.writeFile(outside, JSON.stringify(record));
  await store.save(record);
  const filename = path.join(store.root, `${record.id}.json`);
  await fs.unlink(filename); await fs.symlink(outside, filename);
  await assert.rejects(store.list(handles), /Unsafe/);
  await fs.unlink(filename); await fs.writeFile(filename, JSON.stringify({ ...record, payload: [null] }));
  await assert.rejects(store.list(handles), /Invalid/);
  assert.equal(await fs.readFile(outside, 'utf8'), JSON.stringify(record));
});

test('source upload clients do not apply SDK automatic POST retries', async () => {
  const source = await fs.readFile(new URL('../extensions/client.ts', import.meta.url), 'utf8');
  assert.equal((source.match(/maxRetries: 0/g) || []).length, 2);
});
