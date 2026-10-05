import test from 'node:test';
import assert from 'node:assert/strict';
import { GitHubClient, parseSource } from '../src/github.js';
import { COMMIT_A } from './fixture.js';
import { createHash } from 'node:crypto';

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
    return Response.json(url.includes('/commits/') ? { sha: COMMIT_A } : { full_name: 'techdou/demo', default_branch: 'main', archived: false });
  } });
  const source = await client.resolve('techdou/demo', 'feature/next');
  assert.equal(source.commit, COMMIT_A);
  assert.ok(calls[1].url.endsWith('/commits/feature%2Fnext'));
  assert.equal((await client.archive(source.repo, source.commit)).toString(), 'archive');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer test-token');
  assert.equal(calls[2].options.headers.Authorization, undefined);
  assert.ok(calls.every((call) => call.options.redirect === 'error'));
});

test('HTTP failures, bad API data, interrupted downloads and size limits are explicit', async () => {
  const client = (response) => new GitHubClient({ token: '', fetchImpl: async () => response });
  await assert.rejects(client(new Response('', { status: 429, headers: { 'x-ratelimit-reset': '123' } })).api('/x'), { code: 'github_rate_limit' });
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
  const client = new GitHubClient({ token: '', fetchImpl: async (url) => Response.json(url.endsWith('page=1') ? Array.from({ length: 100 }, (_, i) => ({ id: i })) : [{ id: 100 }]) });
  assert.equal((await client.repositories('techdou')).length, 101);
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
