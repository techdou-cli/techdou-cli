import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, mkdir, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { run, parseArgs } from '../src/cli.js';
import { FakeClient, archive, prepared, COMMIT_A, COMMIT_B, ORGANIZATION, skillText } from './fixture.js';
import { installBatch } from '../src/store.js';
import { bundledCatalog } from '../src/catalog.js';
import { CliError } from '../src/errors.js';
import { GitHubClient } from '../src/github.js';
import { ORGANIZATION_OWNER, ORGANIZATION_ID, legacyRepositoryId } from '../src/repositories.js';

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
  client.organizationId = ORGANIZATION.id;
  const bundle = await bundledCatalog();
  const pushed = '2026-10-05T00:00:00Z';
  const cache = path.join(root, 'catalog');
  await mkdir(cache);
  await writeFile(path.join(cache, 'catalog.json'), JSON.stringify({ ...bundle, projects: bundle.projects.map((p) => {
    const organization = p.id.startsWith(`${ORGANIZATION_OWNER}/`);
    return { ...p, ownerId: organization ? ORGANIZATION.id : undefined, discovery: { status: 'complete', rootOnly: organization, pushedAt: pushed, branch: 'main', warnings: [] } };
  }) }));
  const discovered = `${ORGANIZATION_OWNER}/brand-new`;
  client.repositories = async (owner) => {
    const curated = bundle.projects.filter((p) => p.id.startsWith(owner + '/')).map((p) => ({ full_name: p.id, id: p.repositoryId ?? legacyRepositoryId(p.id), owner: owner === ORGANIZATION_OWNER ? ORGANIZATION : undefined, private: false, fork: false, default_branch: 'main', pushed_at: pushed }));
    if (owner === ORGANIZATION_OWNER) curated.push({ full_name: discovered, id: 29, owner: ORGANIZATION, private: false, fork: false, topics: [], default_branch: 'main', pushed_at: pushed });
    return curated;
  };
  client.tree = async () => ({ sha: COMMIT_A, tree: [{ path: 'SKILL.md', mode: '100644', type: 'blob', sha: COMMIT_A, size: 100 }] });
  client.blob = async () => skillText();
  const runtime = { client, configDirectory: path.join(root, 'catalog') };
  const refresh = await invoke(['catalog', 'refresh', '--json'], runtime);
  assert.equal(refresh.data.scanned, 1);
  assert.equal(refresh.data.partial, false);
  const list = await invoke(['list', 'demo-skill', '--json'], runtime);
  assert.equal(list.data.projects[0].id, discovered);
  const info = await invoke(['info', 'demo-skill', '--json'], runtime);
  assert.equal(info.data.project.discovery.status, 'complete');
  const api = 'https://api.github.com';
  const installer = new GitHubClient({ token: '', organizationId: ORGANIZATION.id, fetchImpl: async (url) => {
    switch (url) {
      case `${api}/repositories/29`: return Response.json({ full_name: discovered, id: 29, owner: ORGANIZATION, private: false, default_branch: 'main' });
      case `${api}/repos/${discovered}/commits/main`: return Response.json({ sha: COMMIT_A });
      case `https://codeload.github.com/${discovered}/tar.gz/${COMMIT_A}`: return new Response(archive());
      default: assert.fail(`unexpected request: ${url}`);
    }
  } });
  const installed = await invoke(['install', `https://github.com/${discovered}`, '--to', path.join(root, 'skills'), '--json'], { ...runtime, client: installer });
  assert.equal(installed.code, 0, installed.output);
  assert.equal(installed.data.source.repo, discovered);
  assert.equal(installed.data.installations[0].repositoryId, 29);
});

