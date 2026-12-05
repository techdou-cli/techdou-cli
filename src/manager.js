import { readArchive } from './archive.js';
import { selectSkills, skillFiles } from './skill.js';
import { readState, installationStatus, installBatch } from './store.js';
import { CliError } from './errors.js';
import { isAllowedRepository, isTrustedRepository, legacyRepositoryId, sameRepository } from './repositories.js';

function assertResolved(repo, repositoryId, source, organizationId) {
  if (!isTrustedRepository(source.repo, source.ownerId, organizationId)) throw new CliError('outside_scope', '解析后的 GitHub 仓库不在 TechDou 已验证的账号范围。');
  if (!sameRepository(repo, repositoryId, source, organizationId)) throw new CliError('source_mismatch', '无法验证解析后的 GitHub 仓库为同一来源。');
}

export async function prepareSkills(client, project, options = {}) {
  if (!isAllowedRepository(project.repo, client.organizationId)) throw new CliError('outside_scope', '仓库来源不在 TechDou 已验证的账号范围。');
  const source = await client.resolve(project.repo, options.ref || project.ref, { repositoryId: project.repositoryId });
  assertResolved(project.repo, project.repositoryId, source, client.organizationId);
  const files = readArchive(await client.archive(source.repo, source.commit));
  const skills = selectSkills(files, { name: options.skill, subdirectory: options.path ?? project.path, all: options.all, preferred: project.skills });
  return { source, preparations: skills.map((skill) => ({ source, skill, files: skillFiles(files, skill) })) };
}

export async function install(client, root, project, options = {}) {
  const { source, preparations } = await prepareSkills(client, project, options);
  const result = await installBatch(root, preparations, { organizationId: client.organizationId });
  return { ...result, source, next: '请按所用 Agent 的方式刷新技能或重新启动 Agent。运行依赖和密钥按各技能 README 单独配置。' };
}

export async function status(root, name) {
  const state = await readState(root);
  const originalId = name ? legacyRepositoryId(name) : undefined;
  const items = Object.values(state.installations).filter((item) => !name || item.name === name ||
    item.repo.toLowerCase() === name.toLowerCase() || (originalId !== undefined && item.repositoryId === originalId));
  if (name && !items.length) throw new CliError('not_managed', '本目录没有此技能的 TechDou 安装记录。');
  const results = [];
  for (const item of items) {
    const checked = await installationStatus(root, item);
    const { files, ...summary } = checked;
    results.push({ ...summary, fileCount: Object.keys(files).length });
  }
  return { root, installations: results };
}

export async function update(client, root, { name, check = false, ref } = {}) {
  const before = await status(root, name);
  const unverified = !check && before.installations.find((item) => item.repositoryId === undefined && legacyRepositoryId(item.repo) === undefined);
  if (unverified) throw new CliError('unverified_source', '旧安装缺少可验证的仓库 ID，请先运行 techdou update --check 查看当前解析到的来源。', { name: unverified.name, repo: unverified.repo });
  const changes = [], preparations = [];
  const sources = new Map();
  const archives = new Map();
  for (const item of before.installations) {
    if (item.integrity !== 'clean' && !check) throw new CliError('local_changes', '技能有本地修改、缺失或异常路径，已保留；请先备份处理。', { name: item.name, changes: item.changes, integrity: item.integrity });
    const selected = ref || item.ref;
    const repositoryId = item.repositoryId ?? legacyRepositoryId(item.repo);
    const key = `${item.repo}@${selected}:${repositoryId ?? ''}`;
    if (!sources.has(key)) sources.set(key, await client.resolve(item.repo, selected, { repositoryId }));
    const source = sources.get(key);
    assertResolved(item.repo, repositoryId, source, client.organizationId);
    const available = item.commit !== source.commit || item.ref !== source.ref;
    const sourceVerified = repositoryId !== undefined;
    changes.push({ name: item.name, repo: item.repo, resolvedRepo: source.repo, resolvedRepositoryId: source.repositoryId, sourceVerified, currentCommit: item.commit, latestCommit: source.commit, currentRef: item.ref, latestRef: source.ref, updateAvailable: sourceVerified ? available : null, integrity: item.integrity });
    if (!available || check) continue;
    const archiveKey = `${source.repo}@${source.commit}`;
    if (!archives.has(archiveKey)) archives.set(archiveKey, readArchive(await client.archive(source.repo, source.commit)));
    const files = archives.get(archiveKey);
    const skills = selectSkills(files, { name: item.name, subdirectory: item.subdirectory });
    preparations.push({ source, skill: skills[0], files: skillFiles(files, skills[0]), expectedInstallation: item });
  }
  const result = preparations.length ? await installBatch(root, preparations, { update: true, organizationId: client.organizationId }) : { root, installations: [], unchanged: [], warnings: [] };
  return { ...result, unchanged: [...new Set([...result.unchanged, ...changes.filter((item) => item.updateAvailable === false).map((item) => item.name)])], checkedOnly: check, checks: changes };
}
