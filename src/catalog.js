import path from 'node:path';
import os from 'node:os';
import { readFile, mkdir, writeFile, rename, rm, lstat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { CliError } from './errors.js';
import { parseSource } from './github.js';
import { assertNoLinks } from './store.js';
import { scanRepository } from './discovery.js';
import { REPOSITORY, PERSONAL_OWNER, ORGANIZATION_OWNER, ORGANIZATION_ID, repositoryOwner, isAllowedRepository, isTrustedRepository, isPublicRepository, isRepositoryId, legacyRepositoryId } from './repositories.js';

export function configRoot(env = process.env) {
  if (env.TECHDOU_HOME) return path.resolve(env.TECHDOU_HOME);
  if (process.platform === 'win32') return path.join(env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'techdou');
  return path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'techdou');
}

export async function bundledCatalog() {
  return JSON.parse(await readFile(new URL('../catalog/projects.json', import.meta.url), 'utf8'));
}

const SCOPE = 'techdou-open-source-skills-v1';
const curatedId = (p) => p.repositoryId ?? legacyRepositoryId(p.id);
const isTaggedSkill = (fork, tags) => fork === false && Array.isArray(tags) && tags.includes('agent-skill');
const isOrganizationProject = (repo) => repositoryOwner(repo) === ORGANIZATION_OWNER;

function isRegisteredDiscovery(project) {
  if (isOrganizationProject(project.id)) return project.fork === false &&
    project.registration === 'organization' && project.skills.length === 1 && project.skills[0].path === '';
  return project.registration === 'topic' && isTaggedSkill(project.fork, project.tags);
}

function curatedIndex(bundle, organizationId) {
  const byName = new Map(bundle.projects.filter((p) => isAllowedRepository(p.id, organizationId)).map((p) => [p.id.toLowerCase(), p]));
  const byId = new Map();
  for (const [key, project] of byName) {
    const id = curatedId(project);
    if (isRepositoryId(id)) byId.set(id, key);
  }
  return { byName, byId };
}

function curatedKey(index, repo, repositoryId, fork, cached = false) {
  const key = repo.toLowerCase();
  const exact = index.byName.get(key);
  const legacyId = cached ? legacyRepositoryId(repo) : undefined;
  const id = repositoryId ?? legacyId;
  if (exact) {
    if (fork !== false && (!cached || fork === true)) return;
    const expected = curatedId(exact);
    return expected === undefined || expected === id ? key : undefined;
  }
  if (fork === false || (legacyId !== undefined && fork !== true)) return index.byId.get(id);
}

function curatedProject(project, seed) {
  return { ...project, description: seed.description, registration: 'curated', curatedRepo: project.id.toLowerCase() === seed.id.toLowerCase() ? undefined : seed.id };
}

function scopedCatalog(data, bundle, organizationId) {
  const curated = curatedIndex(bundle, organizationId);
  const projects = new Map();
  const topics = new Map();
  for (const p of data.projects) {
    if (!isTrustedRepository(p.id, p.ownerId, organizationId)) continue;
    const id = p.id.toLowerCase();
    const legacyId = legacyRepositoryId(p.id);
    if (legacyId !== undefined && p.repositoryId !== undefined && p.repositoryId !== legacyId) continue;
    const key = curatedKey(curated, p.id, p.repositoryId, p.fork, true);
    if (key) {
      const previous = projects.get(key);
      if (previous && repositoryOwner(previous.id) === ORGANIZATION_OWNER) continue;
      projects.set(key, curatedProject({ ...p, repositoryId: p.repositoryId ?? legacyId }, curated.byName.get(key)));
    } else if (!curated.byName.has(id) && !curated.byId.has(p.repositoryId ?? legacyId) && data.scope === SCOPE && isRegisteredDiscovery(p)) {
      const topicKey = p.repositoryId ?? id;
      const previous = topics.get(topicKey);
      if (!previous || repositoryOwner(previous.id) !== ORGANIZATION_OWNER) topics.set(topicKey, p);
    }
  }
  for (const [key, seed] of curated.byName) {
    if (!projects.has(key)) projects.set(key, seed);
  }
  return { ...data, scope: SCOPE, projects: [...projects.values(), ...topics.values()].sort((a, b) => a.id.localeCompare(b.id)) };
}

