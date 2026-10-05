import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSkill, selectSkills, skillFiles, excludedFile } from '../src/skill.js';
import { skillText } from './fixture.js';

test('parses BOM, CRLF, metadata versions and multiline description', () => {
  const text = '\uFEFF---\r\nname: demo\r\ndescription: |\r\n  Hello\r\nmetadata:\r\n  version: "2.1.0"\r\n---\r\n';
  assert.deepEqual(parseSkill(Buffer.from(text)), { name: 'demo', version: '2.1.0' });
  for (const text of ['# no frontmatter', '---\nname: ../outside\ndescription: Hi\n---\n', '---\nname: demo\n---\n', '---\nname: demo\nname: other\ndescription: Hi\n---\n', '---\nname: demo\ndescription: |\n---\n']) assert.throws(() => parseSkill(Buffer.from(text)));
});

test('selects subdirectory skills and requires explicit multi-skill selection', () => {
  const files = new Map([['skills/a/SKILL.md', skillText('first')], ['skills/b/SKILL.md', skillText('second')], ['LICENSE', Buffer.from('license')], ['skills/a/references/a.md', Buffer.from('ref')]]);
  assert.throws(() => selectSkills(files), { code: 'skill_selection_required' });
  assert.equal(selectSkills(files, { all: true }).length, 2);
  const first = selectSkills(files, { name: 'first' })[0];
  assert.equal(first.subdirectory, 'skills/a');
  assert.deepEqual([...skillFiles(files, first).keys()].sort(), ['LICENSE', 'SKILL.md', 'references/a.md']);
});

test('preserves runtime skeleton while excluding credentials and internal artifacts', () => {
  for (const name of ['references/guide.md', 'scripts/run.py', 'templates/demo.html', 'examples/demo.json', 'tests/test.py', '.env.example', 'config.env.example']) assert.equal(excludedFile(name), false, name);
  for (const name of ['.env', '.env.local', 'config.env', 'private.key', '.npmrc', 'node_modules/x.js', 'docs/PRD.md', 'work/state.json', 'task_plan.md', 'build/x.js', '.vscode/settings.json']) assert.equal(excludedFile(name), true, name);
});

test('keeps referenced runtime docs, example build fixtures and project state templates', () => {
  const text = Buffer.from('---\nname: demo\ndescription: Demo\n---\nRead `docs/api_rules.md` before calling the API.');
  const files = new Map([['SKILL.md', text], ['docs/api_rules.md', Buffer.from('Required API rules')], ['docs/PRD.md', Buffer.from('Internal')], ['examples/app/dist/index.html', Buffer.from('Fixture')], ['assets/project-docs/progress.md', Buffer.from('Template')], ['progress.md', Buffer.from('Internal state')], ['dist/main.js', Buffer.from('Build')], ['examples/app/node_modules/package/index.js', Buffer.from('Cache')]]);
  const selected = skillFiles(files, { name: 'demo', subdirectory: '' });
  assert.ok(selected.has('docs/api_rules.md'));
  assert.ok(!selected.has('docs/PRD.md'));
  assert.ok(selected.has('examples/app/dist/index.html'));
  assert.ok(selected.has('assets/project-docs/progress.md'));
  assert.ok(!selected.has('progress.md'));
  assert.ok(!selected.has('dist/main.js'));
  assert.ok(!selected.has('examples/app/node_modules/package/index.js'));
});
