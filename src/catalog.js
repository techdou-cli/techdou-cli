import path from 'node:path';
import os from 'node:os';
import { readFile, mkdir, writeFile, rename, rm, lstat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { CliError } from './errors.js';
import { parseSource, REPOSITORY } from './github.js';
import { assertNoLinks } from './store.js';
import { scanRepository } from './discovery.js';

export function configRoot(env = process.env) {
  if (env.TECHDOU_HOME) return path.resolve(env.TECHDOU_HOME);
  if (process.platform === 'win32') return path.join(env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'techdou');
  return path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'techdou');
}

export async function bundledCatalog() {
  return JSON.parse(await readFile(new URL('../catalog/projects.json', import.meta.url), 'utf8'));
}

const SCOPE = 'techdou-open-source-skills-v1';
const isTaggedSkill = (p) => p.id?.split('/')[0].toLowerCase() === 'techdou' && p.fork === false && p.tags?.includes('agent-skill');

async function scopedCatalog(data) {
  const bundle = await bundledCatalog();
  const curated = new Map(bundle.projects.map((p) => [p.id.toLowerCase(), p]));
  for (const p of data.projects) {
    const id = p.id.toLowerCase();
    if (curated.has(id)) curated.set(id, { ...p, description: curated.get(id).description, registration: 'curated' });
    else if (data.scope === SCOPE && p.registration === 'topic' && isTaggedSkill(p)) curated.set(id, p);
  }
  return { ...data, scope: SCOPE, projects: [...curated.values()].sort((a, b) => a.id.localeCompare(b.id)) };
}

function validate(data) {
  if (!data || data.schema !== 1 || !Array.isArray(data.projects) || new Set(data.projects.map((p) => p?.id?.toLowerCase())).size !== data.projects.length || data.projects.some((p) => !p || !REPOSITORY.test(p.id) || !Array.isArray(p.skills) || p.skills.some((s) => typeof s.name !== 'string' || typeof s.path !== 'string' || !Array.isArray(s.warnings)))) throw new CliError('invalid_catalog', '目录缓存损坏，可用 catalog refresh 重新获取。');
  return data;
}

export async function loadCatalog(directory = configRoot()) {
  const file = path.join(directory, 'catalog.json');
  try {
    const stat = await lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 8 * 1024 * 1024) throw new CliError('invalid_catalog', '目录缓存异常。');
    return scopedCatalog(validate(JSON.parse(await readFile(file, 'utf8'))));
  } catch (error) {
    if (error.code === 'ENOENT') return bundledCatalog();
    if (error instanceof CliError) throw error;
    throw new CliError('invalid_catalog', '目录缓存无法读取，可用 catalog refresh 重新获取。');
  }
}

