import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { projectOutboxRoot, readProjectWorkspace } from '../extensions/project-workspace.ts';
import { resolveConfig } from '../extensions/config.ts';

const sample = { workspace: 'isolated-workspace', peerName: 'isolated-user', aiPeer: 'isolated-assistant' };
const setup = async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'honcho-project-workspace-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(join(cwd, '.pi'));
  return { cwd, file: join(cwd, '.pi', 'honcho-workspace.json'), settings: join(cwd, '.pi', 'settings.json') };
};
const ctx = (cwd, trusted = true) => ({ cwd, isProjectTrusted: () => trusted });

test('a project without an override keeps the inherited connection', async t => {
  const { cwd } = await setup(t);
  assert.equal(await readProjectWorkspace(ctx(cwd, false)), null);
});

test('a trusted project can select an isolated workspace and peers', async t => {
  const { cwd, file, settings } = await setup(t);
  await writeFile(settings, '{}'); await writeFile(file, JSON.stringify(sample));
  assert.deepEqual(await readProjectWorkspace(ctx(cwd)), sample);
  await assert.rejects(readProjectWorkspace(ctx(cwd, false)), /trust/i);
});

test('isolated identity overrides inherited identity and disables linked workspaces', async t => {
  const { cwd, file, settings } = await setup(t);
  await writeFile(settings, '{}'); await writeFile(file, JSON.stringify(sample));
  const keys = ['HONCHO_WORKSPACE_ID', 'HONCHO_PEER_NAME', 'HONCHO_AI_PEER'];
  const previous = keys.map(key => process.env[key]);
  process.env.HONCHO_WORKSPACE_ID = 'inherited-workspace';
  process.env.HONCHO_PEER_NAME = 'inherited-user';
  process.env.HONCHO_AI_PEER = 'inherited-assistant';
  try {
    const config = await resolveConfig(ctx(cwd));
    assert.equal(config.workspace, sample.workspace);
    assert.equal(config.peerName, sample.peerName);
    assert.equal(config.aiPeer, sample.aiPeer);
    assert.equal(config.projectWorkspace, true);
    assert.deepEqual(config.linkedHosts, []);
    process.env.HONCHO_WORKSPACE_ID = sample.workspace;
    await assert.rejects(resolveConfig(ctx(cwd)), /differ from the shared workspace/i);
  } finally {
    keys.forEach((key, index) => previous[index] === undefined ? delete process.env[key] : process.env[key] = previous[index]);
  }
});

test('an isolation override must be trust-gated and cannot carry credentials or endpoints', async t => {
  const { cwd, file, settings } = await setup(t);
  await writeFile(file, JSON.stringify(sample));
  await assert.rejects(readProjectWorkspace(ctx(cwd)), /settings/i);
  await writeFile(settings, '{}');
  for (const invalid of [
    { ...sample, apiKey: 'fixture-only' },
    { ...sample, endpoint: 'https://invalid.test' },
    { ...sample, workspace: '' },
    { ...sample, peerName: '../other' },
    { workspace: sample.workspace, peerName: sample.peerName },
  ]) {
    await writeFile(file, JSON.stringify(invalid));
    await assert.rejects(readProjectWorkspace(ctx(cwd)), /workspace|isolation/i);
  }
});

test('isolated outboxes have distinct private roots without reading existing batches', async t => {
  const { cwd } = await setup(t);
  const previous = process.env.HOME;
  process.env.HOME = cwd;
  try {
    const existing = join(cwd, '.honcho', 'outbox');
    await mkdir(existing, { recursive: true });
    const sentinel = join(existing, 'unrelated.json');
    await writeFile(sentinel, 'fixture-only');
    const first = await projectOutboxRoot('/project-a', 'a'.repeat(64));
    const second = await projectOutboxRoot('/project-b', 'a'.repeat(64));
    const third = await projectOutboxRoot('/project-a', 'b'.repeat(64));
    assert.ok(first.startsWith(existing + '/project-'));
    assert.notEqual(first, second); assert.notEqual(first, third);
    assert.equal(await readFile(sentinel, 'utf8'), 'fixture-only');
  } finally {
    if (previous === undefined) delete process.env.HOME; else process.env.HOME = previous;
  }
});

test('configuration and trust-gate symlinks are rejected', async t => {
  const { cwd, file, settings } = await setup(t);
  const external = join(cwd, 'external.json');
  await writeFile(external, JSON.stringify(sample));
  await writeFile(settings, '{}'); await symlink(external, file);
  await assert.rejects(readProjectWorkspace(ctx(cwd)), /file|symlink/i);
  await rm(file); await writeFile(file, JSON.stringify(sample));
  await rm(settings); await symlink(external, settings);
  await assert.rejects(readProjectWorkspace(ctx(cwd)), /settings|symlink/i);
});
