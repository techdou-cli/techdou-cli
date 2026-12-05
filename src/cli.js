import { readFile, readdir } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { CliError, redact } from './errors.js';
import { GitHubClient } from './github.js';
import { loadCatalog, filterProjects, resolveProject, refreshCatalog } from './catalog.js';
import { targetRoot, removeSkill, assertNoLinks } from './store.js';
import { install, status, update } from './manager.js';
import { PERSONAL_OWNER, ORGANIZATION_OWNER, ORGANIZATION_ID, isRepositoryId } from './repositories.js';

const warningLabels = { platform_specific_scripts: '含平台专用脚本', runtime_dependencies: '需另配运行依赖', credentials_may_be_required: '可能需要 API 密钥或登录', backend_platform_requirements: '部分后端有硬件或系统要求', self_update_metadata: '上游带自己的更新元数据', runtime_docs_preserved: '保留技能引用的 docs 运行资料', archive_limit: '仓库超出安装归档条目上限，请查看源码结构' };
const sourceOwners = isRepositoryId(ORGANIZATION_ID) ? `${PERSONAL_OWNER} 或 ${ORGANIZATION_OWNER}` : PERSONAL_OWNER;
const help = `TechDou — techdou 开源 Agent Skill 管理与维护（Node.js 22+）
techdou list [关键词]                             列出技能
techdou search <关键词>                           搜索技能
techdou info <技能名|owner/仓库名>                   查看来源、技能路径和依赖提示
techdou install <来源> [--skill 名称|--all]          安装技能
techdou status [技能名]                            查看受管安装与本地修改
techdou update [技能名] [--check] [--ref 版本]        检查或更新技能
techdou remove <技能名> --yes                       卸载受管技能
techdou catalog refresh                           刷新清单、发现符合规则的新技能
techdou doctor                                    检查本机环境和目标目录
techdou help / --version                           帮助与版本
通用选项：--json 输出 JSON；--to agents|claude|codex|cursor|workbuddy|opencode|目录
默认安装到用户 .agents/skills；Codex 尊重 CODEX_HOME。
install 支持 --ref 分支|标签|提交、--path 仓库子目录，来源可为 ${sourceOwners} 的 GitHub URL。
多技能仓库需 --skill 或 --all；skills <命令> 是对应顶层命令的别名。
自动发现的仓库须属于上述账号、公开可见、非 fork、带 agent-skill topic，
且通过 SKILL.md 验证后才进入技能列表。刷新由用户手动执行。
已有非本工具管理的技能不会被覆盖；不执行技能脚本或安装依赖。
GitHub 限流时可显式设置 GH_TOKEN/GITHUB_TOKEN，令牌不会写入管理记录。
刷新失败保留已知技能并报告未完成项，再次 refresh 继续。`;

export function parseArgs(argv) {
  const options = { json: false, yes: false, all: false, check: false, to: 'agents' };
  const positions = [], seen = new Set();
  const boolean = new Set(['json', 'yes', 'all', 'check']);
  const value = new Set(['to', 'skill', 'ref', 'path']);
  for (let i = 0; i < argv.length; i++) {
    const argument = argv[i];
    if (argument === '--help' || argument === '-h') return { command: 'help', json: argv.includes('--json') };
    if (argument === '--version') {
      if (argv.some((arg) => !['--version', '--json'].includes(arg))) throw new CliError('usage', '--version 不能与其他命令混用。');
      return { command: 'version', json: argv.includes('--json') };
    }
    if (!argument.startsWith('-')) { positions.push(argument); continue; }
    const match = /^--([a-z]+)(?:=(.*))?$/.exec(argument);
    if (!match || !boolean.has(match[1]) && !value.has(match[1])) throw new CliError('usage', `未知参数：${argument}`);
    const key = match[1];
    if (seen.has(key)) throw new CliError('usage', `参数重复：--${key}`);
    seen.add(key);
    if (boolean.has(key)) {
      if (match[2] !== undefined) throw new CliError('usage', `--${key} 不接收值。`);
      options[key] = true;
    } else {
      const next = match[2] ?? argv[++i];
      if (!next || next.startsWith('-') || /[\x00-\x1f]/.test(next)) throw new CliError('usage', `--${key} 缺少有效值。`);
      options[key] = next;
    }
  }
  if (positions[0] === 'skills') positions.shift();
  if (positions[0] === 'catalog') {
    positions.shift();
    options.command = `catalog ${positions.shift() || ''}`;
  } else options.command = positions.shift() || 'help';
  const commands = ['help', 'version', 'list', 'search', 'info', 'install', 'status', 'update', 'remove', 'doctor', 'catalog refresh'];
  if (!commands.includes(options.command)) throw new CliError('usage', '未知命令。运行 techdou help 查看用法。');
  const many = ['list', 'search'].includes(options.command);
  if (!many && positions.length > 1 || ['help', 'version', 'doctor', 'catalog refresh'].includes(options.command) && positions.length) throw new CliError('usage', '命令参数过多。');
  options.name = many ? positions.join(' ') : positions[0];
  if (['search', 'info', 'install', 'remove'].includes(options.command) && !options.name) throw new CliError('usage', '此命令需要指定名称或来源。');
  const allowed = { to: ['install', 'status', 'update', 'remove', 'doctor'], yes: ['remove'], all: ['install'], skill: ['install'], path: ['install'], ref: ['install', 'update'], check: ['update'] };
  for (const key of seen) if (allowed[key] && !allowed[key].includes(options.command)) throw new CliError('usage', `--${key} 不适用于此命令。`);
  if (options.skill && options.all) throw new CliError('usage', '--skill 和 --all 不能同时使用。');
  return options;
}

