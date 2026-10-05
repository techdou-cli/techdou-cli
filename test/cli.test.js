import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, mkdir, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { run, parseArgs } from '../src/cli.js';
import { FakeClient, prepared, COMMIT_A, skillText } from './fixture.js';
import { installBatch } from '../src/store.js';
import { bundledCatalog } from '../src/catalog.js';
import { CliError } from '../src/errors.js';

async function temp(t) {
  const root = await mkdtemp(path.join(await realpath(os.tmpdir()), 'techdou-cli-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function invoke(args, runtime = {}) {
  let output = '', error = '';
  const code = await run(args, { stdout: { write(text) { output += text; } }, stderr: { write(text) { error += text; } }, ...runtime });
  return { code, output, error, ...(args.includes('--json') ? { data: JSON.parse(output) } : {}) };
}

test('parser rejects misplaced, conflicting, duplicated and missing flags', () => {
  assert.equal(parseArgs(['skills', 'install', 'demo', '--to=agents']).command, 'install');
  for (const args of [['install'], ['install', 'demo', '--all', '--skill', 'demo'], ['list', '--to', 'agents'], ['list', '--unknown'], ['install', 'demo', '--ref'], ['status', '--to', 'agents', '--to', 'codex'], ['list', '--type', 'wrong'], ['--version', 'install']]) assert.throws(() => parseArgs(args), { code: 'usage' });
});

test('offline JSON queries work without network or valid credentials', async (t) => {
  const directory = await temp(t);
  const runtime = { configDirectory: path.join(directory, 'absent'), env: { GH_TOKEN: 'invalid\nvalue' } };
  const list = await invoke(['list', 'agnes', '--json'], runtime);
  assert.equal(list.code, 0);
  assert.equal(list.data.projects[0].skills[0].name, 'agnes-ai-generation');
  const ambiguous = await invoke(['info', 'ai-trainer-exam', '--json'], runtime);
  assert.equal(ambiguous.data.error, 'unknown_project');
  assert.equal(ambiguous.code, 1);
  const usage = await invoke(['install', '--json'], runtime);
  assert.equal(usage.code, 2);
  assert.equal(usage.data.error, 'usage');
});

test('CLI install, status and explicit remove confirmation work together', async (t) => {
  const root = await temp(t);
  const runtime = { client: new FakeClient(), configDirectory: path.join(root, 'cache') };
  const install = await invoke(['install', 'techdou/demo', '--to', root, '--json'], runtime);
  assert.equal(install.code, 0);
  const status = await invoke(['status', '--to', root, '--json'], runtime);
  assert.equal(status.data.installations[0].integrity, 'clean');
  const denied = await invoke(['remove', 'demo-skill', '--to', root, '--json'], runtime);
  assert.equal(denied.data.error, 'confirmation_required');
  assert.ok(await readFile(path.join(root, 'demo-skill', 'SKILL.md')));
  const removed = await invoke(['remove', 'demo-skill', '--to', root, '--yes', '--json'], runtime);
  assert.equal(removed.data.removed, 'demo-skill');
});

test('errors redact explicit environment tokens without exposing upstream failures', async (t) => {
  const root = await temp(t);
  const client = { async resolve() { throw new CliError('network', 'failed test-secret'); } };
  const result = await invoke(['install', 'techdou/demo', '--to', root, '--json'], { client, configDirectory: path.join(root, 'cache'), env: { GH_TOKEN: 'test-secret' } });
  assert.ok(!result.output.includes('test-secret'));
  assert.ok(result.data.message.includes('隐藏令牌'));
});

test('invalid cache and unmanaged skill removal return stable JSON errors', async (t) => {
  const root = await temp(t);
  await writeFile(path.join(root, 'catalog.json'), '{bad');
  const result = await invoke(['list', '--json'], { configDirectory: root });
  assert.equal(result.data.error, 'invalid_catalog');
  await installBatch(root, [prepared()]);
  const removed = await invoke(['remove', 'other', '--to', root, '--yes', '--json']);
  assert.equal(removed.data.error, 'not_managed');
});

test('catalog refresh discovers a new skill that list, info and install can use immediately', async (t) => {
  const root = await temp(t);
  const client = new FakeClient();
  const bundle = await bundledCatalog();
  const pushed = '2026-10-05T00:00:00Z';
  const cache = path.join(root, 'catalog');
  await mkdir(cache);
  await writeFile(path.join(cache, 'catalog.json'), JSON.stringify({ ...bundle, projects: bundle.projects.map((p) => ({ ...p, discovery: { status: 'complete', pushedAt: pushed, branch: 'main', warnings: [] } })) }));
  client.repositories = async (owner) => owner === 'techdou' ? [...bundle.projects.map((p) => ({ full_name: p.id, default_branch: 'main', pushed_at: pushed })), { full_name: 'techdou/brand-new', fork: false, topics: ['agent-skill'], default_branch: 'main', pushed_at: pushed }] : [];
  client.tree = async () => ({ sha: COMMIT_A, tree: [{ path: 'SKILL.md', mode: '100644', type: 'blob', sha: COMMIT_A, size: 100 }] });
  client.blob = async () => skillText();
  const runtime = { client, configDirectory: path.join(root, 'catalog') };
  const refresh = await invoke(['catalog', 'refresh', '--json'], runtime);
  assert.equal(refresh.data.scanned, 1);
  assert.equal(refresh.data.partial, false);
  const list = await invoke(['list', 'demo-skill', '--json'], runtime);
  assert.equal(list.data.projects[0].id, 'techdou/brand-new');
  const info = await invoke(['info', 'demo-skill', '--json'], runtime);
  assert.equal(info.data.project.discovery.status, 'complete');
  const installed = await invoke(['install', 'demo-skill', '--to', path.join(root, 'skills'), '--json'], runtime);
  assert.equal(installed.code, 0);
  assert.equal(installed.data.source.repo, 'techdou/brand-new');
});

test('removed project commands and foreign skill sources are rejected', async (t) => {
  const directory = await temp(t);
  for (const args of [['projects', 'clone', 'techdou/demo'], ['projects', 'list'], ['list', '--type', 'all']]) assert.throws(() => parseArgs(args), { code: 'usage' });
  const runtime = { configDirectory: path.join(directory, 'absent') };
  const foreign = await invoke(['install', 'other/skill', '--json'], runtime);
  assert.equal(foreign.data.error, 'outside_scope');
  const migrated = await invoke(['install', 'techdou/demo', '--json'], { ...runtime, client: { async resolve() { return { repo: 'other/demo' }; } } });
  assert.equal(migrated.data.error, 'outside_scope');
  const help = await invoke(['help'], runtime);
  assert.ok(!help.output.includes('projects clone'));
  assert.ok(help.output.includes('38'));
});
