import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { bundledCatalog, loadCatalog, filterProjects, resolveProject, refreshCatalog } from '../src/catalog.js';
import { skillText, COMMIT_A } from './fixture.js';
import { CliError } from '../src/errors.js';

const PUSHED = '2026-10-05T00:00:00Z';
const bundle = await bundledCatalog();
function repository(full_name, extra = {}) { return { full_name, fork: false, topics: ['agent-skill'], default_branch: 'main', pushed_at: PUSHED, html_url: `https://github.com/${full_name}`, ...extra }; }
function scanningClient(repositories, trees = {}, blobs = {}) {
  const calls = [];
  return {
    calls,
    async repositories(owner) {
      const overrides = new Set(repositories.map((item) => item.full_name));
      return [...bundle.projects.filter((p) => !overrides.has(p.id)).map((p) => repository(p.id)), ...repositories].filter((item) => item.full_name.startsWith(owner + '/'));
    },
    async tree(repo, ref) { calls.push({ repo, ref }); const result = trees[repo] || { sha: COMMIT_A, tree: [], truncated: false }; if (result instanceof Error) throw result; return result; },
    async blob(_repo, sha) { const result = blobs[sha]; if (result instanceof Error) throw result; return result; }
  };
}
function entry(file, sha = COMMIT_A) { return { path: file, sha, size: 100, type: 'blob', mode: '100644' }; }

