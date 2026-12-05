import { CliError } from './errors.js';
import { createHash } from 'node:crypto';
import { REPOSITORY, PERSONAL_OWNER, ORGANIZATION_OWNER, ORGANIZATION_ID, repositoryOwner, isAllowedRepository, isPublicRepository, isRepositoryId, legacyRepositoryId } from './repositories.js';

const API_ORIGIN = 'https://api.github.com';
const API_LIMIT = 16 * 1024 * 1024;

async function readResponse(response, limit) {
  if (Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel().catch(() => {});
    throw new CliError('download_limit', '下载内容超过允许大小。');
  }
  const chunks = [];
  let length = 0;
  try {
    for await (const chunk of response.body || []) {
      length += chunk.length;
      if (length > limit) throw new CliError('download_limit', '下载内容超过允许大小。');
      chunks.push(chunk);
    }
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError('network', '下载中断，请重试；已安装文件不会被改变。');
  }
  return Buffer.concat(chunks);
}

async function rateLimited(response) {
  if (response.status === 429) return true;
  if (response.status !== 403) return false;
  if (response.headers.get('x-ratelimit-remaining') === '0' || response.headers.has('retry-after')) return true;
  try {
    const { message } = JSON.parse((await readResponse(response, 16 * 1024)).toString('utf8'));
    return typeof message === 'string' && /\brate limit\b/i.test(message);
  } catch { return false; }
}

function repositoryRedirect(location, url) {
  if (!location) return null;
  let target;
  try { target = new URL(location, url); }
  catch { return null; }
  const match = /^\/repositories\/([1-9]\d*)$/.exec(target.pathname);
  const id = Number(match?.[1]);
  return isRepositoryId(id) && target.href === `${API_ORIGIN}/repositories/${id}` ? { url: target.href, id } : null;
}

export function parseSource(value) {
  if (REPOSITORY.test(value)) return { repo: value };
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.username || url.password || url.port || url.search || url.hash) {
    throw new CliError('invalid_source', '只支持不含凭据的 HTTPS GitHub 仓库或 tree 子目录链接。');
  }
  let parts;
  try { parts = url.pathname.replace(/\/$/, '').split('/').slice(1).map(decodeURIComponent); }
  catch { throw new CliError('invalid_source', 'GitHub 地址包含无效编码。'); }
  const repo = `${parts[0]}/${(parts[1] || '').replace(/\.git$/, '')}`;
  if (!REPOSITORY.test(repo)) throw new CliError('invalid_source', 'GitHub 仓库地址无效。');
  if (parts.length === 2) return { repo };
  if (parts[2] !== 'tree' || !parts[3]) throw new CliError('invalid_source', '请使用仓库首页或 tree 子目录 URL。');
  return { repo, ref: parts[3], path: parts.slice(4).join('/') };
}

export class GitHubClient {
  constructor({ fetchImpl = globalThis.fetch, token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN, organizationId = ORGANIZATION_ID } = {}) {
    this.fetch = fetchImpl;
    this.token = token;
    this.organizationId = organizationId;
    if (organizationId !== null && !isRepositoryId(organizationId)) throw new CliError('invalid_organization', 'GitHub 组织绑定必须使用有效的数字 ID。');
    if (token && /[\r\n\0]/.test(token)) throw new CliError('invalid_token', 'GitHub 环境令牌格式无效。');
  }

  assertRepositoryScope(repo) {
    if (!isAllowedRepository(repo, this.organizationId)) throw new CliError('outside_scope', '仓库来源不在 TechDou 已验证的账号范围。');
  }

  assertOrganization(owner) {
    if (!isRepositoryId(this.organizationId) || owner?.id !== this.organizationId || typeof owner.login !== 'string' || owner.login.toLowerCase() !== ORGANIZATION_OWNER) {
      throw new CliError('organization_mismatch', 'GitHub 组织身份与 TechDou 的绑定不符。');
    }
  }

