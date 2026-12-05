import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { GitHubClient } from '../src/github.js';
import { scanRepository } from '../src/discovery.js';
import { ORGANIZATION_OWNER, ORGANIZATION_ID, isPublicRepository, isRepositoryId, repositoryOwner, isTrustedRepository, legacyRepositoryId, PERSONAL_OWNER } from '../src/repositories.js';
import { BEGIN_SHOWCASE, collectShowcase, renderShowcase } from './awesome-gallery.js';

const SOURCE = 'Public standalone skills in the TechDou GitHub organization';
const RETAIN_SCHEDULE_MS = 30 * 24 * 60 * 60 * 1000;
const BEGIN = '<!-- BEGIN AUTOMATIC SKILLS -->';
const END = '<!-- END AUTOMATIC SKILLS -->';
const URL_PREFIX = `https://github.com/${ORGANIZATION_OWNER}/`;

function sameObjects(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

export async function publicOrganizationRepositories(client) {
  const repositories = await client.repositories(ORGANIZATION_OWNER);
  const filtered = new Map();
  for (const repo of repositories) {
    if (!repo || !isPublicRepository(repo) || repo.fork !== false || !isRepositoryId(repo.id) ||
      !isTrustedRepository(repo.full_name, repo.owner?.id) || repositoryOwner(repo.full_name) !== ORGANIZATION_OWNER) continue;
    const name = repo.full_name.split('/')[1];
    const original = legacyRepositoryId(`${PERSONAL_OWNER}/${name}`);
    if (original !== undefined && original !== repo.id) continue;
    if (filtered.has(repo.id)) throw new Error('GitHub returned a duplicate public repository ID.');
    filtered.set(repo.id, repo);
  }
  return filtered;
}

export async function synchronizeCatalog(client, previous, now = new Date()) {
  const repositories = await publicOrganizationRepositories(client);
  const previousById = new Map(previous.projects.map((project) => [project.repositoryId, project]));
  const projects = [];
  for (const repo of repositories.values()) {
    const prior = previousById.get(repo.id);
    const cached = prior?.id === repo.full_name && prior.discovery?.rootOnly === true &&
      prior.discovery.branch === repo.default_branch && prior.discovery.pushedAt === repo.pushed_at &&
      typeof repo.pushed_at === 'string' && Number.isFinite(Date.parse(repo.pushed_at));
    const scan = cached ? { skills: prior.skills, treeSha: prior.discovery.treeSha, audit: prior.audit }
      : await scanRepository(client, repo, { rootOnly: true });
    if (scan.skills.length !== 1 || scan.skills[0].path !== '') continue;
    projects.push({
      id: repo.full_name,
      repositoryId: repo.id,
      ownerId: ORGANIZATION_ID,
      url: `https://github.com/${repo.full_name}`,
      description: prior?.registration === 'curated' ? prior.description : repo.description || '',
      category: 'skill',
      tags: [...(repo.topics || [])].sort(),
      skills: scan.skills,
      defaultBranch: repo.default_branch,
      license: repo.license?.spdx_id || null,
      archived: repo.archived === true,
      fork: false,
      legacy: prior?.legacy || false,
      upstream: prior?.upstream || null,
      audit: scan.audit,
      registration: prior?.registration === 'curated' ? 'curated' : 'organization',
      discovery: {
        status: 'complete', rootOnly: true, branch: repo.default_branch,
        pushedAt: repo.pushed_at || null, treeSha: scan.treeSha, warnings: [],
      },
    });
  }
  const latest = await publicOrganizationRepositories(client);
  const current = projects.filter((project) => latest.get(project.repositoryId)?.full_name === project.id);
  current.sort((a, b) => a.id.localeCompare(b.id));
  if (previous.source === SOURCE && sameObjects(previous.projects, current) &&
    now.getTime() - Date.parse(previous.generatedAt) < RETAIN_SCHEDULE_MS) return previous;
  // Periodic timestamp updates keep public scheduled workflows active even in a quiet month.
  return { schema: 1, generatedAt: now.toISOString(), source: SOURCE, projects: current };
}

function markdownCell(value) {
  return String(value || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 380)
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replace(/[|\\`*_\[\]~@!]/g, (character) => `&#${character.charCodeAt(0)};`);
}

export function eligibleAwesomeProjects(catalog, publicById) {
  if (catalog.schema !== 1 || catalog.source !== SOURCE || !Array.isArray(catalog.projects) ||
    !Number.isFinite(Date.parse(catalog.generatedAt))) throw new Error('The CLI has not published a valid organization catalog.');
  const eligible = new Map();
  for (const project of catalog.projects) {
    const live = publicById.get(project.repositoryId);
    if (!live || !isPublicRepository(live) || live.fork !== false || !isTrustedRepository(live.full_name, live.owner?.id) ||
      repositoryOwner(live.full_name) !== ORGANIZATION_OWNER || live.full_name !== project.id ||
      project.ownerId !== ORGANIZATION_ID || project.fork !== false || project.discovery?.rootOnly !== true ||
      project.skills?.length !== 1 || project.skills[0].path !== '') continue;
    if (eligible.has(project.id.toLowerCase())) throw new Error('Duplicate skill row in the published catalog.');
    eligible.set(project.id.toLowerCase(), project);
  }
  return eligible;
}

export function renderAwesome(readme, catalog, publicById, presentations = new Map()) {
  const eligible = eligibleAwesomeProjects(catalog, publicById);
  const normalized = readme.replace(/\r\n/g, '\n');
  const start = normalized.indexOf(BEGIN);
  const end = normalized.indexOf(END);
  if (start === -1 || end <= start || normalized.indexOf(BEGIN, start + BEGIN.length) !== -1 ||
    normalized.indexOf(END, end + END.length) !== -1) throw new Error('Expected one managed catalog block in the Awesome README.');

  const curated = new Set();
  const curatedGroups = new Map();
  let headingGroup;
  const head = normalized.slice(0, start).split('\n').filter((line) => {
    if (line.startsWith('### ')) headingGroup = line.split(' | ').at(1)?.trim();
    if (!line.startsWith('| **')) return true;
    const match = /\]\(https:\/\/github\.com\/([A-Za-z0-9-]+\/[A-Za-z0-9_.-]+)\)\s*\|$/.exec(line);
    if (!match) return true;
    const id = match[1].toLowerCase();
    if (!id.startsWith(ORGANIZATION_OWNER + '/')) return true;
    if (!eligible.has(id) || curated.has(id)) return false;
    curated.add(id);
    if (headingGroup) curatedGroups.set(id, headingGroup);
    return true;
  }).join('\n');
  const additions = [...eligible].filter(([id]) => !curated.has(id)).map(([, project]) => project);
  const rows = additions.map((project) =>
    `| **${markdownCell(project.skills[0].name)}** | ${markdownCell(project.description) || '—'} | [${project.id}](${URL_PREFIX}${project.id.split('/')[1]}) |`);
  const block = rows.length ? [
    '### More public skills | 其他公开技能', '', '| Skill | Description | Repo |', '|---|---|---|', ...rows, '',
  ] : [];
  const tail = normalized.slice(end + END.length).replace(/\*\*共 \d+ 个 skill\*\*/, `**共 ${eligible.size} 个 skill**`);
  const contents = [BEGIN, `<!-- catalog-checked: ${catalog.generatedAt.slice(0, 10)} -->`, '', ...block, END].join('\n');
  const result = head + contents + tail;
  if (!result.includes(BEGIN_SHOWCASE)) return { text: result, projects: eligible.size };
  return { text: renderShowcase(result, eligible, presentations, curatedGroups), projects: eligible.size,
    showcase: [...eligible.keys()].filter((id) => presentations.has(id)).length };
}

async function main() {
  const [mode, targetDirectory = '.', sourceCatalog] = process.argv.slice(2);
  const target = path.resolve(targetDirectory);
  const client = new GitHubClient();
  if (mode === 'cli' && !sourceCatalog) {
    const file = path.join(target, 'catalog', 'projects.json');
    const previous = JSON.parse(await readFile(file, 'utf8'));
    if (previous.schema !== 1 || !Array.isArray(previous.projects)) throw new Error('Invalid bundled catalog.');
    const next = await synchronizeCatalog(client, previous);
    if (next !== previous) await writeFile(file, JSON.stringify(next, null, 2) + '\n', 'utf8');
    console.log(`Public organization skills: ${next.projects.length}`);
  } else if (mode === 'awesome' && sourceCatalog) {
    const file = path.join(target, 'README.md');
    const original = await readFile(file, 'utf8');
    const catalog = JSON.parse(await readFile(sourceCatalog, 'utf8'));
    let live = await publicOrganizationRepositories(client);
    let presentations;
    if (original.includes(BEGIN_SHOWCASE)) {
      presentations = await collectShowcase(client, eligibleAwesomeProjects(catalog, live), live);
      const latest = await publicOrganizationRepositories(client);
      for (const repo of latest.values()) {
        if (repo.default_branch !== live.get(repo.id)?.default_branch) presentations.delete(repo.full_name.toLowerCase());
      }
      live = latest;
    }
    const rendered = renderAwesome(original, catalog, live, presentations);
    if (rendered.text !== original.replace(/\r\n/g, '\n')) await writeFile(file, rendered.text, 'utf8');
    console.log(`Public Awesome index entries: ${rendered.projects}`);
    if (rendered.showcase !== undefined) console.log(`Public showcase entries: ${rendered.showcase}`);
  } else {
    throw new Error('Usage: sync-public-skills.js cli <repo> | awesome <repo> <CLI catalog JSON>');
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) await main();
