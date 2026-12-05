import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, lstat, readFile, readdir, open, rename, rm, writeFile } from 'node:fs/promises';
import { CliError } from './errors.js';
import { safeRelative } from './archive.js';
import { SKILL_NAME } from './skill.js';
import { REPOSITORY, isRepositoryId, isTrustedRepository, sameRepository } from './repositories.js';

const STATE = '.techdou-state.json';
const LOCK = '.techdou.lock';
const sha = (data) => createHash('sha256').update(data).digest('hex');
const exists = async (file) => { try { return await lstat(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } };

export function targetRoot(value = 'agents', env = process.env, home = env.USERPROFILE || os.homedir()) {
  const agents = { agents: '.agents', claude: '.claude', codex: '.codex', cursor: '.cursor', workbuddy: '.workbuddy' };
  if (value === 'codex' && env.CODEX_HOME) return path.resolve(env.CODEX_HOME, 'skills');
  if (value === 'opencode') return path.resolve(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'opencode', 'skills');
  if (agents[value]) return path.join(home, agents[value], 'skills');
  const expanded = value === '~' ? home : /^~[/\\]/.test(value) ? path.join(home, value.slice(2)) : value;
  const result = path.resolve(expanded);
  if (result === path.parse(result).root || result === path.resolve(home)) throw new CliError('unsafe_target', '请指定专用 skills 目录，不能使用磁盘根目录或用户目录本身。');
  return result;
}

export async function assertNoLinks(directory) {
  let current = path.resolve(directory);
  for (;;) {
    const stat = await exists(current);
    if (stat?.isSymbolicLink()) throw new CliError('linked_directory', '目标或其父目录包含符号链接/junction，请指定真实独立目录。', { path: current });
    if (stat && !stat.isDirectory()) throw new CliError('invalid_target', '目标的父路径不是目录。', { path: current });
    const parent = path.dirname(current);
    if (parent === current) return;
    current = parent;
  }
}

function validateState(state) {
  if (!state || state.schema !== 1 || !state.installations || typeof state.installations !== 'object' || Array.isArray(state.installations)) throw new Error();
  for (const [name, item] of Object.entries(state.installations)) {
    if (!SKILL_NAME.test(name) || name.length > 64 || item.name !== name || !REPOSITORY.test(item.repo) || typeof item.ref !== 'string' || !item.ref || !/^[a-f0-9]{40}$/.test(item.commit) || typeof item.subdirectory !== 'string' || !item.files || typeof item.files !== 'object' || Array.isArray(item.files)) throw new Error();
    if (item.repositoryId !== undefined && !isRepositoryId(item.repositoryId)) throw new Error();
    if (item.subdirectory) safeRelative(item.subdirectory);
    if (!Object.hasOwn(item.files, 'SKILL.md') || Object.keys(item.files).length > 15_000) throw new Error();
    for (const [file, hash] of Object.entries(item.files)) { safeRelative(file); if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error(); }
  }
  return state;
}

export async function readState(root) {
  await assertNoLinks(root);
  const file = path.join(root, STATE);
  const stat = await exists(file);
  if (!stat) return { schema: 1, installations: {} };
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 8 * 1024 * 1024) throw new CliError('invalid_state', '管理记录异常，请先备份并检查状态文件；不会修改已安装文件。');
  try { return validateState(JSON.parse(await readFile(file, 'utf8'))); }
  catch { throw new CliError('invalid_state', '管理记录损坏，请先备份并检查状态文件；不会修改已安装文件。'); }
}

