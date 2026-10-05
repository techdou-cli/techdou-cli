import { readFile, mkdtemp, rm, realpath } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';

const npmCli = process.env.npm_execpath;
if (!npmCli) throw new Error('Run this script with npm run check:pack');
const temporary = await mkdtemp(path.join(await realpath(os.tmpdir()), 'techdou-pack-'));
function npm(args, cwd = process.cwd()) {
  const result = spawnSync(process.execPath, [npmCli, ...args], { cwd, env: { ...process.env, TECHDOU_HOME: path.join(temporary, 'catalog-cache') }, encoding: 'utf8', windowsHide: true, timeout: 120_000 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`npm ${args[0]} failed: ${result.stderr}`);
  return result.stdout;
}
try {
  const [packed] = JSON.parse(npm(['pack', '--json', '--ignore-scripts', '--pack-destination', temporary]));
  const files = packed.files.map((f) => f.path);
  assert.ok(files.every((file) => /^(?:bin\/|src\/|catalog\/|README\.md$|LICENSE$|package\.json$)/.test(file)), 'Unexpected file in published package');
  for (const required of ['bin/techdou.js', 'src/cli.js', 'catalog/projects.json', 'README.md', 'LICENSE', 'package.json']) assert.ok(files.includes(required), `Missing ${required}`);
  const version = JSON.parse(await readFile('package.json', 'utf8')).version;
  const versionResult = JSON.parse(npm(['exec', '--yes', '--offline', '--ignore-scripts', '--package', path.join(temporary, packed.filename), '--', 'techdou', '--version', '--json'], temporary));
  assert.equal(versionResult.version, version);
  const inventory = JSON.parse(npm(['exec', '--yes', '--offline', '--ignore-scripts', '--package', path.join(temporary, packed.filename), '--', 'techdou', 'list', 'agnes', '--json'], temporary));
  assert.equal(inventory.projects[0].skills[0].name, 'agnes-ai-generation');
  console.log(`Package smoke passed: ${files.length} files, version ${version}, offline catalog accessible`);
} finally { await rm(temporary, { recursive: true, force: true }); }