async function confirmRemove(options, input = process.stdin, output = process.stdout) {
  if (options.yes) return;
  if (options.json || !input.isTTY || !output.isTTY) throw new CliError('confirmation_required', '卸载需要明确确认，请检查目标后添加 --yes。');
  const reader = createInterface({ input, output });
  try {
    const answer = await reader.question(`卸载 ${options.name}？[y/N] `);
    if (!/^(y|yes|是)$/i.test(answer.trim())) throw new CliError('cancelled', '已取消卸载。');
  } finally { reader.close(); }
}

async function doctor(root) {
  const checks = [{ name: 'node', ok: Number(process.versions.node.split('.')[0]) >= 22, detail: process.version }];
  try { await assertNoLinks(root); checks.push({ name: 'target', ok: true, detail: root }); }
  catch (error) { checks.push({ name: 'target', ok: false, detail: error.message }); }
  let leftovers = [];
  try { leftovers = (await readdir(root)).filter((file) => /^\.techdou-(?:stage|backup|remove)-|^\.techdou\.lock$/.test(file)); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  checks.push({ name: 'pending_operations', ok: !leftovers.length, detail: leftovers.length ? '存在锁或残留备份，请确认无运行进程后检查，工具不会自动删除。' : '无残留锁和事务目录。' });
  return { root, checks, leftovers };
}

function projectSummary(p) {
  return { id: p.id, description: p.description, url: p.url, category: p.category, skills: p.skills, archived: p.archived, legacy: p.legacy || false, license: p.license, audit: p.audit, ...(p.discovery ? { discovery: p.discovery } : {}) };
}

function updateCheck(item) {
  if (!item.sourceVerified) return `${item.name}：旧安装来源未验证 [${item.integrity}]\n  当前解析到 ${item.resolvedRepo}（GitHub ID ${item.resolvedRepositoryId}）`;
  return `${item.name}：${item.updateAvailable ? '可更新' : '当前提交已是最新'} [${item.integrity}]`;
}

function human(command, result) {
  if (command === 'help') return result.usage;
  if (command === 'version') return `techdou ${result.version}`;
  if (result.projects && Array.isArray(result.projects)) return result.projects.map((p) => `${p.id}${p.skills.length ? ' [' + p.skills.map((s) => s.name).join(', ') + ']' : ''}${p.legacy ? ' [旧版来源]' : ''}\n  ${p.description || ''}`).join('\n') || '没有匹配的技能。';
  if (command.endsWith('info') || command === 'info') {
    const p = result.project;
    return `${p.id}\n${p.description}\n${p.url}\n${p.skills.length ? p.skills.map((s) => `技能：${s.name}；路径：${s.path || '仓库根目录'}；提示：${s.warnings.map((w) => warningLabels[w] || w).join('，') || '未发现结构警告'}`).join('\n') : '此仓库尚无通过验证的技能入口；请检查上游 SKILL.md 或刷新目录。'}\n${p.legacy ? '这是旧版 fork；同名技能优先使用独立仓库。\n' : ''}许可：${p.license || '未识别，请查看仓库许可'}；审查：${p.audit}`;
  }
  if (command === 'catalog refresh') return [`目录已${result.partial ? '部分' : ''}刷新：${result.projects} 个受管候选仓库，${result.skillRepositories} 个技能仓库，${result.skills} 个技能入口。`, `本次扫描 ${result.scanned}，沿用 ${result.reused}，失败 ${result.failed}，待扫描 ${result.pending}。`, ...result.warnings.slice(0, 10).map((w) => `${w.repo}${w.path ? '/' + w.path : ''}：${w.message}`), result.warnings.length > 10 ? `另有 ${result.warnings.length - 10} 条提示，使用 --json 查看。` : '', result.partial ? '保留已知技能；处理提示或稍后再次运行 catalog refresh，继续未完成扫描。' : '', result.path].filter(Boolean).join('\n');
  if (command === 'remove') return `已卸载 ${result.removed}：${result.root}\n${result.warnings.join('\n')}`.trim();
  if (command === 'doctor') return result.checks.map((c) => `${c.ok ? 'OK' : '注意'} ${c.name}：${c.detail}`).join('\n');
  if (command === 'status') return `技能目录：${result.root}\n` + (result.installations.map((i) => `${i.name} ${i.version || i.commit.slice(0, 12)} [${i.integrity}]\n  ${i.repo}@${i.ref} ${i.commit.slice(0, 12)}\n  ${i.path}${i.changes.length ? '\n  改动：' + i.changes.join(', ') : ''}`).join('\n') || '没有本工具管理的安装；其他技能保持原样。');
  if (command === 'update') return [`技能目录：${result.root}`, result.checkedOnly ? result.checks.map(updateCheck).join('\n') : [...result.installations.map((i) => `已更新 ${i.name}：${i.commit.slice(0, 12)}`), ...result.unchanged.map((n) => `${n}：无需更新`)].join('\n'), ...result.warnings, result.checks.length ? '' : '没有本工具管理的安装。'].filter(Boolean).join('\n');
  if (command === 'install') return [`技能目录：${result.root}`, ...result.installations.map((i) => `已安装 ${i.name} ${i.version || i.commit.slice(0, 12)} (${Object.keys(i.files).length} 个文件)`), ...result.unchanged.map((n) => `${n}：已安装相同提交`), ...result.warnings, result.next].join('\n');
  return JSON.stringify(result, null, 2);
}

export async function run(argv, runtime = {}) {
  const stdout = runtime.stdout || process.stdout;
  const stderr = runtime.stderr || process.stderr;
  let options;
  try {
    options = parseArgs(argv);
    if (Number(process.versions.node.split('.')[0]) < 22) throw new CliError('node_version', '需要 Node.js 22 或以上版本。');
    const root = targetRoot(options.to, runtime.env || process.env, runtime.home);
    let result;
    if (options.command === 'help') result = { usage: help };
    else if (options.command === 'version') result = { version: JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version };
    else if (options.command === 'status') result = await status(root, options.name);
    else if (options.command === 'remove') { await confirmRemove(options, runtime.stdin, stdout); result = await removeSkill(root, options.name); }
    else if (options.command === 'doctor') result = await doctor(root);
    else {
      const getClient = () => runtime.client || new GitHubClient({ token: (runtime.env || process.env).GH_TOKEN || (runtime.env || process.env).GITHUB_TOKEN });
      if (options.command === 'update') result = await update(getClient(), root, { name: options.name, check: options.check, ref: options.ref });
      else if (options.command === 'catalog refresh') result = await refreshCatalog(getClient(), runtime.configDirectory);
      else {
        const organizationId = runtime.client?.organizationId;
        const catalog = await loadCatalog(runtime.configDirectory, undefined, organizationId);
        if (['list', 'search'].includes(options.command)) result = { generatedAt: catalog.generatedAt, projects: filterProjects(catalog, { query: options.name }).map(projectSummary) };
        else {
          const project = resolveProject(catalog, options.name, organizationId);
          if (options.command === 'install') result = await install(getClient(), root, project, options);
          else result = { project: projectSummary(project) };
        }
      }
    }
    stdout.write(redact(options.json ? JSON.stringify({ ok: true, command: options.command, ...result }) : human(options.command, result), runtime.env || process.env) + '\n');
    return 0;
  } catch (error) {
    const known = error instanceof CliError;
    const failure = { ok: false, command: options?.command || 'unknown', error: known ? error.code : 'operation_failed', message: known ? error.message : '操作失败，请检查目录权限与可用磁盘空间。', ...(known ? error.details : {}) };
    if (options?.json || argv.includes('--json')) stdout.write(redact(JSON.stringify(failure), runtime.env || process.env) + '\n');
    else stderr.write(redact(`错误：${failure.message}${failure.choices ? '\n候选：' + JSON.stringify(failure.choices) : ''}${failure.path ? '\n路径：' + failure.path : ''}`, runtime.env || process.env) + '\n');
    return known && error.code === 'usage' ? 2 : 1;
  }
}