test('an old explicit GitHub tree URL installs from the verified relocated repository', async (t) => {
  const root = await temp(t);
  const canonical = `${ORGANIZATION_OWNER}/new-demo`;
  const api = 'https://api.github.com';
  const client = new GitHubClient({ token: '', organizationId: ORGANIZATION.id, fetchImpl: async (url) => {
    switch (url) {
      case `${api}/repos/techdou/demo`: return new Response(null, { status: 301, headers: { location: `${api}/repositories/17` } });
      case `${api}/repositories/17`: return Response.json({ full_name: canonical, id: 17, owner: ORGANIZATION, private: false, default_branch: 'main' });
      case `${api}/repos/${canonical}/commits/release`: return Response.json({ sha: COMMIT_A });
      case `https://codeload.github.com/${canonical}/tar.gz/${COMMIT_A}`: return new Response(archive('demo-skill', '1.0.0', 'skills/demo'));
      default: assert.fail(`unexpected request: ${url}`);
    }
  } });
  const result = await invoke(['install', 'https://github.com/techdou/demo/tree/release/skills/demo', '--to', root, '--json'], { client, configDirectory: path.join(root, 'cache') });
  assert.equal(result.code, 0, result.output);
  assert.equal(result.data.installations[0].repo, canonical);
  assert.equal(result.data.installations[0].repositoryId, 17);
  assert.equal(result.data.installations[0].subdirectory, 'skills/demo');
  assert.equal(result.data.installations[0].ref, 'release');
});

test('removed project commands and foreign skill sources are rejected', async (t) => {
  const directory = await temp(t);
  for (const args of [['projects', 'clone', 'techdou/demo'], ['projects', 'list'], ['list', '--type', 'all']]) assert.throws(() => parseArgs(args), { code: 'usage' });
  const runtime = { configDirectory: path.join(directory, 'absent') };
  const foreign = await invoke(['install', 'other/skill', '--json'], runtime);
  assert.equal(foreign.data.error, 'outside_scope');
  const migrated = await invoke(['install', 'techdou/demo', '--json'], { ...runtime, client: { async resolve() { return { repo: 'other/demo' }; } } });
  assert.equal(migrated.data.error, 'outside_scope');
  const client = new GitHubClient({ token: '', organizationId: null, fetchImpl: async () => assert.fail('unbound sources cannot make a request') });
  const unbound = await invoke(['install', `${ORGANIZATION_OWNER}/demo`, '--to', directory, '--json'], { ...runtime, client, env: { TECHDOU_ORG_ID: String(ORGANIZATION.id), TECHDOU_ORGANIZATION_ID: String(ORGANIZATION.id) } });
  assert.equal(unbound.data.error, 'outside_scope');
  const help = await invoke(['help'], runtime);
  assert.ok(!help.output.includes('projects clone'));
  assert.equal(help.output.includes(ORGANIZATION_OWNER), ORGANIZATION_ID !== null);
});

test('update check reports the currently resolved source for an unverified legacy installation', async (t) => {
  const root = await temp(t);
  await installBatch(root, [prepared()]);
  const before = await readFile(path.join(root, '.techdou-state.json'), 'utf8');
  const canonical = `${ORGANIZATION_OWNER}/demo-renamed`;
  const api = 'https://api.github.com';
  const requested = [];
  const client = new GitHubClient({ token: '', organizationId: ORGANIZATION.id, fetchImpl: async (url) => {
    requested.push(url);
    switch (url) {
      case `${api}/repos/techdou/demo`: return new Response(null, { status: 301, headers: { location: '/repositories/17' } });
      case `${api}/repositories/17`: return Response.json({ full_name: canonical, id: 17, owner: ORGANIZATION, private: false });
      case `${api}/repos/${canonical}/commits/main`: return Response.json({ sha: COMMIT_B });
      default: assert.fail(`unexpected request: ${url}`);
    }
  } });
  const args = ['update', '--to', root];
  assert.equal((await invoke([...args, '--json'], { client })).data.error, 'unverified_source');
  assert.deepEqual(requested, []);
  const checked = await invoke([...args, '--check', '--json'], { client });
  const result = checked.data.checks[0];
  assert.equal(result.sourceVerified, false);
  assert.equal(result.resolvedRepo, canonical);
  assert.equal(result.resolvedRepositoryId, 17);
  assert.equal(result.latestCommit, COMMIT_B);
  assert.equal(result.updateAvailable, null);
  const human = await invoke([...args, '--check'], { client });
  assert.ok(human.output.includes('来源未验证'));
  assert.ok(human.output.includes(`${canonical}（GitHub ID 17）`));
  assert.equal(requested.length, 6);
  assert.equal(await readFile(path.join(root, '.techdou-state.json'), 'utf8'), before);
});
