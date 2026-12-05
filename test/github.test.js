import test from 'node:test';
import assert from 'node:assert/strict';
import { GitHubClient, parseSource } from '../src/github.js';
import { COMMIT_A, ORGANIZATION } from './fixture.js';
import { createHash } from 'node:crypto';
import { ORGANIZATION_OWNER } from '../src/repositories.js';

test('GitHub sources accept repos and nested URLs and reject unsafe input', () => {
  assert.deepEqual(parseSource('techdou/demo'), { repo: 'techdou/demo' });
  assert.deepEqual(parseSource('techdou/.github'), { repo: 'techdou/.github' });
  assert.deepEqual(parseSource('techdou/_example'), { repo: 'techdou/_example' });
  assert.equal(parseSource('techdou/..'), null);
  assert.deepEqual(parseSource('https://github.com/techdou/demo.git'), { repo: 'techdou/demo' });
  assert.deepEqual(parseSource('https://github.com/techdou/demo/tree/main/skills/demo'), { repo: 'techdou/demo', ref: 'main', path: 'skills/demo' });
  assert.equal(parseSource('demo'), null);
  for (const source of ['http://github.com/techdou/demo', 'https://user:pass@github.com/techdou/demo', 'https://github.com/techdou/demo?x=1', 'https://example.com/techdou/demo', 'https://github.com/techdou/demo/blob/main/a', 'https://github.com/techdou/demo/tree/%XX']) assert.throws(() => parseSource(source), { code: 'invalid_source' });
});

test('requests resolve fixed commits and send credentials only to the API', async () => {
  const calls = [];
  const client = new GitHubClient({ token: 'test-token', fetchImpl: async (url, options) => {
    calls.push({ url, options });
    if (url.includes('codeload')) return new Response(Buffer.from('archive'));
    return Response.json(url.includes('/commits/') ? { sha: COMMIT_A } : { full_name: 'techdou/demo', id: 17, private: false, default_branch: 'main', archived: false });
  } });
  const source = await client.resolve('techdou/demo', 'feature/next');
  assert.equal(source.commit, COMMIT_A);
  assert.ok(calls[1].url.endsWith('/commits/feature%2Fnext'));
  assert.equal((await client.archive(source.repo, source.commit)).toString(), 'archive');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer test-token');
  assert.equal(calls[2].options.headers.Authorization, undefined);
  assert.deepEqual(calls.map((call) => call.options.redirect), ['manual', 'error', 'error']);
});

test('curated sources resolve by verified ID before requesting the canonical commit', async () => {
  const id = 1314272904;
  const moved = `${ORGANIZATION_OWNER}/renamed-paper`;
  const urls = [];
  const client = new GitHubClient({ token: '', organizationId: ORGANIZATION.id, fetchImpl: async (url) => {
    urls.push(url);
    return Response.json(url.includes('/commits/') ? { sha: COMMIT_A } : { full_name: moved, id, owner: ORGANIZATION, private: false, default_branch: 'main' });
  } });
  const source = await client.resolve('TechDou/paper-reading');
  assert.equal(source.repo, moved);
  assert.equal(source.repositoryId, id);
  assert.deepEqual(urls, [`https://api.github.com/repositories/${id}`, `https://api.github.com/repos/${moved}/commits/main`]);
});

