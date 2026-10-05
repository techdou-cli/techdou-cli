import { spawnSync } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

async function check(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) await check(file);
    else if (/\.(js|mjs)$/.test(file)) {
      const result = spawnSync(process.execPath, ['--check', file], { stdio: 'inherit' });
      if (result.error) throw result.error;
      if (result.status !== 0) process.exit(result.status || 1);
    }
  }
}
for (const directory of ['bin', 'src', 'test', 'scripts']) await check(directory);
const catalog = JSON.parse(await readFile('catalog/projects.json', 'utf8'));
if (catalog.schema !== 1 || !catalog.projects.length || new Set(catalog.projects.map((p) => p.id.toLowerCase())).size !== catalog.projects.length) throw new Error('Invalid bundled catalog');
console.log(`语法检查通过；内置目录 ${catalog.projects.length} 个技能仓库。`);
