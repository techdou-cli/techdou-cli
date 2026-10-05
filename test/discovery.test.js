import test from 'node:test';
import assert from 'node:assert/strict';
import { scanRepository } from '../src/discovery.js';
import { CliError } from '../src/errors.js';
import { skillText, COMMIT_A } from './fixture.js';

const item = { full_name: 'techdou/new', default_branch: 'main' };
const entry = (path, extra = {}) => ({ path, type: 'blob', mode: '100644', sha: COMMIT_A, size: 100, ...extra });
function client(entries, body = skillText('new-skill')) {
  let downloads = 0;
  return { get downloads() { return downloads; }, async tree() { return { tree: entries, sha: COMMIT_A }; }, async blob() { downloads++; if (body instanceof Error) throw body; return body; } };
}

test('invalid frontmatter and unsafe entries stay out of skill lists; runtime hints are retained', async () => {
  const valid = client([entry('SKILL.md'), entry('scripts/start.ps1'), entry('requirements.txt'), entry('docs/api.md')], Buffer.from('---\nname: new-skill\ndescription: API KEY / CUDA\n---\nRead docs/api.md'));
  const result = await scanRepository(valid, item);
  assert.equal(result.skills[0].name, 'new-skill');
  assert.ok(result.skills[0].warnings.includes('runtime_dependencies'));
  assert.ok(result.skills[0].warnings.includes('runtime_docs_preserved'));
  assert.ok(result.skills[0].warnings.includes('backend_platform_requirements'));
  const invalid = await scanRepository(client([entry('SKILL.md')], Buffer.from('# no YAML')), item);
  assert.equal(invalid.audit, 'invalid_skills');
  assert.equal(invalid.skills.length, 0);
  const links = client([entry('SKILL.md', { mode: '120000' }), entry('../outside/SKILL.md'), entry('.github/SKILL.md'), entry('node_modules/foo/SKILL.md')]);
  const excluded = await scanRepository(links, item);
  assert.equal(excluded.skills.length, 0);
  assert.equal(links.downloads, 0);
  assert.equal(excluded.warnings.length, 2);
});

test('case collisions exclude both paths and limits are explicit', async () => {
  const collided = await scanRepository(client([entry('Skills/demo/SKILL.md'), entry('skills/demo/SKILL.md')]), item);
  assert.equal(collided.skills.length, 0);
  assert.equal(collided.warnings.length, 2);
  await assert.rejects(scanRepository(client(Array.from({ length: 101 }, (_, i) => entry(`skills/${i}/SKILL.md`))), item), { code: 'discovery_limit' });
  const size = await scanRepository(client([entry('SKILL.md', { size: 1024 * 1024 + 1 })]), item);
  assert.equal(size.skills.length, 0);
});

test('interrupted blob scans propagate to the caller; confirmed empty repos are not failures', async () => {
  await assert.rejects(scanRepository(client([entry('SKILL.md')], new CliError('network', 'interrupted')), item), { code: 'network' });
  const empty = { async tree() { throw new CliError('github_http', 'empty', { httpStatus: 409 }); } };
  assert.equal((await scanRepository(empty, { ...item, size: 0 })).skills.length, 0);
  await assert.rejects(scanRepository(empty, { ...item, size: 10 }), { code: 'github_http' });
});
