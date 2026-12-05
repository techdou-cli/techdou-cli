import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { bundledCatalog, loadCatalog as load, filterProjects, resolveProject, refreshCatalog as refresh } from '../src/catalog.js';
import { skillText, COMMIT_A, ORGANIZATION } from './fixture.js';
import { CliError } from '../src/errors.js';
import { GitHubClient } from '../src/github.js';
import { ORGANIZATION_OWNER, legacyRepositoryId } from '../src/repositories.js';

const PUSHED = '2026-10-05T00:00:00Z';
const LEGACY_NAMES = 'agnes-ai-generation-skill ai-promo-video boson-ai-skill codex-delegate coze-ai-models dou-ai-course-video dou-tone douip-illustrations download-paper-collection edu-image-prompt gemini-delegate html-asset-toolkit image2-api interactive-doc-builder koubo-clean md-image-uploader media-transcribe mimo-audio-skill mono-diagram objstore omml-formula-skill paper-reading pet-reskin poly-tts ppt-studio qqmusic-decrypt relay-studio-media remotion-video remove-checkerboard research-paper-hub research-visual-analytics surge-publish typora-html-enhancer visualization-innovation whiteboard-video wsl-operations cf-ops feishu-bitable'.split(' ');
const TOPIC_IDS = { 'chinese-professional-docx': 1444142049, 'classroom-annotator': 1336353065, 'developing-coze-apps': 1336368585, 'zcode-delegate': 1434706663 };
const shipped = await bundledCatalog();
const bundle = { ...shipped, projects: shipped.projects.flatMap((p) => {
  const name = p.id.split('/')[1];
  if (!LEGACY_NAMES.includes(name)) return [];
  return [{ ...p, id: `techdou/${name}`, url: `https://github.com/techdou/${name}`, repositoryId: undefined }];
}) };
const loadCatalog = (directory, seed = bundle) => load(directory, seed, ORGANIZATION.id);
const refreshCatalog = (client, directory, seed = bundle) => refresh(client, directory, seed);
function repository(full_name, extra = {}) { return { full_name, id: legacyRepositoryId(full_name), owner: full_name.startsWith(`${ORGANIZATION_OWNER}/`) ? ORGANIZATION : undefined, private: false, fork: false, topics: ['agent-skill'], default_branch: 'main', pushed_at: PUSHED, html_url: `https://github.com/${full_name}`, ...extra }; }
function scanningClient(repositories, trees = {}, blobs = {}, baseline = bundle.projects) {
  const calls = [];
  return {
    calls,
    organizationId: ORGANIZATION.id,
    async repositories(owner) {
      const overrides = new Set(repositories.map((item) => item.full_name));
      return [...baseline.filter((p) => !overrides.has(p.id)).map((p) => repository(p.id)), ...repositories].filter((item) => item.full_name.startsWith(owner + '/'));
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

test('the 42 migration IDs cover the original curated and topic-discovered roots', () => {
  const repositoryIds = [...LEGACY_NAMES, ...Object.keys(TOPIC_IDS)].map((name) => legacyRepositoryId(`techdou/${name}`));
  assert.ok(repositoryIds.every((id) => Number.isSafeInteger(id) && id > 0));
  assert.equal(new Set(repositoryIds).size, 42);
  for (const [name, id] of Object.entries(TOPIC_IDS)) assert.equal(legacyRepositoryId(`techdou/${name}`), id);
  assert.equal(legacyRepositoryId('techdou/unknown'), undefined);
});

test('the offline inventory normalizes Agnes name and supports the original curated roots', () => {
  assert.deepEqual(bundle.projects.map((p) => p.id).sort(), LEGACY_NAMES.map((name) => 'techdou/' + name).sort());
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

test('automatic admission requires an allowed owner, public non-fork, agent-skill topic and a valid entry', async (t) => {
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

test('curated transfers keep one canonical record and an ID match is required for curated admission', async (t) => {
  const directory = await temp(t);
  const original = repository('techdou/paper-reading');
  const moved = repository(`${ORGANIZATION_OWNER}/reading-renamed`, { id: 1314272904, topics: [] });
  const copy = repository(`${ORGANIZATION_OWNER}/paper-reading`, { id: 18, topics: [] });
  const fork = repository(`${ORGANIZATION_OWNER}/new-fork`, { fork: true });
  const internal = repository(`${ORGANIZATION_OWNER}/internal`, { visibility: 'internal' });
  const foreign = repository('other/foreign');
  const newSkill = repository(`${ORGANIZATION_OWNER}/new-skill`);
  const items = [original, moved, copy, fork, internal, foreign, newSkill];
  const trees = Object.fromEntries(items.map((item) => [item.full_name, { sha: COMMIT_A, tree: [entry('SKILL.md')] }]));
  const client = scanningClient(items, trees, { [COMMIT_A]: skillText('found-skill') });
  const listed = client.repositories;
  client.repositories = async (owner) => owner === ORGANIZATION_OWNER ? [...await listed(owner), foreign] : listed(owner);
  const first = await refreshCatalog(client, directory);
  assert.equal(first.projects, 39);
  assert.equal(first.partial, false);
  assert.deepEqual(client.calls.map((c) => c.repo).sort(), [newSkill.full_name, moved.full_name]);

  original.id = 99; // The former slug now names a different repository, even though it has the topic.
  await refreshCatalog(client, directory);
  const cache = await loadCatalog(directory);
  assert.equal(cache.projects.length, 39);
  const matches = cache.projects.filter((p) => p.repositoryId === moved.id || p.id === original.full_name);
  assert.deepEqual(matches.map((p) => p.id), [moved.full_name]);
  assert.equal(matches[0].registration, 'curated');
  assert.equal(matches[0].url, moved.html_url);
  assert.equal(matches[0].description, bundle.projects.find((p) => p.id === original.full_name).description);
  const oldSource = resolveProject(cache, 'https://github.com/techdou/paper-reading');
  assert.equal(oldSource.id, moved.full_name);
  assert.equal(oldSource.repo, original.full_name);
});

test('an organization bundle follows the verified legacy ID through a partial transfer', async (t) => {
  const directory = await temp(t);
  const original = repository('techdou/zcode-delegate', { topics: [] });
  const canonical = repository(`${ORGANIZATION_OWNER}/zcode-delegate`, { id: TOPIC_IDS['zcode-delegate'], topics: [], fork: true });
  const seed = { ...bundle.projects[0], id: canonical.full_name, repositoryId: canonical.id, url: canonical.html_url, description: 'ZCode delegate' };
  const orgBundle = { ...bundle, projects: [seed] };
  const cachePath = path.join(directory, 'catalog.json');
  const legacyEntry = { ...seed, id: original.full_name, url: original.html_url, repositoryId: undefined, registration: 'topic', fork: false, tags: ['agent-skill'], skills: [{ name: 'known-skill', path: 'skills/known', warnings: [] }] };
  const legacyCache = { ...orgBundle, scope: 'techdou-open-source-skills-v1', projects: [legacyEntry] };
  await writeFile(cachePath, JSON.stringify(legacyCache));
  const legacyProjects = (await loadCatalog(directory, orgBundle)).projects;
  assert.deepEqual(legacyProjects.map((p) => p.id), [original.full_name]);
  assert.equal(legacyProjects[0].skills[0].path, 'skills/known');
  assert.equal(legacyProjects[0].repositoryId, canonical.id);
  await writeFile(cachePath, JSON.stringify({ ...legacyCache, projects: [{ ...legacyEntry, repositoryId: 99 }] }));
  assert.deepEqual((await loadCatalog(directory, orgBundle)).projects.map((p) => p.id), [canonical.full_name]);

  const items = [original, canonical];
  const trees = Object.fromEntries(items.map((item) => [item.full_name, { sha: COMMIT_A, tree: [entry('SKILL.md')] }]));
  const client = scanningClient(items, trees, { [COMMIT_A]: skillText('zcode-delegate') }, []);
  assert.equal((await refreshCatalog(client, directory, orgBundle)).partial, false);
  const before = await loadCatalog(directory, orgBundle);
  assert.deepEqual(before.projects.map((p) => p.id), [original.full_name]);
  assert.equal(resolveProject(before, canonical.html_url, ORGANIZATION.id).repositoryId, canonical.id);

  canonical.fork = false;
  assert.equal((await refreshCatalog(client, directory, orgBundle)).partial, false);
  const overlap = await loadCatalog(directory, orgBundle);
  assert.deepEqual(overlap.projects.map((p) => p.id), [canonical.full_name]);
  assert.equal(overlap.projects[0].repositoryId, canonical.id);
  assert.deepEqual(client.calls.map((call) => call.repo), [original.full_name, canonical.full_name]);
});

test('an unbound organization is skipped and a confirmed listing error preserves the cache', async (t) => {
  const directory = await temp(t);
  const cachePath = path.join(directory, 'catalog.json');
  const client = scanningClient([]);
  client.organizationId = null;
  const repositories = client.repositories;
  client.repositories = async (owner) => { assert.equal(owner, 'techdou'); return repositories(owner); };
  await refreshCatalog(client, directory);
  const before = await readFile(cachePath, 'utf8');

  for (const [status, code] of [[404, 'not_found'], [403, 'github_http'], [502, 'github_http']]) {
    const confirmed = new GitHubClient({ token: '', organizationId: ORGANIZATION.id, fetchImpl: async (url) => {
      if (url.includes('/users/techdou/repos?')) return Response.json(await repositories('techdou'));
      if (url.endsWith(`/orgs/${ORGANIZATION_OWNER}`)) return Response.json(ORGANIZATION);
      assert.ok(url.includes(`/orgs/${ORGANIZATION_OWNER}/repos?`));
      return Response.json({ message: 'Listing unavailable' }, { status });
    } });
    await assert.rejects(refreshCatalog(confirmed, directory), { code });
    assert.equal(await readFile(cachePath, 'utf8'), before);
  }
});

test('a transferred topic repository keeps cached skills only when its verified ID matches', async (t) => {
  const directory = await temp(t);
  const original = repository('techdou/topic-skill', { id: 82 });
  const moved = repository(`${ORGANIZATION_OWNER}/topic-renamed`, { id: original.id });
  const items = [original];
  const trees = {
    [original.full_name]: { sha: COMMIT_A, tree: [entry('SKILL.md')] },
    [moved.full_name]: new CliError('github_rate_limit', 'rate limited')
  };
  const client = scanningClient(items, trees, { [COMMIT_A]: skillText('topic-skill') });
  await refreshCatalog(client, directory);
  items[0] = moved;
  const transfer = await refreshCatalog(client, directory);
  assert.equal(transfer.pending, 1);
  const cache = await loadCatalog(directory);
  assert.equal(resolveProject(cache, 'topic-skill').id, moved.full_name);
  assert.equal(cache.projects.filter((p) => p.repositoryId === moved.id).length, 1);
  assert.ok(!(await load(directory, bundle, null)).projects.some((p) => p.id === moved.full_name));

  moved.id = 83;
  await refreshCatalog(client, directory);
  const afterReplacement = await loadCatalog(directory);
  assert.equal(resolveProject(afterReplacement, moved.full_name, ORGANIZATION.id).skills.length, 0);
});

test('curated repositories are eligible without a topic; nested packs are supported', async (t) => {
  const directory = await temp(t);
  const other = 'b'.repeat(40);
  const client = scanningClient([repository('techdou/paper-reading', { topics: [], pushed_at: '2026-10-05T01:00:00Z' }), repository('techdou/new-pack')], {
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