async function temp(t) {
  const root = await mkdtemp(path.join(await realpath(os.tmpdir()), 'techdou-catalog-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, 'catalog.json'), JSON.stringify({ ...bundle, projects: bundle.projects.map((p) => ({ ...p, discovery: { status: 'complete', pushedAt: PUSHED, branch: 'main', warnings: [] } })) }));
  return root;
}

test('offline inventory contains exactly the 38 authoritative skills and normalizes Agnes name', async () => {
  const names = 'agnes-ai-generation-skill ai-promo-video boson-ai-skill codex-delegate coze-ai-models dou-ai-course-video dou-tone douip-illustrations download-paper-collection edu-image-prompt gemini-delegate html-asset-toolkit image2-api interactive-doc-builder koubo-clean md-image-uploader media-transcribe mimo-audio-skill mono-diagram objstore omml-formula-skill paper-reading pet-reskin poly-tts ppt-studio qqmusic-decrypt relay-studio-media remotion-video remove-checkerboard research-paper-hub research-visual-analytics surge-publish typora-html-enhancer visualization-innovation whiteboard-video wsl-operations cf-ops feishu-bitable'.split(' ');
  assert.deepEqual(bundle.projects.map((p) => p.id).sort(), names.map((name) => 'techdou/' + name).sort());
  assert.equal(filterProjects(bundle).length, 38);
  assert.equal(bundle.projects.reduce((n, p) => n + p.skills.length, 0), 38);
  assert.equal(resolveProject(bundle, 'agnes-ai-generation').repo, 'techdou/agnes-ai-generation-skill');
  assert.equal(resolveProject(bundle, 'paper-reading').repo, 'techdou/paper-reading');
  assert.equal(resolveProject(bundle, 'techdou/unknown').audit, 'not_audited');
  assert.throws(() => resolveProject(bundle, 'unknown'), { code: 'unknown_project' });
  assert.throws(() => resolveProject(bundle, 'douknowai/lieflat-charts'), { code: 'outside_scope' });
});

test('legacy broad caches cannot add unrelated projects or old forks to the new list', async (t) => {
  const directory = await temp(t);
  const stale = { schema: 1, projects: [...bundle.projects, { id: 'techdou/oil-tone', skills: [{ name: 'oil-tone', path: '', warnings: [] }] }, { id: 'douknowai/lieflat-charts', skills: [{ name: 'lieflat-charts', path: '', warnings: [] }] }] };
  await writeFile(path.join(directory, 'catalog.json'), JSON.stringify(stale));
  const cache = await loadCatalog(directory);
  assert.equal(filterProjects(cache).length, 38);
  assert.throws(() => resolveProject(cache, 'oil-tone'), { code: 'unknown_project' });
});

test('automatic admission requires techdou, non-fork, agent-skill topic and a valid entry', async (t) => {
  const directory = await temp(t);
  const items = [repository('techdou/good'), repository('techdou/fork', { fork: true }), repository('techdou/no-topic', { topics: [] }), repository('techdou/unknown-fork', { fork: undefined }), repository('techdou/private', { private: true }), repository('douknowai/other'), repository('techdou/not-skill')];
  const trees = Object.fromEntries(items.map((item) => [item.full_name, { sha: COMMIT_A, tree: [entry('SKILL.md')] }]));
  trees['techdou/not-skill'] = { sha: COMMIT_A, tree: [] };
  const client = scanningClient(items, trees, { [COMMIT_A]: skillText('fresh-skill') });
  const result = await refreshCatalog(client, directory);
  assert.equal(result.scanned, 2);
  assert.equal(result.reused, 38);
  assert.equal(result.skills, 39);
  assert.equal(result.partial, false);
  const cache = await loadCatalog(directory);
  assert.equal(resolveProject(cache, 'fresh-skill').id, 'techdou/good');
  assert.deepEqual(client.calls.map((c) => c.repo).sort(), ['techdou/good', 'techdou/not-skill']);
  assert.equal(filterProjects(cache).length, 39);
  assert.ok(!(await readFile(result.path, 'utf8')).includes('techdou/private'));
});

test('curated repositories are eligible even without topic and when forked; nested packs are supported', async (t) => {
  const directory = await temp(t);
  const other = 'b'.repeat(40);
  const client = scanningClient([repository('techdou/paper-reading', { fork: true, topics: [], pushed_at: '2026-10-05T01:00:00Z' }), repository('techdou/new-pack')], {
    'techdou/paper-reading': { sha: COMMIT_A, tree: [entry('skills/paper-reading/SKILL.md')] },
    'techdou/new-pack': { sha: COMMIT_A, tree: [entry('skills/one/SKILL.md'), entry('skills/two/SKILL.md', other)] }
  }, { [COMMIT_A]: skillText('paper-reading'), [other]: skillText('second-skill') });
  await refreshCatalog(client, directory);
  const cache = await loadCatalog(directory);
  assert.equal(resolveProject(cache, 'techdou/paper-reading').skills[0].path, 'skills/paper-reading');
  assert.equal(resolveProject(cache, 'second-skill').skills[1].path, 'skills/two');
  assert.throws(() => resolveProject(cache, 'paper-reading'), { code: 'ambiguous_project' });
});

test('unchanged scans reuse cache; pushes rescan renames, deletions and topic removal', async (t) => {
  const directory = await temp(t);
  const item = repository('techdou/new');
  const client = scanningClient([item], { 'techdou/new': { sha: COMMIT_A, tree: [entry('SKILL.md')] } }, { [COMMIT_A]: skillText('old-name') });
  await refreshCatalog(client, directory);
  assert.equal((await refreshCatalog(client, directory)).reused, 39);
  assert.equal(client.calls.length, 1);
  item.pushed_at = '2026-10-05T01:00:00Z'; client.blob = async () => skillText('new-name');
  await refreshCatalog(client, directory);
  const renamed = await loadCatalog(directory);
  assert.equal(resolveProject(renamed, 'new-name').id, item.full_name);
  assert.throws(() => resolveProject(renamed, 'old-name'), { code: 'unknown_project' });
  item.pushed_at = '2026-10-05T02:00:00Z'; client.tree = async () => ({ sha: COMMIT_A, tree: [] });
  await refreshCatalog(client, directory);
  assert.equal(filterProjects(await loadCatalog(directory)).length, 38);
  item.topics = [];
  await refreshCatalog(client, directory);
  assert.equal((await loadCatalog(directory)).projects.length, 38);
});

test('rate limits preserve old skills, checkpoint successes and resume pending scans', async (t) => {
  const directory = await temp(t);
  const items = [repository('techdou/new-a'), repository('techdou/new-b'), repository('techdou/new-c')];
  const trees = Object.fromEntries(items.map((item) => [item.full_name, { sha: COMMIT_A, tree: [entry('SKILL.md')] }]));
  trees['techdou/new-b'] = new CliError('github_rate_limit', 'rate limited', { resetAt: '123' });
  const client = scanningClient(items, trees, { [COMMIT_A]: skillText('discovered') });
  const partial = await refreshCatalog(client, directory);
  assert.equal(partial.partial, true);
  assert.equal(partial.scanned, 1);
  assert.equal(partial.pending, 2);
  trees['techdou/new-b'] = { sha: COMMIT_A, tree: [entry('SKILL.md')] };
  const resumed = await refreshCatalog(client, directory);
  assert.equal(resumed.reused, 39);
  assert.equal(resumed.scanned, 2);
  assert.equal(resumed.partial, false);
  items[0].pushed_at = '2026-10-05T03:00:00Z';
  trees['techdou/new-a'] = new CliError('network', 'offline');
  const failed = await refreshCatalog(client, directory);
  assert.equal(failed.failed, 1);
  assert.equal(resolveProject(await loadCatalog(directory), 'new-a').skills[0].name, 'discovered');
});

test('missing curated repos preserve entries and report partial; listing failures leave cache intact', async (t) => {
  const directory = await temp(t);
  const client = scanningClient([repository('techdou/new')]);
  const original = client.repositories;
  client.repositories = async (owner) => (await original(owner)).filter((p) => p.full_name !== 'techdou/dou-tone');
  const result = await refreshCatalog(client, directory);
  assert.equal(result.failed, 1);
  assert.equal(result.partial, true);
  assert.equal(resolveProject(await loadCatalog(directory), 'dou-tone').audit, 'repository_unavailable');
  const file = path.join(directory, 'catalog.json');
  const before = await readFile(file, 'utf8');
  await assert.rejects(refreshCatalog({ async repositories() { throw new CliError('network', 'offline'); } }, directory));
  assert.equal(await readFile(file, 'utf8'), before);
  await writeFile(file, '{broken');
  await refreshCatalog(scanningClient([]), directory);
  assert.equal((await loadCatalog(directory)).projects.length, 38);
  await writeFile(file, JSON.stringify({ schema: 1, projects: [{ id: 'techdou/x', skills: [{ name: 'x' }] }] }));
  await assert.rejects(loadCatalog(directory), { code: 'invalid_catalog' });
});
