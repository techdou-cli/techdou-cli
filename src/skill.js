import { CliError } from './errors.js';
import { safeRelative } from './archive.js';

export const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function parseSkill(buffer) {
  const source = buffer.toString('utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const front = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(source);
  if (!front) throw new CliError('invalid_skill', 'SKILL.md 缺少 YAML frontmatter。');
  for (const key of ['name', 'description']) if ((front[1].match(new RegExp(`^${key}:`, 'gm')) || []).length !== 1) throw new CliError('invalid_skill', 'SKILL.md 的 name 和 description 必须各出现一次。');
  const value = (key) => {
    const match = new RegExp(`^${key}:[ \\t]*(.*)$`, 'm').exec(front[1]);
    return match?.[1].trim().replace(/^(['"])(.*)\1$/, '$2');
  };
  const name = value('name');
  const description = value('description');
  const emptyBlock = /^[|>][-+]?$/.test(description || '') && !/^description:[ \t]*[|>][-+]?\n(?:[ \t]*\n)*[ \t]+\S/m.test(front[1]);
  if (!name || name.length > 64 || !SKILL_NAME.test(name) || !description || emptyBlock) throw new CliError('invalid_skill', 'SKILL.md 需要规范的 name（小写字母、数字、连字符）和非空 description。');
  const version = /^\s*version:[ \t]*["']?([^\s"']+)/m.exec(front[1])?.[1] || null;
  return { name, version };
}

export function discoverSkills(files) {
  const skills = [];
  for (const [file, content] of files) {
    if (file.split('/').at(-1) !== 'SKILL.md') continue;
    const subdirectory = file.slice(0, -'SKILL.md'.length).replace(/\/$/, '');
    if (excludedPath(subdirectory)) continue;
    try { skills.push({ ...parseSkill(content), subdirectory }); }
    catch (error) { skills.push({ subdirectory, invalid: error.message }); }
  }
  return skills;
}

const runtimeDirectories = ['scripts', 'references', 'templates', 'examples', 'tests', 'assets', 'evals'];

export function excludedPath(value, { runtimeDocs = false } = {}) {
  const parts = value.split('/');
  if (parts.some((part) => ['.git', '.github', '.idea', '.vscode', 'node_modules', 'venv', '.venv', '__pycache__', '.pytest_cache', '.mypy_cache'].includes(part))) return true;
  const runtime = runtimeDirectories.includes(parts[0]) || parts[0] === 'docs' && runtimeDocs;
  return !runtime && parts.some((part) => ['dist', 'build', 'docs', 'work'].includes(part));
}

export function excludedFile(file, options) {
  const base = file.split('/').at(-1);
  const runtime = runtimeDirectories.includes(file.split('/')[0]);
  return excludedPath(file, options) || /^(?:\.env(?:\..*)?|.*\.env)$/.test(base) && !/\.(?:example|sample|template)$/.test(base)
    || /\.(?:pem|key|p12|pfx|pyc)$/i.test(base) || base === '.npmrc'
    || !runtime && (['.techdou-state.json', '.techdou.lock', 'task_plan.md', 'progress.md', 'findings.md', 'DESIGN.md'].includes(base) || /^(?:PRD|PDD)(?:[._-]|$)/i.test(base));
}

export function selectSkills(files, { name, subdirectory, all = false, preferred } = {}) {
  const found = discoverSkills(files);
  let matches = found;
  if (subdirectory !== undefined) {
    const selected = subdirectory ? safeRelative(subdirectory) : '';
    matches = found.filter((skill) => skill.subdirectory === selected);
  }
  if (name) matches = matches.filter((skill) => skill.name === name);
  if (!name && subdirectory === undefined && !all && preferred?.length === 1) matches = found.filter((skill) => skill.subdirectory === preferred[0].path);
  if (!matches.length) throw new CliError('not_skill', '未找到匹配的有效 SKILL.md，请检查仓库、技能名称和子目录。');
  if (matches.some((skill) => skill.invalid)) throw new CliError('invalid_skill', matches.find((skill) => skill.invalid).invalid);
  if (matches.length > 1 && !all) throw new CliError('skill_selection_required', '仓库包含多个技能，请用 --skill 指定或 --all 全选。', { choices: matches.map((s) => ({ name: s.name, path: s.subdirectory })) });
  if (new Set(matches.map((s) => s.name)).size !== matches.length) throw new CliError('duplicate_skill', '选中的技能存在同名，请用 --path 指定子目录。');
  return matches;
}

export function skillFiles(files, skill) {
  const prefix = skill.subdirectory ? skill.subdirectory + '/' : '';
  const selected = new Map();
  // 某些技能把必需说明放在 docs；示例 dist 和状态模板也属于运行骨架。
  const runtimeDocs = [...files].some(([file, content]) => {
    const relative = file.startsWith(prefix) ? file.slice(prefix.length) : '';
    return /^(?:SKILL\.md|README(?:\.[^/]*)?|(?:scripts|references|templates|examples|tests|assets|evals)\/.*\.md)$/i.test(relative) && /\bdocs\//.test(content.toString('utf8'));
  });
  for (const [file, content] of files) {
    if (!file.startsWith(prefix)) continue;
    const relative = file.slice(prefix.length);
    if (!excludedFile(relative, { runtimeDocs })) selected.set(relative, content);
  }
  // 子目录技能仍携带仓库根许可证，保留上游归属。
  if (prefix) for (const [file, content] of files) if (/^(?:LICENSE|COPYING|NOTICE)(?:\.[A-Za-z0-9-]+)?$/i.test(file) && !selected.has(file)) selected.set(file, content);
  if (!selected.has('SKILL.md')) throw new CliError('invalid_skill', '选中的技能缺少 SKILL.md。');
  return selected;
}
