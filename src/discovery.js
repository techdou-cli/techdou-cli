import { CliError } from './errors.js';
import { parseSkill, excludedPath } from './skill.js';
import { safeRelative } from './archive.js';

export async function scanRepository(client, item, { rootOnly = false } = {}) {
  let tree;
  try { tree = await client.tree(item.full_name, item.default_branch, { recursive: !rootOnly }); }
  catch (error) {
    if (item.size === 0 && error instanceof CliError && error.code === 'github_http' && error.details.httpStatus === 409) return { skills: [], audit: 'index_or_project', warnings: [], treeSha: null };
    throw error;
  }
  const candidates = tree.tree.filter((entry) => {
    if (typeof entry?.path !== 'string') return false;
    if (rootOnly) return entry.path === 'SKILL.md';
    return entry.path.split('/').at(-1) === 'SKILL.md' && !excludedPath(entry.path.slice(0, -'SKILL.md'.length).replace(/\/$/, ''));
  });
  if (candidates.length > 100) throw new CliError('discovery_limit', '仓库含超过 100 个技能入口，请按仓库子目录安装。');
  const skills = [], warnings = [];
  const counts = new Map();
  for (const entry of candidates) { const key = entry.path.toLowerCase(); counts.set(key, (counts.get(key) || 0) + 1); }
  for (const entry of candidates.sort((a, b) => a.path.localeCompare(b.path))) {
    try {
      safeRelative(entry.path);
      const key = entry.path.toLowerCase();
      if (counts.get(key) > 1) throw new CliError('invalid_skill', '技能路径存在大小写冲突。');
      if (entry.type !== 'blob' || !['100644', '100755'].includes(entry.mode)) throw new CliError('invalid_skill', '技能入口必须为常规文件，不能使用链接或子模块。');
      if (!/^[a-f0-9]{40}$/.test(entry.sha || '') || !Number.isSafeInteger(entry.size) || entry.size < 0 || entry.size > 1024 * 1024) throw new CliError('invalid_skill', '技能入口缺少有效校验信息或超过 1 MiB。');
    } catch (error) {
      if (!(error instanceof CliError)) throw error;
      warnings.push({ repo: item.full_name, path: entry.path, error: error.code, message: error.message });
      continue;
    }
    // 按不可变 blob SHA 读正文，避免分支在扫描期间变化导致目录与正文不匹配。
    const content = await client.blob(item.full_name, entry.sha);
    let parsed;
    try { parsed = parseSkill(content); }
    catch (error) {
      if (!(error instanceof CliError)) throw error;
      warnings.push({ repo: item.full_name, path: entry.path, error: error.code, message: error.message });
      continue;
    }
    const directory = entry.path.slice(0, -'SKILL.md'.length).replace(/\/$/, '');
    const prefix = directory ? directory + '/' : '';
    const files = tree.tree.filter((file) => file?.type === 'blob' && typeof file.path === 'string' && file.path.startsWith(prefix)).map((file) => file.path.slice(prefix.length));
    const text = content.toString('utf8');
    const hints = [];
    if (files.some((file) => /\.(sh|ps1|bat|cmd)$/.test(file))) hints.push('platform_specific_scripts');
    if (files.some((file) => /(?:^|\/)(requirements[^/]*\.txt|pyproject\.toml|package\.json)$/.test(file))) hints.push('runtime_dependencies');
    if (/API[_ -]?KEY|TOKEN|密钥|凭据/i.test(text)) hints.push('credentials_may_be_required');
    if (/Apple Silicon|CUDA|NVIDIA|macOS arm64/i.test(text)) hints.push('backend_platform_requirements');
    if (files.some((file) => /(?:^|\/)\.?skill\.json$/.test(file))) hints.push('self_update_metadata');
    if (/\bdocs\//.test(text) && files.some((file) => file.startsWith('docs/'))) hints.push('runtime_docs_preserved');
    if (tree.tree.length > 15_000) hints.push('archive_limit');
    skills.push({ name: parsed.name, path: directory, version: parsed.version, warnings: hints });
  }
  const audit = skills.length ? warnings.length ? 'ready_with_warnings' : 'ready' : warnings.length ? 'invalid_skills' : 'index_or_project';
  return { skills, audit, warnings, treeSha: tree.sha };
}
