import { gzipSync } from 'node:zlib';
import { ORGANIZATION_OWNER } from '../src/repositories.js';

export const COMMIT_A = 'a'.repeat(40);
export const COMMIT_B = 'b'.repeat(40);
export const ORGANIZATION = { login: ORGANIZATION_OWNER, id: 42 };
export const skillText = (name = 'demo-skill', version = '1.0.0') => Buffer.from(`---\nname: ${name}\ndescription: "A test skill"\nmetadata:\n  version: "${version}"\n---\n\n# Demo\n`);

export function tar(entries) {
  const blocks = [];
  for (const entry of entries) {
    const content = Buffer.from(entry.content || '');
    const header = Buffer.alloc(512);
    header.write(entry.name, 0, 100);
    const octal = (value, start, length) => header.write(value.toString(8).padStart(length - 1, '0') + '\0', start, length);
    octal(0o644, 100, 8); octal(0, 108, 8); octal(0, 116, 8); octal(content.length, 124, 12); octal(0, 136, 12);
    header.fill(32, 148, 156);
    header.write(entry.type || '0', 156, 1);
    header.write('ustar\0', 257, 6);
    const sum = header.reduce((n, byte) => n + byte, 0);
    header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8);
    blocks.push(header, content, Buffer.alloc((512 - content.length % 512) % 512));
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}

export function archive(name = 'demo-skill', version = '1.0.0', subdirectory = '') {
  const root = 'repo-commit/';
  const prefix = root + (subdirectory ? subdirectory + '/' : '');
  return tar([{ name: root, type: '5' }, { name: prefix + 'SKILL.md', content: skillText(name, version) }, { name: prefix + 'references/guide.md', content: 'reference' }]);
}

export function prepared(name = 'demo-skill', commit = COMMIT_A, version = '1.0.0') {
  return { source: { repo: 'techdou/demo', ref: 'main', commit }, skill: { name, version, subdirectory: '' }, files: new Map([['SKILL.md', skillText(name, version)], ['references/guide.md', Buffer.from('reference')]]) };
}

export class FakeClient {
  constructor() { this.commit = COMMIT_A; this.version = '1.0.0'; this.downloads = 0; }
  async resolve(repo, ref = 'main') { return { repo, repositoryId: 17, ref, commit: this.commit }; }
  async archive() { this.downloads++; return archive('demo-skill', this.version); }
}
