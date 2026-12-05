import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile, mkdir, symlink, readdir, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { installBatch, readState, removeSkill, targetRoot, withLock } from '../src/store.js';
import { status, update, install } from '../src/manager.js';
import { archive, prepared, COMMIT_A, COMMIT_B, ORGANIZATION, FakeClient } from './fixture.js';
import { GitHubClient } from '../src/github.js';
import { ORGANIZATION_OWNER } from '../src/repositories.js';

async function temp(t) {
  // macOS exposes /var as a system link; fixtures must use its real temp path.
  const root = await mkdtemp(path.join(await realpath(os.tmpdir()), 'techdou-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('install, status, idempotence, update check and remove lifecycle', async (t) => {
  const root = await temp(t);
  const client = new FakeClient();
  const project = { repo: 'techdou/demo' };
  await install(client, root, project);
  assert.equal((await status(root)).installations[0].integrity, 'clean');
  assert.deepEqual((await install(client, root, project)).unchanged, ['demo-skill']);
  client.commit = COMMIT_B; client.version = '2.0.0';
  const downloads = client.downloads;
  const result = await update(client, root, { check: true });
  assert.equal(result.checks[0].updateAvailable, true);
  assert.equal(client.downloads, downloads);
  assert.equal((await readState(root)).installations['demo-skill'].commit, COMMIT_A);
  await update(client, root);
  assert.equal((await readState(root)).installations['demo-skill'].commit, COMMIT_B);
  await removeSkill(root, 'demo-skill');
  assert.equal((await status(root)).installations.length, 0);
});

test('never overwrites unmanaged directories or changes managed origins', async (t) => {
  const root = await temp(t);
  await mkdir(path.join(root, 'demo-skill')); await writeFile(path.join(root, 'demo-skill', 'user.txt'), 'keep');
  await assert.rejects(installBatch(root, [prepared()]), { code: 'unmanaged_directory' });
  assert.equal(await readFile(path.join(root, 'demo-skill', 'user.txt'), 'utf8'), 'keep');
  await assert.rejects(removeSkill(root, 'demo-skill'), { code: 'not_managed' });
  await rm(path.join(root, 'demo-skill'), { recursive: true });
  await installBatch(root, [prepared()]);
  const wrong = prepared('demo-skill', COMMIT_B); wrong.source.repo = 'other/demo';
  await assert.rejects(installBatch(root, [wrong], { update: true }), { code: 'source_mismatch' });
});

test('local edits and untracked files block update and uninstall', async (t) => {
  const root = await temp(t); await installBatch(root, [prepared()]);
  await writeFile(path.join(root, 'demo-skill', 'local.txt'), 'user work');
  assert.equal((await status(root)).installations[0].integrity, 'modified');
  await assert.rejects(installBatch(root, [prepared('demo-skill', COMMIT_B)], { update: true }), { code: 'local_changes' });
  await assert.rejects(removeSkill(root, 'demo-skill'), { code: 'local_changes' });
  assert.equal(await readFile(path.join(root, 'demo-skill', 'local.txt'), 'utf8'), 'user work');
});

test('state persistence failure rolls back a multi-skill update', async (t) => {
  const root = await temp(t);
  await installBatch(root, [prepared('first'), prepared('second')]);
  await assert.rejects(installBatch(root, [prepared('first', COMMIT_B, '2.0.0'), prepared('second', COMMIT_B, '2.0.0')], { update: true, persist: async () => { throw new Error('simulated disk failure'); } }));
  for (const name of ['first', 'second']) assert.equal((await readState(root)).installations[name].commit, COMMIT_A);
  assert.ok((await status(root)).installations.every((i) => i.integrity === 'clean'));
  assert.deepEqual((await readdir(root)).sort(), ['.techdou-state.json', 'first', 'second']);
});

test('concurrent writes, state tampering and traversal are rejected', async (t) => {
  const root = await temp(t);
  await withLock(root, () => assert.rejects(installBatch(root, [prepared()]), { code: 'locked' }));
  await writeFile(path.join(root, '.techdou-state.json'), '{broken');
  await assert.rejects(readState(root), { code: 'invalid_state' });
  await rm(path.join(root, '.techdou-state.json'));
  await assert.rejects(installBatch(root, [prepared('../escape')]), { code: 'invalid_preparation' });
  await assert.rejects(removeSkill(root, '../escape'), { code: 'invalid_name' });
});

test('rejects directory links including Windows junctions', async (t) => {
  const parent = await temp(t); const actual = path.join(parent, 'actual'); const link = path.join(parent, 'link');
  await mkdir(actual); await symlink(actual, link, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(installBatch(link, [prepared()]), { code: 'linked_directory' });
  assert.deepEqual(await readdir(actual), []);
});

test('shared default and Codex override are resolved without writes', () => {
  const home = path.resolve('test-home');
  assert.equal(targetRoot(undefined, {}, home), path.join(home, '.agents', 'skills'));
  assert.equal(targetRoot('codex', { CODEX_HOME: path.join(home, 'custom') }, home), path.join(home, 'custom', 'skills'));
  assert.throws(() => targetRoot(home, {}, home), { code: 'unsafe_target' });
});

test('changing a tracked branch at the same commit updates the saved ref', async (t) => {
  const root = await temp(t);
  await install(new FakeClient(), root, { repo: 'techdou/demo' });
  await update(new FakeClient(), root, { ref: 'release' });
  assert.equal((await readState(root)).installations['demo-skill'].ref, 'release');
  assert.equal((await status(root)).installations[0].integrity, 'clean');
});

test('legacy installations keep an equal-commit record and migrate during the next proven update', async (t) => {
  const root = await temp(t);
  const original = 'techdou/zcode-delegate';
  const canonical = `${ORGANIZATION_OWNER}/zcode-delegate`;
  const repositoryId = 1434706663;
  const installation = prepared();
  installation.source.repo = original;
  await installBatch(root, [installation]);
  const stateFile = path.join(root, '.techdou-state.json');
  const skillFile = path.join(root, 'demo-skill', 'SKILL.md');
  const stateBefore = await readFile(stateFile, 'utf8');
  const skillBefore = await readFile(skillFile, 'utf8');
  let commit = COMMIT_A, id = repositoryId;
  const urls = [];
  const api = 'https://api.github.com';
  const client = new GitHubClient({ token: '', organizationId: ORGANIZATION.id, fetchImpl: async (url) => {
    urls.push(url);
    switch (url) {
      case `${api}/repositories/${repositoryId}`: return Response.json({ full_name: canonical, id, owner: ORGANIZATION, private: false });
      case `${api}/repos/${canonical}/commits/main`: return Response.json({ sha: commit });
      case `https://codeload.github.com/${canonical}/tar.gz/${COMMIT_B}`: return new Response(archive('demo-skill', '2.0.0'));
      default: assert.fail(`unexpected request: ${url}`);
    }
  } });
  assert.deepEqual((await update(client, root)).unchanged, ['demo-skill']);
  assert.equal(await readFile(stateFile, 'utf8'), stateBefore);
  assert.equal(await readFile(skillFile, 'utf8'), skillBefore);
  commit = COMMIT_B;
  const check = await update(client, root, { name: original, check: true });
  assert.equal(check.checks[0].updateAvailable, true);
  assert.ok(!urls.some((url) => url.includes('codeload')));
  await update(client, root, { name: original });
  const saved = (await readState(root)).installations['demo-skill'];
  assert.equal(saved.repo, canonical);
  assert.equal(saved.repositoryId, repositoryId);
  assert.equal(saved.version, '2.0.0');
  assert.equal((await status(root)).installations[0].integrity, 'clean');
  assert.equal((await status(root, original)).installations[0].repo, canonical);

  const stateAfter = await readFile(stateFile, 'utf8');
  urls.length = 0;
  id = 18;
  await assert.rejects(update(client, root), { code: 'source_mismatch' });
  assert.deepEqual(urls, [`${api}/repositories/${repositoryId}`]);
  assert.equal(await readFile(stateFile, 'utf8'), stateAfter);
});

test('update rejects a concurrent change or uninstall before replacing any files', async (t) => {
  await t.test('concurrent update', async (t) => {
    const root = await temp(t);
    const client = new FakeClient();
    await install(client, root, { repo: 'techdou/demo' });
    client.commit = COMMIT_B;
    client.archive = async () => {
      const other = new FakeClient();
      await update(other, root, { ref: 'release' });
      return archive('demo-skill', '2.0.0');
    };
    await assert.rejects(update(client, root), { code: 'installation_changed' });
    const saved = (await readState(root)).installations['demo-skill'];
    assert.equal(saved.commit, COMMIT_A);
    assert.equal(saved.ref, 'release');
    assert.equal((await status(root)).installations[0].integrity, 'clean');
  });
  await t.test('concurrent uninstall', async (t) => {
    const root = await temp(t);
    const client = new FakeClient();
    await install(client, root, { repo: 'techdou/demo' });
    client.commit = COMMIT_B;
    client.archive = async () => {
      await removeSkill(root, 'demo-skill');
      return archive('demo-skill', '2.0.0');
    };
    await assert.rejects(update(client, root), { code: 'installation_changed' });
    assert.deepEqual((await status(root)).installations, []);
    assert.deepEqual(await readdir(root), ['.techdou-state.json']);
  });
});

test('failed first installation leaves no skills or state behind', async (t) => {
  const root = await temp(t);
  await assert.rejects(installBatch(root, [prepared('first'), prepared('second')], { persist: async () => { throw new Error('simulated failure'); } }));
  assert.deepEqual(await readdir(root), []);
});