test('only permanent API metadata redirects with matching IDs can relocate sources', async () => {
  const origin = 'https://api.github.com';
  const allowedMetadata = { full_name: `${ORGANIZATION_OWNER}/demo`, id: 17, owner: ORGANIZATION, private: false, default_branch: 'main' };
  const redirect = (location, status = 301) => new Response(null, { status, headers: { location } });
  for (const [location, status, code] of [
    ['https://example.com/repositories/17', 301, 'source_mismatch'],
    ['http://api.github.com/repositories/17', 301, 'source_mismatch'],
    [`${origin}/repositories/17/commits/main`, 301, 'source_mismatch'],
    [`${origin}/repositories/17?x=1`, 301, 'source_mismatch'],
    [`${origin}/repositories/17`, 302, 'github_http']
  ]) {
    const urls = [];
    const client = new GitHubClient({ token: 'test-token', fetchImpl: async (url) => { urls.push(url); return redirect(location, status); } });
    await assert.rejects(client.resolve('techdou/demo'), { code });
    assert.deepEqual(urls, [`${origin}/repos/techdou/demo`]);
  }
  for (const [metadata, code] of [
    [{ ...allowedMetadata, id: 18 }, 'source_mismatch'],
    [{ ...allowedMetadata, full_name: 'other/demo' }, 'outside_scope'],
    [{ ...allowedMetadata, visibility: 'internal' }, 'private_source'],
    [{ ...allowedMetadata, owner: { ...ORGANIZATION, id: 99 } }, 'organization_mismatch'],
    [{ ...allowedMetadata, owner: { ...ORGANIZATION, login: 'different-organization' } }, 'organization_mismatch'],
    [{ ...allowedMetadata, owner: undefined }, 'organization_mismatch']
  ]) {
    const urls = [];
    const client = new GitHubClient({ token: 'test-token', organizationId: ORGANIZATION.id, fetchImpl: async (url, options) => {
      urls.push(url);
      assert.equal(options.headers.Authorization, 'Bearer test-token');
      assert.equal(options.redirect, urls.length === 1 ? 'manual' : 'error');
      return urls.length === 1 ? redirect('/repositories/17') : Response.json(metadata);
    } });
    await assert.rejects(client.resolve('techdou/demo'), { code });
    assert.deepEqual(urls, [`${origin}/repos/techdou/demo`, `${origin}/repositories/17`]);
  }
  const noRedirect = new GitHubClient({ token: '', organizationId: ORGANIZATION.id, fetchImpl: async () => Response.json(allowedMetadata) });
  await assert.rejects(noRedirect.resolve('techdou/demo'), { code: 'source_mismatch' });
});

test('HTTP failures, bad API data, interrupted downloads and size limits are explicit', async () => {
  const client = (response) => new GitHubClient({ token: '', fetchImpl: async () => response });
  await assert.rejects(client(new Response('', { status: 429, headers: { 'x-ratelimit-reset': '123' } })).api('/x'), { code: 'github_rate_limit' });
  await assert.rejects(client(new Response('', { status: 403, headers: { 'x-ratelimit-remaining': '0' } })).api('/x'), { code: 'github_rate_limit' });
  await assert.rejects(client(new Response('', { status: 403, headers: { 'retry-after': '15' } })).api('/x'), { code: 'github_rate_limit' });
  await assert.rejects(client(Response.json({ message: 'You have exceeded a secondary rate limit.' }, { status: 403 })).api('/x'), { code: 'github_rate_limit' });
  await assert.rejects(client(Response.json({ message: 'Resource not accessible by integration' }, { status: 403, headers: { 'x-ratelimit-remaining': '15', 'x-ratelimit-reset': '123' } })).api('/x'), { code: 'github_http', details: { httpStatus: 403 } });
  await assert.rejects(client(new Response('', { status: 404 })).api('/x'), { code: 'not_found' });
  await assert.rejects(client(new Response('not json')).api('/x'), { code: 'invalid_response' });
  await assert.rejects(client(Response.json({ full_name: '../escape' })).resolve('techdou/demo'), { code: 'invalid_response' });
  await assert.rejects(client(Response.json({ full_name: 'techdou/private', private: true })).resolve('techdou/private'), { code: 'private_source' });
  await assert.rejects(client(new Response('x', { headers: { 'content-length': '20' } })).request('https://codeload.github.com/x', { limit: 10 }), { code: 'download_limit' });
  await assert.rejects(client(new Response('12345678901')).request('https://codeload.github.com/x', { limit: 10 }), { code: 'download_limit' });
  const interrupted = new ReadableStream({ start(controller) { controller.error(new Error('secret response')); } });
  await assert.rejects(client(new Response(interrupted)).request('https://codeload.github.com/x'), { code: 'network' });
  assert.throws(() => new GitHubClient({ token: 'bad\r\ntoken' }), { code: 'invalid_token' });
});

