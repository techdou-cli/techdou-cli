import { CliError } from './errors.js';
import { createHash } from 'node:crypto';

export const REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;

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
  constructor({ fetchImpl = globalThis.fetch, token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN } = {}) {
    this.fetch = fetchImpl;
    this.token = token;
    if (token && /[\r\n\0]/.test(token)) throw new CliError('invalid_token', 'GitHub 环境令牌格式无效。');
  }

  async request(url, { binary = false, limit = 64 * 1024 * 1024 } = {}) {
    const headers = { 'User-Agent': 'techdou-cli', Accept: binary ? 'application/octet-stream' : 'application/vnd.github+json' };
    if (this.token && new URL(url).hostname === 'api.github.com') headers.Authorization = `Bearer ${this.token}`;
    let response;
    try { response = await this.fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(binary ? 120_000 : 30_000) }); }
    catch { throw new CliError('network', '无法连接 GitHub，请检查网络后重试。'); }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      if (response.status === 403 || response.status === 429) throw new CliError('github_rate_limit', 'GitHub 请求被限制。可稍后重试，或通过 GH_TOKEN / GITHUB_TOKEN 提供访问权限。', { httpStatus: response.status, resetAt: response.headers.get('x-ratelimit-reset') });
      if (response.status === 404) throw new CliError('not_found', '仓库、分支或提交不存在，或该仓库无法公开访问。', { httpStatus: 404 });
      throw new CliError('github_http', `GitHub 返回 HTTP ${response.status}。`, { httpStatus: response.status });
    }
    if (Number(response.headers.get('content-length')) > limit) {
      await response.body?.cancel().catch(() => {});
      throw new CliError('download_limit', '下载内容超过允许大小。');
    }
    const chunks = [];
    let length = 0;
    try {
      for await (const chunk of response.body) {
        length += chunk.length;
        if (length > limit) throw new CliError('download_limit', '下载内容超过允许大小。');
        chunks.push(chunk);
      }
    } catch (error) {
      if (error instanceof CliError) throw error;
      throw new CliError('network', '下载中断，请重试；已安装文件不会被改变。');
    }
    const buffer = Buffer.concat(chunks);
    if (binary) return buffer;
    try { return JSON.parse(buffer.toString('utf8')); }
    catch { throw new CliError('invalid_response', 'GitHub 返回了无法解析的数据。'); }
  }

  api(route) { return this.request(`https://api.github.com${route}`, { limit: 16 * 1024 * 1024 }); }

  async resolve(repo, ref) {
    if (!REPOSITORY.test(repo)) throw new CliError('invalid_source', '仓库名称无效。');
    const metadata = await this.api(`/repos/${repo}`);
    if (!metadata || !REPOSITORY.test(metadata.full_name || '')) throw new CliError('invalid_response', 'GitHub 仓库标识无效。');
    if (metadata.private === true) throw new CliError('private_source', 'TechDou CLI 交付公开技能，不支持私有仓库安装。');
    const selected = ref || metadata.default_branch;
    if (typeof selected !== 'string' || !selected || /[\x00-\x1f]/.test(selected)) throw new CliError('invalid_ref', '分支或提交无效。');
    const commit = await this.api(`/repos/${repo}/commits/${encodeURIComponent(selected)}`);
    if (!/^[a-f0-9]{40}$/.test(commit.sha || '')) throw new CliError('invalid_response', 'GitHub 提交标识无效。');
    return { repo: metadata.full_name, ref: selected, commit: commit.sha, archived: metadata.archived, url: metadata.html_url };
  }

  async archive(repo, commit) {
    if (!REPOSITORY.test(repo) || !/^[a-f0-9]{40}$/.test(commit)) throw new CliError('invalid_source', '下载来源无效。');
    return this.request(`https://codeload.github.com/${repo}/tar.gz/${commit}`, { binary: true });
  }

  async repositories(owner) {
    const items = [];
    for (let page = 1; page <= 10; page++) {
      const part = await this.api(`/users/${owner}/repos?per_page=100&page=${page}`);
      if (!Array.isArray(part)) throw new CliError('invalid_response', 'GitHub 项目列表无效。');
      items.push(...part);
      if (part.length < 100) return items;
    }
    throw new CliError('catalog_limit', '仓库列表超过自动同步上限。');
  }

  async tree(repo, ref) {
    if (!REPOSITORY.test(repo) || typeof ref !== 'string' || !ref || /[\x00-\x1f]/.test(ref)) throw new CliError('invalid_source', '扫描来源无效。');
    const result = await this.api(`/repos/${repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`);
    if (!result || !Array.isArray(result.tree) || !/^[a-f0-9]{40}$/.test(result.sha || '') || typeof result.truncated !== 'boolean') throw new CliError('invalid_response', 'GitHub 文件树数据无效。');
    if (result.truncated) throw new CliError('incomplete_tree', 'GitHub 文件树被截断，不能确认全部技能；保留原目录，稍后重试或直接按仓库安装。');
    return result;
  }

  async blob(repo, sha) {
    if (!REPOSITORY.test(repo) || !/^[a-f0-9]{40}$/.test(sha)) throw new CliError('invalid_source', '技能文件来源无效。');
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
