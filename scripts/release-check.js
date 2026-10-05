import { readFile } from 'node:fs/promises';
const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
if (process.env.RELEASE_TAG !== `v${pkg.version}`) throw new Error('Release tag must equal v + package.json version');
const repository = process.env.GITHUB_REPOSITORY;
if (!repository || pkg.repository?.url !== `git+https://github.com/${repository}.git`) throw new Error('Set package.json repository.url to the actual GitHub repository before publishing');
if (pkg.private) throw new Error('Package is private');
console.log(`Validated release ${pkg.name}@${pkg.version}`);
