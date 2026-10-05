import { readArchive } from './archive.js';
import { selectSkills, skillFiles } from './skill.js';
import { readState, installationStatus, installBatch } from './store.js';
import { CliError } from './errors.js';

export async function prepareSkills(client, project, options = {}) {
  const source = await client.resolve(project.repo, options.ref || project.ref);
  if (source.repo.split('/')[0].toLowerCase() !== 'techdou') throw new CliError('outside_scope', '解析后的仓库已不属于 techdou，已停止安装，请核实仓库迁移情况。');
  const files = readArchive(await client.archive(source.repo, source.commit));
  const skills = selectSkills(files, { name: options.skill, subdirectory: options.path ?? project.path, all: options.all, preferred: project.skills });
  return { source, preparations: skills.map((skill) => ({ source, skill, files: skillFiles(files, skill) })) };
}

export async function install(client, root, project, options = {}) {
  const { source, preparations } = await prepareSkills(client, project, options);
  const result = await installBatch(root, preparations);
  return { ...result, source, next: '请按所用 Agent 的方式刷新技能或重新启动 Agent。运行依赖和密钥按各技能 README 单独配置。' };
}

export async function status(root, name) {
  const state = await readState(root);
  const items = Object.values(state.installations).filter((item) => !name || item.name === name || item.repo.toLowerCase() === name.toLowerCase());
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
  const changes = [], preparations = [];
  const sources = new Map();
  const archives = new Map();
  for (const item of before.installations) {
    if (item.integrity !== 'clean' && !check) throw new CliError('local_changes', '技能有本地修改、缺失或异常路径，已保留；请先备份处理。', { name: item.name, changes: item.changes, integrity: item.integrity });
    const selected = ref || item.ref;
    const key = `${item.repo}@${selected}`;
    if (!sources.has(key)) sources.set(key, await client.resolve(item.repo, selected));
    const source = sources.get(key);
    const available = item.commit !== source.commit || item.ref !== source.ref;
    changes.push({ name: item.name, repo: item.repo, currentCommit: item.commit, latestCommit: source.commit, currentRef: item.ref, latestRef: source.ref, updateAvailable: available, integrity: item.integrity });
    if (!available || check) continue;
    if (!archives.has(source.commit)) archives.set(source.commit, readArchive(await client.archive(source.repo, source.commit)));
    const files = archives.get(source.commit);
    const skills = selectSkills(files, { name: item.name, subdirectory: item.subdirectory });
    preparations.push({ source, skill: skills[0], files: skillFiles(files, skills[0]) });
  }
  const result = preparations.length ? await installBatch(root, preparations, { update: true }) : { root, installations: [], unchanged: changes.filter((item) => !item.updateAvailable).map((item) => item.name), warnings: [] };
  return { ...result, unchanged: [...new Set([...result.unchanged, ...changes.filter((item) => !item.updateAvailable).map((item) => item.name)])], checkedOnly: check, checks: changes };
}