function validate(data) {
  if (!data || data.schema !== 1 || !Array.isArray(data.projects) || new Set(data.projects.map((p) => p?.id?.toLowerCase())).size !== data.projects.length || data.projects.some((p) => !p || !REPOSITORY.test(p.id) || (p.repositoryId !== undefined && !isRepositoryId(p.repositoryId)) || (p.ownerId !== undefined && !isRepositoryId(p.ownerId)) || !Array.isArray(p.skills) || p.skills.some((s) => typeof s.name !== 'string' || typeof s.path !== 'string' || !Array.isArray(s.warnings)))) throw new CliError('invalid_catalog', '目录缓存损坏，可用 catalog refresh 重新获取。');
  return data;
}

export async function loadCatalog(directory = configRoot(), bundle, organizationId = ORGANIZATION_ID) {
  bundle ??= await bundledCatalog();
  const file = path.join(directory, 'catalog.json');
  try {
    const stat = await lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 8 * 1024 * 1024) throw new CliError('invalid_catalog', '目录缓存异常。');
    return scopedCatalog(validate(JSON.parse(await readFile(file, 'utf8'))), bundle, organizationId);
  } catch (error) {
    if (error.code === 'ENOENT') return scopedCatalog({ ...bundle, projects: [] }, bundle, organizationId);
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

export function resolveProject(catalog, value, organizationId = ORGANIZATION_ID) {
  const direct = parseSource(value);
  if (direct) {
    if (!isAllowedRepository(direct.repo, organizationId)) throw new CliError('outside_scope', '请使用 TechDou 已验证账号的公开 GitHub 仓库地址。');
    const legacyId = legacyRepositoryId(direct.repo);
    const id = direct.repo.toLowerCase();
    const entry = catalog.projects.find((p) => p.id.toLowerCase() === id || (p.registration === 'curated' && p.curatedRepo?.toLowerCase() === id) || (legacyId !== undefined && p.repositoryId === legacyId));
    return { ...(entry || { id: direct.repo, url: `https://github.com/${direct.repo}`, skills: [], description: '', tags: [], category: 'external', audit: 'not_audited', license: null }), ...direct };
  }
  const matches = catalog.projects.filter((p) => p.id.split('/')[1].toLowerCase() === value.toLowerCase() || p.skills.some((s) => s.name === value));
  const preferred = matches.filter((p) => !p.legacy);
  const selected = preferred.length === 1 ? preferred : matches;
  if (!selected.length) throw new CliError('unknown_project', '目录中没有此技能，请用 list 搜索、catalog refresh 刷新，或输入完整 owner/repo。');
  if (selected.length > 1) throw new CliError('ambiguous_project', '名称对应多个仓库，请使用完整 owner/repo。', { choices: selected.map((p) => p.id) });
  return { ...selected[0], repo: selected[0].id };
}

export async function refreshCatalog(client, directory = configRoot(), bundle) {
  await assertNoLinks(directory);
  bundle ??= await bundledCatalog();
  const { organizationId = ORGANIZATION_ID } = client;
  const owners = isRepositoryId(organizationId) ? [PERSONAL_OWNER, ORGANIZATION_OWNER] : [PERSONAL_OWNER];
  let base;
  try { base = await loadCatalog(directory, bundle, organizationId); }
  catch (error) { if (!(error instanceof CliError) || error.code !== 'invalid_catalog') throw error; base = scopedCatalog({ ...bundle, projects: [] }, bundle, organizationId); }
  const current = new Map(base.projects.map((p) => [p.id.toLowerCase(), p]));
  const currentById = new Map(base.projects.filter((p) => isRepositoryId(p.repositoryId)).map((p) => [p.repositoryId, p]));
  const curated = curatedIndex(bundle, organizationId);
  const currentCurated = new Map();
  for (const p of base.projects) {
    const key = curatedKey(curated, p.id, p.repositoryId, p.fork, true);
    if (key) currentCurated.set(key, p);
  }
  const projects = new Map();
  const jobs = [];
  const warnings = [];
  let scanned = 0, reused = 0, failed = 0, pending = 0;
  const repositories = new Map();
  // 两次列表请求之间发生迁移时，优先采用组织下的公开仓库。
  for (const owner of owners) {
    for (const item of await client.repositories(owner)) {
      if (!item || !isTrustedRepository(item.full_name, item.owner?.id, organizationId) || repositoryOwner(item.full_name) !== owner || !isPublicRepository(item) || item.fork !== false) continue;
      const legacyId = legacyRepositoryId(item.full_name);
      if (legacyId !== undefined && item.id !== legacyId) continue;
      repositories.set(isRepositoryId(item.id) ? item.id : item.full_name.toLowerCase(), item);
    }
  }
  for (const item of repositories.values()) {
    const id = item.full_name.toLowerCase();
    const key = curatedKey(curated, item.full_name, item.id, item.fork);
    const organization = isOrganizationProject(item.full_name);
    const originalId = organization ? legacyRepositoryId(`${PERSONAL_OWNER}/${id.split('/')[1]}`) : undefined;
    if (!key && (curated.byName.has(id) || (originalId !== undefined && originalId !== item.id) ||
      (!organization && !isTaggedSkill(item.fork, item.topics)))) continue;
    if (projects.has(key ?? id)) continue;
    const cached = current.get(id);
    const previous = key ? currentCurated.get(key) : currentById.get(item.id) ?? (cached?.repositoryId === undefined ? cached : undefined);
    let project = { ...previous, id: item.full_name, repositoryId: isRepositoryId(item.id) ? item.id : undefined, ownerId: organization ? item.owner.id : undefined, url: item.html_url || `https://github.com/${item.full_name}`, description: item.description || previous?.description || '', category: 'skill', tags: item.topics || [], fork: item.fork, registration: organization ? 'organization' : 'topic', skills: previous?.skills || [], defaultBranch: item.default_branch, archived: item.archived, license: item.license?.spdx_id || null, pushedAt: item.pushed_at, audit: previous?.audit || 'not_audited' };
    if (key) project = curatedProject(project, curated.byName.get(key));
    projects.set(key ?? id, project);
    const discovered = previous?.discovery;
    if (previous?.id.toLowerCase() === id && discovered?.status === 'complete' && (!organization || discovered.rootOnly === true) && typeof item.pushed_at === 'string' && !Number.isNaN(Date.parse(item.pushed_at)) && discovered.pushedAt === item.pushed_at && discovered.branch === item.default_branch) {
      reused++;
      warnings.push(...(discovered.warnings || []));
    } else jobs.push({ item, project });
  }
  for (const [key, seed] of curated.byName) {
    if (projects.has(key)) continue;
    failed++;
    const previous = currentCurated.get(key) || seed;
    const project = { ...previous, audit: 'repository_unavailable', discovery: { ...previous.discovery, status: 'failed', error: 'repository_unavailable' } };
    projects.set(key, project);
    warnings.push({ repo: project.id, error: 'repository_unavailable', message: '指定清单中的仓库未出现在公开仓库列表，保留已有入口；请检查公开状态或仓库名称。' });
  }
  // 先检查尚未识别的项目，让新技能优先进入目录；限流后下次刷新继续。
  jobs.sort((a, b) => Number(!!a.project.skills.length) - Number(!!b.project.skills.length) || a.project.id.localeCompare(b.project.id));
  let limited = false;
  for (const { item, project } of jobs) {
    if (limited) { pending++; project.audit = 'scan_pending'; project.discovery = { ...project.discovery, status: 'pending' }; continue; }
    try {
      const rootOnly = isOrganizationProject(item.full_name);
      const result = await scanRepository(client, item, { rootOnly });
      scanned++;
      project.skills = result.skills;
      project.audit = result.audit;
      if (result.skills.length && ['project', 'index'].includes(project.category)) project.category = 'skill';
      else if (!result.skills.length && project.category === 'skill') project.category = 'project';
      project.discovery = { status: 'complete', rootOnly, pushedAt: item.pushed_at || null, branch: item.default_branch, treeSha: result.treeSha, checkedAt: new Date().toISOString(), warnings: result.warnings };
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
  const data = { schema: 1, scope: SCOPE, generatedAt: new Date().toISOString(), source: 'TechDou public standalone organization skills and legacy curated entries', projects: [...projects.values()].sort((a, b) => a.id.localeCompare(b.id)) };
  validate(data);
  const serialized = JSON.stringify(data, null, 2) + '\n';
  if (Buffer.byteLength(serialized) > 8 * 1024 * 1024) throw new CliError('catalog_limit', '目录缓存超过 8 MiB 上限，已保留原缓存。');
  await mkdir(directory, { recursive: true });
  const temporary = path.join(directory, `catalog-${randomUUID()}.tmp`);
  try { await writeFile(temporary, serialized, { flag: 'wx' }); await rename(temporary, path.join(directory, 'catalog.json')); }
  finally { await rm(temporary, { force: true }); }
  return { generatedAt: data.generatedAt, projects: data.projects.length, skillRepositories: data.projects.filter((p) => p.skills.length).length, skills: data.projects.reduce((n, p) => n + p.skills.length, 0), scanned, reused, failed, pending, partial: !!(failed || pending), warnings, path: path.join(directory, 'catalog.json') };
}