  async request(url, { binary = false, limit = 64 * 1024 * 1024, repositoryMetadata = false } = {}) {
    const headers = { 'User-Agent': 'techdou-cli', Accept: binary ? 'application/octet-stream' : 'application/vnd.github+json' };
    if (this.token && new URL(url).origin === API_ORIGIN) headers.Authorization = `Bearer ${this.token}`;
    const signal = AbortSignal.timeout(binary ? 120_000 : 30_000);
    const send = async (target, redirect) => {
      try { return await this.fetch(target, { headers, redirect, signal }); }
      catch { throw new CliError('network', '无法连接 GitHub，请检查网络后重试。'); }
    };
    let response = await send(url, repositoryMetadata ? 'manual' : 'error');
    let relocatedId;
    if (repositoryMetadata && response.status === 301) {
      const target = repositoryRedirect(response.headers.get('location'), url);
      await response.body?.cancel().catch(() => {});
      if (!target) throw new CliError('source_mismatch', 'GitHub 仓库迁移地址无法验证。');
      response = await send(target.url, 'error');
      relocatedId = target.id;
    }
    if (!response.ok) {
      const limited = await rateLimited(response);
      await response.body?.cancel().catch(() => {});
      if (limited) throw new CliError('github_rate_limit', 'GitHub 请求被限制。可稍后重试，或通过 GH_TOKEN / GITHUB_TOKEN 提供访问权限。', { httpStatus: response.status, resetAt: response.headers.get('x-ratelimit-reset') });
      if (response.status === 404) throw new CliError('not_found', '仓库、分支或提交不存在，或该仓库无法公开访问。', { httpStatus: 404 });
      throw new CliError('github_http', `GitHub 返回 HTTP ${response.status}。`, { httpStatus: response.status });
    }
    const buffer = await readResponse(response, limit);
    if (binary) return buffer;
    let data;
    try { data = JSON.parse(buffer.toString('utf8')); }
    catch { throw new CliError('invalid_response', 'GitHub 返回了无法解析的数据。'); }
    return repositoryMetadata ? { data, relocatedId } : data;
  }

  api(route) { return this.request(`${API_ORIGIN}${route}`, { limit: API_LIMIT }); }

  async resolve(repo, ref, { repositoryId } = {}) {
    if (!REPOSITORY.test(repo)) throw new CliError('invalid_source', '仓库名称无效。');
    this.assertRepositoryScope(repo);
    const legacyId = legacyRepositoryId(repo);
    if (legacyId !== undefined && repositoryId !== undefined && repositoryId !== legacyId) throw new CliError('source_mismatch', '已记录的 ID 与原始仓库的迁移清单不符。');
    const expected = repositoryId ?? legacyId;
    if (expected !== undefined && !isRepositoryId(expected)) throw new CliError('source_mismatch', '已记录的 GitHub 仓库标识无效。');
    const { data: metadata, relocatedId } = expected === undefined
      ? await this.request(`${API_ORIGIN}/repos/${repo}`, { limit: API_LIMIT, repositoryMetadata: true })
      : { data: await this.api(`/repositories/${expected}`) };
    if (!metadata || !REPOSITORY.test(metadata.full_name || '')) throw new CliError('invalid_response', 'GitHub 仓库标识无效。');
    this.assertRepositoryScope(metadata.full_name);
    const organization = repositoryOwner(metadata.full_name) === ORGANIZATION_OWNER;
    if (organization) this.assertOrganization(metadata.owner);
    if (!isPublicRepository(metadata)) throw new CliError('private_source', 'TechDou CLI 交付公开技能，仓库需要公开可见。');
    if (!isRepositoryId(metadata.id)) throw new CliError('invalid_response', 'GitHub 仓库缺少有效的 ID。');
    const relocated = repo.toLowerCase() !== metadata.full_name.toLowerCase();
    const verified = expected ?? relocatedId;
    if ((verified !== undefined && metadata.id !== verified) || (relocated && verified === undefined)) throw new CliError('source_mismatch', '无法验证迁移前后的 GitHub 仓库为同一来源。');
    const selected = ref || metadata.default_branch;
    if (typeof selected !== 'string' || !selected || /[\x00-\x1f]/.test(selected)) throw new CliError('invalid_ref', '分支或提交无效。');
    const commit = await this.api(`/repos/${metadata.full_name}/commits/${encodeURIComponent(selected)}`);
    if (!/^[a-f0-9]{40}$/.test(commit?.sha || '')) throw new CliError('invalid_response', 'GitHub 提交标识无效。');
    return { repo: metadata.full_name, repositoryId: metadata.id, ...(organization ? { ownerId: metadata.owner.id } : {}), ref: selected, commit: commit.sha, archived: metadata.archived, url: metadata.html_url, ...(relocated ? { relocatedFrom: repo } : {}) };
  }

