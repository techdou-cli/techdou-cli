import test from 'node:test';
import assert from 'node:assert/strict';
import { gunzipSync, gzipSync } from 'node:zlib';
import { readArchive, safeRelative } from '../src/archive.js';
import { tar, archive } from './fixture.js';

test('reads valid GitHub-style archives', () => {
  const files = readArchive(archive());
  assert.equal(files.size, 2);
  assert.equal(files.get('references/guide.md').toString(), 'reference');
});

test('rejects traversal, drive paths, Windows devices and links', () => {
  for (const value of ['../escape', '/absolute', 'C:/absolute', 'root/../escape', 'root/a\\b', 'root/CON.txt', 'root/aux', 'root/a.', 'root/a ', 'root/a:b', 'root/a//b']) assert.throws(() => safeRelative(value));
  for (const type of ['1', '2', '3', '4', '6']) assert.throws(() => readArchive(tar([{ name: 'root/file', type }])));
});

test('rejects case collisions, file/directory conflicts and multiple roots', () => {
  for (const names of [['root/A', 'root/a'], ['root/a', 'root/a/child'], ['root/a/child', 'root/a'], ['first/a', 'second/b']]) assert.throws(() => readArchive(tar(names.map((name) => ({ name, content: 'x' })))));
});

test('validates checksums, archive termination and size limits', () => {
  const data = gunzipSync(archive());
  const changed = Buffer.from(data); changed[0] ^= 1;
  assert.throws(() => readArchive(gzipSync(changed)));
  assert.throws(() => readArchive(gzipSync(data.subarray(0, data.length - 1024))));
  assert.throws(() => readArchive(archive(), { maxBytes: 100 }));
  assert.throws(() => readArchive(archive(), { maxFiles: 1 }));
});

test('supports PAX long paths and rejects malicious PAX', () => {
  const record = (key, value) => {
    const body = `${key}=${value}\n`;
    let length = Buffer.byteLength(body) + 2;
    while (Buffer.byteLength(`${length} ${body}`) !== length) length = Buffer.byteLength(`${length} ${body}`);
    return `${length} ${body}`;
  };
  const path = 'root/' + 'a'.repeat(120) + '/guide.md';
  assert.equal(readArchive(tar([{ name: 'pax', type: 'x', content: record('path', path) }, { name: 'root/file', content: 'long' }])).size, 1);
  assert.throws(() => readArchive(tar([{ name: 'pax', type: 'x', content: record('path', 'root/../escape') }, { name: 'root/file', content: 'x' }])));
});