export function filterProjects(catalog, { query = '' } = {}) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return catalog.projects.filter((p) => {
    if (!p.skills.length) return false;
    const text = [p.id, p.description, p.category, ...(p.tags || []), ...p.skills.map((s) => s.name)].join(' ').toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

export function resolveProject(catalog, value) {
  const direct = parseSource(value);
  if (direct) {
    if (direct.repo.split('/')[0].toLowerCase() !== 'techdou') throw new CliError('outside_scope', 'TechDou CLI 管理 techdou 账号的公开技能，请使用 techdou 的仓库地址。');
    const entry = catalog.projects.find((p) => p.id.toLowerCase() === direct.repo.toLowerCase());
    return { ...(entry || { id: direct.repo, url: `https://github.com/${direct.repo}`, skills: [], description: '', tags: [], category: 'external', audit: 'not_audited', license: null }), ...direct };
  }
  const matches = catalog.projects.filter((p) => p.id.split('/')[1].toLowerCase() === value.toLowerCase() || p.skills.some((s) => s.name === value));
  const preferred = matches.filter((p) => !p.legacy);
  const selected = preferred.length === 1 ? preferred : matches;
  if (!selected.length) throw new CliError('unknown_project', '目录中没有此技能，请用 list 搜索、catalog refresh 刷新，或输入 techdou/仓库名。');
  if (selected.length > 1) throw new CliError('ambiguous_project', '名称对应多个仓库，请使用完整 owner/repo。', { choices: selected.map((p) => p.id) });
  return { ...selected[0], repo: selected[0].id };
}

export async function refreshCatalog(client, directory = configRoot()) {
  await assertNoLinks(directory);
  let base;
  try { base = await loadCatalog(directory); }
  catch (error) { if (!(error instanceof CliError) || error.code !== 'invalid_catalog') throw error; base = await bundledCatalog(); }
  const current = new Map(base.projects.map((p) => [p.id.toLowerCase(), p]));
  const curated = new Set((await bundledCatalog()).projects.map((p) => p.id.toLowerCase()));
  const projects = base.projects.filter((p) => curated.has(p.id.toLowerCase()));
  const jobs = [];
  const warnings = [];
  let scanned = 0, reused = 0, failed = 0, pending = 0;
  const seen = new Set();
  for (const owner of ['techdou']) {
    for (const item of await client.repositories(owner)) {
      if (item.private || !REPOSITORY.test(item.full_name || '') || item.full_name.split('/')[0].toLowerCase() !== owner) continue;
      const id = item.full_name.toLowerCase();
      const registered = curated.has(id);
      if (!registered && !(item.fork === false && item.topics?.includes('agent-skill'))) continue;
      if (seen.has(id)) continue;
      seen.add(id);
      const previous = current.get(item.full_name.toLowerCase());
      const project = { ...previous, id: item.full_name, url: item.html_url || `https://github.com/${item.full_name}`, description: registered ? previous?.description || item.description || '' : item.description || previous?.description || '', category: 'skill', tags: item.topics || [], fork: item.fork === true, registration: registered ? 'curated' : 'topic', skills: previous?.skills || [], defaultBranch: item.default_branch, archived: item.archived, license: item.license?.spdx_id || null, pushedAt: item.pushed_at, audit: previous?.audit || 'not_audited' };
      const index = projects.findIndex((p) => p.id.toLowerCase() === id);
      if (index >= 0) projects.splice(index, 1);
      projects.push(project);
      const discovered = previous?.discovery;
      if (discovered?.status === 'complete' && typeof item.pushed_at === 'string' && !Number.isNaN(Date.parse(item.pushed_at)) && discovered.pushedAt === item.pushed_at && discovered.branch === item.default_branch) {
        reused++;
        warnings.push(...(discovered.warnings || []));
      } else jobs.push({ item, project });
    }
  }
  for (const project of projects) {
    if (seen.has(project.id.toLowerCase())) continue;
    failed++;
    project.audit = 'repository_unavailable';
    project.discovery = { ...project.discovery, status: 'failed', error: 'repository_unavailable' };
    warnings.push({ repo: project.id, error: 'repository_unavailable', message: '指定清单中的仓库未出现在公开仓库列表，保留已有入口；请检查公开状态或仓库名称。' });
  }
  // 先检查尚未识别的项目，让新技能优先进入目录；限流后下次刷新继续。
  jobs.sort((a, b) => Number(!!a.project.skills.length) - Number(!!b.project.skills.length) || a.project.id.localeCompare(b.project.id));
  let limited = false;
  for (const { item, project } of jobs) {
    if (limited) { pending++; project.audit = 'scan_pending'; project.discovery = { ...project.discovery, status: 'pending' }; continue; }
    try {
      const result = await scanRepository(client, item);
      scanned++;
      project.skills = result.skills;
      project.audit = result.audit;
      if (result.skills.length && ['project', 'index'].includes(project.category)) project.category = 'skill';
      else if (!result.skills.length && project.category === 'skill') project.category = 'project';
      project.discovery = { status: 'complete', pushedAt: item.pushed_at || null, branch: item.default_branch, treeSha: result.treeSha, checkedAt: new Date().toISOString(), warnings: result.warnings };
      warnings.push(...result.warnings);
    } catch (error) {
      if (!(error instanceof CliError)) throw error;
      limited = error.code === 'github_rate_limit';
      if (limited) pending++; else failed++;
      project.audit = limited ? 'scan_pending' : 'scan_failed';
      project.discovery = { ...project.discovery, status: limited ? 'pending' : 'failed', error: error.code, checkedAt: new Date().toISOString() };
      warnings.push({ repo: item.full_name, error: error.code, message: error.message, ...(limited ? { resetAt: error.details.resetAt } : {}) });
    }
  }
  const data = { schema: 1, scope: SCOPE, generatedAt: new Date().toISOString(), source: 'User curated 38 repositories + techdou non-fork agent-skill topic discovery', projects: projects.sort((a, b) => a.id.localeCompare(b.id)) };
  validate(data);
  const serialized = JSON.stringify(data, null, 2) + '\n';
  if (Buffer.byteLength(serialized) > 8 * 1024 * 1024) throw new CliError('catalog_limit', '目录缓存超过 8 MiB 上限，已保留原缓存。');
  await mkdir(directory, { recursive: true });
  const temporary = path.join(directory, `catalog-${randomUUID()}.tmp`);
  try { await writeFile(temporary, serialized, { flag: 'wx' }); await rename(temporary, path.join(directory, 'catalog.json')); }
  finally { await rm(temporary, { force: true }); }
  return { generatedAt: data.generatedAt, projects: data.projects.length, skillRepositories: data.projects.filter((p) => p.skills.length).length, skills: data.projects.reduce((n, p) => n + p.skills.length, 0), scanned, reused, failed, pending, partial: !!(failed || pending), warnings, path: path.join(directory, 'catalog.json') };
}