  async archive(repo, commit) {
    if (!REPOSITORY.test(repo) || !/^[a-f0-9]{40}$/.test(commit)) throw new CliError('invalid_source', '下载来源无效。');
    this.assertRepositoryScope(repo);
    return this.request(`https://codeload.github.com/${repo}/tar.gz/${commit}`, { binary: true });
  }

  async repositories(owner) {
    const organization = owner === ORGANIZATION_OWNER;
    if (!organization && owner !== PERSONAL_OWNER) throw new CliError('outside_scope', '目录只同步 TechDou 支持的 GitHub 账号。');
    if (organization) {
      if (!isRepositoryId(this.organizationId)) throw new CliError('outside_scope', 'TechDou 尚未绑定 GitHub 组织。');
      this.assertOrganization(await this.api(`/orgs/${owner}`));
    }
    const route = organization ? `/orgs/${owner}/repos?type=public` : `/users/${owner}/repos?type=owner`;
    const items = [];
    for (let page = 1; page <= 10; page++) {
      const part = await this.api(`${route}&per_page=100&page=${page}`);
      if (!Array.isArray(part)) throw new CliError('invalid_response', 'GitHub 项目列表无效。');
      if (organization) {
        for (const item of part) {
          this.assertOrganization(item?.owner);
          if (!isAllowedRepository(item.full_name, this.organizationId) || repositoryOwner(item.full_name) !== owner) throw new CliError('organization_mismatch', 'GitHub 组织列表返回了其他账号的仓库。');
        }
      }
      items.push(...part);
      if (part.length < 100) return items;
    }
    throw new CliError('catalog_limit', '仓库列表超过自动同步上限。');
  }

  async tree(repo, ref, { recursive = true } = {}) {
    if (!REPOSITORY.test(repo) || typeof ref !== 'string' || !ref || /[\x00-\x1f]/.test(ref)) throw new CliError('invalid_source', '扫描来源无效。');
    this.assertRepositoryScope(repo);
    const result = await this.api(`/repos/${repo}/git/trees/${encodeURIComponent(ref)}${recursive ? '?recursive=1' : ''}`);
    if (!result || !Array.isArray(result.tree) || !/^[a-f0-9]{40}$/.test(result.sha || '') || typeof result.truncated !== 'boolean') throw new CliError('invalid_response', 'GitHub 文件树数据无效。');
    if (result.truncated) throw new CliError('incomplete_tree', 'GitHub 文件树被截断，不能确认全部技能；保留原目录，稍后重试或直接按仓库安装。');
    return result;
  }

  async blob(repo, sha) {
    if (!REPOSITORY.test(repo) || !/^[a-f0-9]{40}$/.test(sha)) throw new CliError('invalid_source', '技能文件来源无效。');
    this.assertRepositoryScope(repo);
    const result = await this.api(`/repos/${repo}/git/blobs/${sha}`);
    if (!result || result.sha !== sha || result.encoding !== 'base64' || typeof result.content !== 'string' || !Number.isSafeInteger(result.size) || result.size < 0 || result.size > 1024 * 1024) throw new CliError('invalid_response', '技能文件数据无效或超过 1 MiB 扫描上限。');
    const encoded = result.content.replace(/[\r\n]/g, '');
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) throw new CliError('invalid_response', '技能文件编码无效。');
    const content = Buffer.from(encoded, 'base64');
    const actual = createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex');
    if (content.length !== result.size || actual !== sha) throw new CliError('invalid_response', '技能文件大小或 Git 校验不一致。');
    return content;
  }
}