export async function saveState(root, state) {
  validateState(state);
  const serialized = JSON.stringify(state, null, 2) + '\n';
  if (Buffer.byteLength(serialized) > 8 * 1024 * 1024) throw new CliError('state_limit', '安装记录超过 8 MiB 上限，请为部分技能使用其他 --to 目录。');
  const temporary = path.join(root, `.techdou-state-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, serialized, { flag: 'wx', mode: 0o600 });
    await rename(temporary, path.join(root, STATE));
  } finally { await rm(temporary, { force: true }); }
}

export async function withLock(root, operation) {
  await assertNoLinks(root);
  await mkdir(root, { recursive: true });
  const file = path.join(root, LOCK);
  let handle;
  try { handle = await open(file, 'wx', 0o600); }
  catch (error) {
    if (error.code === 'EEXIST') throw new CliError('locked', '另一个操作正在使用此技能目录。如曾异常退出，请确认无运行中的 TechDou 进程后再移除锁文件。', { path: file });
    throw error;
  }
  try {
    await handle.writeFile(JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }));
    return await operation();
  } finally { await handle.close(); await rm(file, { force: true }); }
}

export async function fingerprint(directory) {
  const files = Object.create(null);
  const rootStat = await exists(directory);
  if (!rootStat) return null;
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new CliError('linked_directory', '已安装路径不是独立目录。', { path: directory });
  let count = 0, bytes = 0;
  async function visit(folder, prefix = '') {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const relative = prefix + entry.name;
      safeRelative(relative);
      const file = path.join(folder, entry.name);
      const stat = await lstat(file);
      if (stat.isSymbolicLink()) throw new CliError('linked_directory', '技能目录包含链接，请先保留并处理本地改动。', { path: file });
      if (stat.isDirectory()) await visit(file, relative + '/');
      else if (stat.isFile()) {
        if (++count > 15_000 || (bytes += stat.size) > 256 * 1024 * 1024) throw new CliError('local_limit', '本地技能内容超过自动检查上限。');
        files[relative] = sha(await readFile(file));
      } else throw new CliError('invalid_target', '技能包含非常规文件。', { path: file });
    }
  }
  await visit(directory);
  return files;
}

export async function installationStatus(root, item) {
  try {
    const actual = await fingerprint(path.join(root, item.name));
    if (actual === null) return { ...item, path: path.join(root, item.name), integrity: 'missing', changes: [] };
    const changes = [...new Set([...Object.keys(actual), ...Object.keys(item.files)])].filter((file) => actual[file] !== item.files[file]);
    return { ...item, path: path.join(root, item.name), integrity: changes.length ? 'modified' : 'clean', changes };
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    return { ...item, path: path.join(root, item.name), integrity: 'unsafe', changes: [], reason: error.message };
  }
}

async function assertClean(root, item) {
  const status = await installationStatus(root, item);
  if (status.integrity !== 'clean') throw new CliError('local_changes', '本地技能缺失、已修改或含新增文件；请先备份和处理，再更新或卸载。', { name: item.name, integrity: status.integrity, changes: status.changes });
}

export async function installBatch(root, preparations, { update = false, persist = saveState, organizationId } = {}) {
  return withLock(root, async () => {
    const state = await readState(root);
    const names = preparations.map((p) => p.skill.name);
    if (new Set(names).size !== names.length) throw new CliError('duplicate_skill', '安装批次包含同名技能。');
    const actions = [];
    for (const prepared of preparations) {
      const name = prepared.skill.name;
      if (!SKILL_NAME.test(name || '') || name.length > 64 || !REPOSITORY.test(prepared.source.repo || '') || !/^[a-f0-9]{40}$/.test(prepared.source.commit || '') || typeof prepared.source.ref !== 'string' || !prepared.source.ref || !prepared.files.has('SKILL.md')) throw new CliError('invalid_preparation', '待安装技能的名称、来源或文件清单无效。');
      if (prepared.source.repositoryId !== undefined && !isRepositoryId(prepared.source.repositoryId)) throw new CliError('invalid_preparation', '待安装技能的 GitHub 仓库标识无效。');
      if (prepared.skill.subdirectory) safeRelative(prepared.skill.subdirectory);
      const previous = Object.hasOwn(state.installations, name) ? state.installations[name] : null;
      const expected = prepared.expectedInstallation;
      if (update && expected && (
        !previous || previous.commit !== expected.commit || previous.ref !== expected.ref ||
        previous.subdirectory !== expected.subdirectory || previous.installedAt !== expected.installedAt ||
        previous.repo.toLowerCase() !== expected.repo.toLowerCase() || previous.repositoryId !== expected.repositoryId
      )) {
        throw new CliError('installation_changed', '准备更新期间安装记录已变化，请重新检查。', { name });
      }
      const destination = path.join(root, name);
      if (previous) {
        await assertClean(root, previous);
        const sameSource = sameRepository(previous.repo, previous.repositoryId, prepared.source, organizationId) && previous.subdirectory === prepared.skill.subdirectory;
        if (!update) {
          if (sameSource && previous.commit === prepared.source.commit) continue;
          throw new CliError('already_installed', '此技能已受管理，请使用 update 更新；同名不同来源不会被替换。', { name });
        }
        if (!sameSource) throw new CliError('source_mismatch', '更新不能改变技能来源。');
        if (previous.commit === prepared.source.commit && previous.ref === prepared.source.ref) continue;
      } else {
        if (!isTrustedRepository(prepared.source.repo, prepared.source.ownerId, organizationId)) throw new CliError('outside_scope', '仓库来源不在 TechDou 已验证的账号范围。');
        if (await exists(destination)) throw new CliError('unmanaged_directory', '目标已有非 TechDou 管理的同名目录，已保留。请改用其他 --to 目录。', { path: destination });
      }
      actions.push({ prepared, previous, destination, stage: path.join(root, `.techdou-stage-${randomUUID()}`), backup: path.join(root, `.techdou-backup-${randomUUID()}`), movedOld: false, movedNew: false });
    }
    try {
      for (const action of actions) {
        await mkdir(action.stage);
        const hashes = Object.create(null);
        for (const [relative, content] of action.prepared.files) {
          safeRelative(relative);
          const file = path.join(action.stage, ...relative.split('/'));
          await mkdir(path.dirname(file), { recursive: true });
          await writeFile(file, content, { flag: 'wx', mode: /\.(?:sh|mjs)$/.test(relative) ? 0o755 : 0o644 });
          hashes[relative] = sha(content);
        }
        const { source, skill } = action.prepared;
        action.record = { name: skill.name, version: skill.version, repo: source.repo, ...(source.repositoryId !== undefined ? { repositoryId: source.repositoryId } : {}), ref: source.ref, commit: source.commit, subdirectory: skill.subdirectory, installedAt: new Date().toISOString(), files: hashes };
      }
      for (const action of actions) {
        if (action.previous) {
          await assertClean(root, action.previous);
          await rename(action.destination, action.backup); action.movedOld = true;
        } else if (await exists(action.destination)) throw new CliError('unmanaged_directory', '安装准备期间目标目录被创建，已停止。');
        await rename(action.stage, action.destination); action.movedNew = true;
        state.installations[action.record.name] = action.record;
      }
      if (actions.length) await persist(root, state);
    } catch (error) {
      for (const action of [...actions].reverse()) {
        if (action.movedNew) await rm(action.destination, { recursive: true, force: true });
        if (action.movedOld) await rename(action.backup, action.destination);
      }
      throw error;
    } finally {
      for (const action of actions) await rm(action.stage, { recursive: true, force: true });
    }
    const warnings = [];
    for (const action of actions) {
      if (action.movedOld) try { await rm(action.backup, { recursive: true, force: true }); } catch { warnings.push(`旧版本备份清理失败：${action.backup}`); }
    }
    return { root, installations: actions.map((a) => a.record), unchanged: names.filter((n) => !actions.some((a) => a.record.name === n)), warnings };
  });
}

export async function removeSkill(root, name) {
  if (!SKILL_NAME.test(name)) throw new CliError('invalid_name', '技能名无效。');
  return withLock(root, async () => {
    const state = await readState(root);
    const item = Object.hasOwn(state.installations, name) ? state.installations[name] : null;
    if (!item) throw new CliError('not_managed', '没有本工具管理的此技能；现有技能不会被删除。');
    await assertClean(root, item);
    const directory = path.join(root, name);
    const backup = path.join(root, `.techdou-remove-${randomUUID()}`);
    await rename(directory, backup);
    delete state.installations[name];
    try { await saveState(root, state); }
    catch (error) { await rename(backup, directory); throw error; }
    const warnings = [];
    try { await rm(backup, { recursive: true, force: true }); } catch { warnings.push(`卸载备份清理失败：${backup}`); }
    return { root, removed: name, warnings };
  });
}