test('repository synchronization paginates without silently truncating', async () => {
  const paths = [];
  const repositories = Array.from({ length: 101 }, (_, i) => ({ id: i + 1, full_name: `${ORGANIZATION_OWNER}/repo-${i}`, owner: ORGANIZATION }));
  const client = new GitHubClient({ token: '', organizationId: ORGANIZATION.id, fetchImpl: async (url, options) => {
    const { pathname, search } = new URL(url);
    paths.push(pathname + search);
    assert.equal(options.redirect, 'error');
    if (pathname === `/orgs/${ORGANIZATION_OWNER}`) return Response.json(ORGANIZATION);
    return Response.json(url.endsWith('page=1') ? repositories.slice(0, 100) : repositories.slice(100));
  } });
  assert.equal((await client.repositories('techdou')).length, 101);
  assert.equal((await client.repositories(ORGANIZATION_OWNER)).length, 101);
  assert.deepEqual(paths, [
    '/users/techdou/repos?type=owner&per_page=100&page=1',
    '/users/techdou/repos?type=owner&per_page=100&page=2',
    `/orgs/${ORGANIZATION_OWNER}`,
    `/orgs/${ORGANIZATION_OWNER}/repos?type=public&per_page=100&page=1`,
    `/orgs/${ORGANIZATION_OWNER}/repos?type=public&per_page=100&page=2`
  ]);
  const missing = new GitHubClient({ token: '', organizationId: ORGANIZATION.id, fetchImpl: async () => new Response(null, { status: 404 }) });
  await assert.rejects(missing.repositories(ORGANIZATION_OWNER), { code: 'not_found' });
  await assert.rejects(missing.repositories('techdou'), { code: 'not_found' });
  const interrupted = new GitHubClient({ token: '', organizationId: ORGANIZATION.id, fetchImpl: async (url) => {
    if (url.endsWith(`/orgs/${ORGANIZATION_OWNER}`)) return Response.json(ORGANIZATION);
    if (url.endsWith('page=1')) return Response.json(repositories.slice(0, 100));
    return new Response(null, { status: 404 });
  } });
  await assert.rejects(interrupted.repositories(ORGANIZATION_OWNER), { code: 'not_found' });
});

test('the unbound org cannot be listed or installed and conflicting owner IDs fail listings', async () => {
  const urls = [];
  const fetchImpl = async (url) => { urls.push(url); return Response.json({ ...ORGANIZATION, id: 99 }); };
  const disabled = new GitHubClient({ fetchImpl, token: '', organizationId: null });
  await assert.rejects(disabled.repositories(ORGANIZATION_OWNER), { code: 'outside_scope' });
  await assert.rejects(disabled.resolve(`${ORGANIZATION_OWNER}/skill`), { code: 'outside_scope' });
  await assert.rejects(disabled.archive(`${ORGANIZATION_OWNER}/skill`, COMMIT_A), { code: 'outside_scope' });
  assert.deepEqual(urls, []);
  const enabled = new GitHubClient({ fetchImpl, token: '', organizationId: ORGANIZATION.id });
  await assert.rejects(enabled.repositories(ORGANIZATION_OWNER), { code: 'organization_mismatch' });
  assert.deepEqual(urls, [`https://api.github.com/orgs/${ORGANIZATION_OWNER}`]);

  const mismatchedRepo = new GitHubClient({ token: '', organizationId: ORGANIZATION.id, fetchImpl: async (url) => {
    if (url.endsWith(`/orgs/${ORGANIZATION_OWNER}`)) return Response.json(ORGANIZATION);
    return Response.json([{ id: 17, full_name: `${ORGANIZATION_OWNER}/replaced`, owner: { ...ORGANIZATION, id: 99 } }]);
  } });
  await assert.rejects(mismatchedRepo.repositories(ORGANIZATION_OWNER), { code: 'organization_mismatch' });
});

test('tree scans encode refs, reject truncation and blob reads verify immutable content', async () => {
  const content = Buffer.from('a real skill file');
  const sha = createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex');
  let truncated = false, tampered = false;
  const urls = [];
  const client = new GitHubClient({ token: '', fetchImpl: async (url) => {
    urls.push(url);
    return Response.json(url.includes('/trees/') ? { sha: COMMIT_A, tree: [], truncated } : { sha, size: content.length, encoding: 'base64', content: tampered ? Buffer.from('different payload').toString('base64') : content.toString('base64') });
  } });
  await client.tree('techdou/new', 'feature/skills');
  assert.ok(urls[0].includes('feature%2Fskills?recursive=1'));
  assert.deepEqual(await client.blob('techdou/new', sha), content);
  tampered = true;
  await assert.rejects(client.blob('techdou/new', sha), { code: 'invalid_response' });
  truncated = true;
  await assert.rejects(client.tree('techdou/new', 'main'), { code: 'incomplete_tree' });
});
