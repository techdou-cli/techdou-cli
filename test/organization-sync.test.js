import test from 'node:test';
import assert from 'node:assert/strict';
import { renderAwesome, synchronizeCatalog } from '../scripts/sync-public-skills.js';
import { ORGANIZATION_OWNER, ORGANIZATION_ID } from '../src/repositories.js';
import { COMMIT_A, COMMIT_B, skillText } from './fixture.js';

const now = new Date('2026-12-05T12:00:00Z');
const empty = { schema: 1, projects: [] };
const begin = '<!-- BEGIN AUTOMATIC SKILLS -->';
const end = '<!-- END AUTOMATIC SKILLS -->';

function repository(name, id, extra = {}) {
  return {
    full_name: `${ORGANIZATION_OWNER}/${name}`, owner: { id: ORGANIZATION_ID }, id,
    private: false, visibility: 'public', fork: false, topics: [],
    default_branch: 'main', pushed_at: now.toISOString(), ...extra,
  };
}

function fixture(repositories, options = {}) {
  return {
    reads: [],
    async repositories(owner) { assert.equal(owner, ORGANIZATION_OWNER); return repositories; },
    async tree(repo, branch, optionsFromCaller) {
      assert.equal(branch, 'main');
      assert.deepEqual(optionsFromCaller, { recursive: false });
      this.reads.push(repo);
      if (options.fail) throw new Error('API temporary error');
      const path = repo.endsWith('/nested') ? 'tools/one/SKILL.md' : 'SKILL.md';
      const sha = repo.endsWith('/invalid') ? COMMIT_B : COMMIT_A;
      const mode = repo.endsWith('/link') ? '120000' : '100644';
      return { sha: COMMIT_A, tree: [{ path, sha, mode, type: 'blob', size: 100 }] };
    },
    async blob(_repo, sha) { return sha === COMMIT_B ? Buffer.from('README without skill metadata') : skillText('standalone'); },
  };
}

test('only a public independent root skill qualifies, with no topic prerequisite', async () => {
  const valid = repository('eligible', 10);
  const nested = repository('nested', 11);
  const invalid = repository('invalid', 12);
  const link = repository('link', 13);
  const fork = repository('fork', 14, { fork: true });
  const privateRepo = repository('hidden', 15, { private: true });
  const internal = repository('internal', 16, { visibility: 'internal' });
  const other = repository('other', 17, { full_name: 'other/repo' });
  const client = fixture([valid, nested, invalid, link, fork, privateRepo, internal, other]);
  const result = await synchronizeCatalog(client, empty, now);
  assert.deepEqual(result.projects.map((item) => item.id), [valid.full_name]);
  assert.deepEqual(client.reads, [valid, nested, invalid, link].map((repo) => repo.full_name));
  assert.equal(result.projects[0].discovery.rootOnly, true);
  assert.equal(result.projects[0].registration, 'organization');
});

test('retains unchanged catalogs and periodically renews the schedule timestamp', async () => {
  const repo = repository('eligible', 10);
  const first = await synchronizeCatalog(fixture([repo]), empty, now);
  const unchanged = fixture([repo]);
  assert.equal(await synchronizeCatalog(unchanged, first, new Date('2026-12-06T00:00:00Z')), first);
  assert.deepEqual(unchanged.reads, []);
  const later = new Date('2027-01-05T00:00:00Z');
  const renewed = await synchronizeCatalog(unchanged, first, later);
  assert.equal(renewed.generatedAt, later.toISOString());
  assert.deepEqual(renewed.projects, first.projects);
  const hidden = await synchronizeCatalog(fixture([{ ...repo, private: true }]), renewed, later);
  assert.deepEqual(hidden.projects, []);
  await assert.rejects(synchronizeCatalog(fixture([{ ...repo, pushed_at: later.toISOString() }], { fail: true }), first, later), /API temporary error/);
});

test('Awesome keeps curated prose, removes ineligible rows and safely adds new ones once', async () => {
  const old = repository('original', 10);
  const added = repository('additional', 11, { description: 'Description | <script> [link] @team' });
  const hidden = repository('hidden', 12);
  const data = await synchronizeCatalog(fixture([old, added, hidden]), empty, now);
  const live = new Map([[old.id, old], [added.id, added]]);
  const row = (repo) => `| **${repo.full_name}** | Curated description | [${repo.full_name}](https://github.com/${repo.full_name}) |`;
  const original = [row(old), row(hidden), '', begin, end, '', '- **共 2 个 skill**', ''].join('\n');
  const first = renderAwesome(original, data, live);
  assert.equal(first.projects, 2);
  assert.ok(first.text.includes(row(old)));
  assert.ok(!first.text.includes(hidden.full_name));
  assert.ok(first.text.includes(added.full_name));
  assert.ok(first.text.includes('&lt;script&gt;'));
  assert.ok(first.text.includes('&#64;team'));
  assert.equal(renderAwesome(first.text, data, live).text, first.text);
});
