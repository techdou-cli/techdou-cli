import path from 'node:path';
import { CliError } from '../src/errors.js';
import { parseSkill } from '../src/skill.js';

export const BEGIN_SHOWCASE = '<!-- BEGIN AUTOMATIC SHOWCASE -->';
export const END_SHOWCASE = '<!-- END AUTOMATIC SHOWCASE -->';

const groups = [
  { key: 'models', en: 'AI Models & Delegation', zh: '模型调用与委派', topics: ['ai-models', 'model-gateway', 'delegation', 'multi-agent'], query: /delegat|model gateway|委派|模型网关/i },
  { key: 'research', en: 'Academic Research', zh: '学术研究', topics: ['academic', 'research', 'papers', 'scientific-visualization'], query: /paper[- ]|research|论文|科研|学术/i },
  { key: 'education', en: 'Education & Teaching', zh: '教育教学', topics: ['education', 'teaching', 'classroom'], query: /classroom|teaching|教学|课堂/i },
  { key: 'video', en: 'Video Generation', zh: '视频生成', topics: ['video', 'video-generation', 'video-editing', 'remotion'], query: /video|remotion|视频|剪辑/i },
  { key: 'image', en: 'Image & Visual', zh: '图像与视觉', topics: ['image', 'image-generation', 'illustration', 'design'], query: /image|illustrat|插画|配图|图像/i },
  { key: 'audio', en: 'Audio & Speech', zh: '音频语音', topics: ['audio', 'speech', 'tts', 'asr', 'transcription'], query: /audio|speech|\btts\b|transcrib|音频|语音|转录/i },
  { key: 'documents', en: 'Document & Publishing', zh: '文档与发布', topics: ['documentation', 'markdown', 'publishing', 'slides', 'docx'], query: /document|markdown|slides|docx|文档|排版/i },
  { key: 'development', en: 'Development Tools', zh: '开发工具', topics: ['developer-tools', 'frontend', 'debugging', 'cli', 'wsl'], query: /frontend|\bwsl\b|debugg|开发工具|调试/i },
  { key: 'integrations', en: 'Integrations', zh: '集成接入', topics: ['integration', 'integrations', 'webhooks', 'feishu'], query: /integration|webhook|feishu|接入|飞书/i },
  { key: 'storage', en: 'Storage & Infrastructure', zh: '存储与基础设施', topics: ['storage', 'object-storage', 's3', 'infrastructure'], query: /storage|object store|infrastructure|存储|基础设施/i },
  { key: 'other', en: 'Other Public Skills', zh: '其他公开技能', topics: ['other'] },
];
const primaryNames = ['readme.md', '.github/readme.md', 'docs/readme.md'];
const englishNames = ['readme.en.md', 'readme_en.md', 'readme.en-us.md', 'readme-english.md'];
const chineseNames = ['readme.zh-cn.md', 'readme.zh.md', 'readme_zh.md', 'readme_cn.md', 'readme.zh-hans.md'];
const standardCover = '.github/readme/techdou-show.webp';
const imagePath = /\.(?:avif|gif|jpe?g|png|svg|webp)$/i;
const coverName = /(?:^|[./_-])(?:cover|banner|hero|show|showcase)(?=[./_-]|$)/i;
const sha1 = /^[a-f0-9]{40}$/;

function regularFiles(tree) {
  const files = new Map();
  for (const entry of tree) {
    if (entry.type !== 'blob' || !['100644', '100755'].includes(entry.mode) || !sha1.test(entry.sha || '') ||
      !Number.isSafeInteger(entry.size) || entry.size <= 0 || typeof entry.path !== 'string') continue;
    const key = entry.path.toLowerCase();
    // Avoid guessing when paths differ only in case.
    files.set(key, files.has(key) ? null : entry);
  }
  return files;
}

function repoPath(value, readmePath) {
  const source = value.trim().replace(/^<(.+)>$/, '$1').split(/[?#]/, 1)[0];
  let decoded;
  try { decoded = decodeURIComponent(source); } catch { return null; }
  if (!decoded || /[:\\\x00-\x1f<>]/.test(decoded) || decoded.startsWith('/')) return null;
  const local = path.posix.normalize(path.posix.join(path.posix.dirname(readmePath), decoded));
  return local === '..' || local.startsWith('../') ? null : local;
}

function readmeOpening(text) {
  return text.replace(/<!--[\s\S]*?-->/g, '')
    .replace(/^ {0,3}([`~]{3,})[^\n]*\n[\s\S]*?^ {0,3}\1[^\n]*$/gm, '')
    .split(/^#{2,6}[ \t]/m, 1)[0].slice(0, 8000);
}

function primaryLanguage(opening, primary, zh, en) {
  const links = [...opening.matchAll(/\[([^\]\n]+)\]\(([^)\n]+)\)/g)];
  const nav = new Set();
  for (const [, label, url] of links) {
    const target = repoPath(url, primary.path)?.toLowerCase();
    if (target && target === en?.path.toLowerCase() && /^(?:English|EN)$/i.test(label.trim())) nav.add('zh');
    if (target && target === zh?.path.toLowerCase() && /^(?:简体中文|中文|ZH)$/i.test(label.trim())) nav.add('en');
  }
  if (nav.size === 1) return [...nav][0];
  const prose = opening.replace(/^\s*#.*$/gm, '').replace(/!\[[^\]]*]\([^)]*\)/g, '').replace(/\[[^\]]*]\([^)]*\)/g, '')
    .replace(/<[^>]*>/g, '').replace(/https?:\/\/\S+/g, '');
  const han = (prose.match(/\p{Script=Han}/gu) || []).length;
  const latin = (prose.match(/[A-Za-z]/g) || []).length;
  if (han >= 15 && han >= latin * 0.12) return 'zh';
  if (latin >= 30 && !/[\u3040-\u30ff\uac00-\ud7af]/u.test(prose)) return 'en';
  return null;
}

function readmeCover(opening, primary, files) {
  if (!primary) return null;
  const images = [...opening.matchAll(/!\[[^\]\n]*\]\(\s*(<[^>\n]+>|[^\s)]+)|<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi)];
  const candidates = images.map((match) => repoPath(match[1] || match[2], primary.path))
    .map((candidate) => candidate && files.get(candidate.toLowerCase()))
    .filter((file) => file && imagePath.test(file.path));
  return candidates.find((file) => coverName.test(file.path)) || candidates[0];
}

async function repositoryPresentation(client, project, live) {
  const tree = await client.tree(project.id, live.default_branch);
  const files = regularFiles(tree.tree);
  const skill = files.get('skill.md');
  if (skill?.path !== 'SKILL.md' || skill.size > 1024 * 1024) return null;
  if (tree.sha !== project.discovery.treeSha) {
    const body = await client.blob(project.id, skill.sha);
    try { parseSkill(body); }
    catch (error) {
      if (error instanceof CliError && error.code === 'invalid_skill') return null;
      throw error;
    }
  }
  const first = (names) => names.map((name) => files.get(name)).find(Boolean);
  const primary = first(primaryNames);
  const zh = first(chineseNames);
  const en = first(englishNames);
  const opening = primary && primary.size <= 1024 * 1024
    ? readmeOpening((await client.blob(project.id, primary.sha)).toString('utf8')) : '';
  const language = primary && primaryLanguage(opening, primary, zh, en);
  const cover = readmeCover(opening, primary, files) || files.get(standardCover);
  return {
    primary: primary?.path,
    zh: language === 'zh' ? primary.path : zh?.path,
    en: language === 'en' ? primary.path : en?.path,
    cover: cover && { path: cover.path, sha: cover.sha },
  };
}

export async function collectShowcase(client, eligible, publicById) {
  const pending = [...eligible.values()];
  const results = new Map();
  await Promise.all(Array.from({ length: Math.min(6, pending.length) }, async () => {
    for (let project = pending.shift(); project; project = pending.shift()) {
      const info = await repositoryPresentation(client, project, publicById.get(project.repositoryId));
      if (info) results.set(project.id.toLowerCase(), info);
    }
  }));
  return results;
}

function inferredGroup(project) {
  const topics = new Set((project.tags || []).map((item) => item.toLowerCase()));
  const name = project.id.split('/')[1];
  return groups.find((group) => group.topics.some((topic) => topics.has(topic))) ||
    groups.find((group) => group.query?.test(name)) ||
    groups.find((group) => group.query?.test(project.description || '')) || groups.at(-1);
}

function text(value) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

const encodePath = (value) => value.split('/').map(encodeURIComponent).join('/');

function galleryCell(project, presentation) {
  const repo = 'https://github.com/' + project.id;
  const name = text(project.id.split('/')[1]);
  const docs = (file) => `${repo}/blob/HEAD/${encodePath(file)}`;
  const zh = presentation.zh ? `<a href="${docs(presentation.zh)}">简体中文</a>` : '';
  const en = presentation.en ? `<a href="${docs(presentation.en)}">English</a>` : '';
  const neutral = !zh && !en && presentation.primary
    ? `<a href="${docs(presentation.primary)}">README</a>` : '';
  const links = [zh, en, neutral].filter(Boolean);
  const cover = presentation.cover;
  const image = cover ? `<a href="${repo}"><img src="https://raw.githubusercontent.com/${project.id}/HEAD/${encodePath(cover.path)}?v=${cover.sha.slice(0, 12)}" width="340" alt="${name} cover"></a><br>` : '';
  return `<td width="50%" valign="top">${image}<strong><a href="${repo}">${name}</a></strong>${links.length ? '<br>' + links.join(' · ') : ''}</td>`;
}

export function renderShowcase(readme, eligible, presentations, curatedGroups) {
  const start = readme.indexOf(BEGIN_SHOWCASE);
  const end = readme.indexOf(END_SHOWCASE);
  if (start === -1 || end <= start || readme.indexOf(BEGIN_SHOWCASE, start + BEGIN_SHOWCASE.length) !== -1 ||
    readme.indexOf(END_SHOWCASE, end + END_SHOWCASE.length) !== -1) throw new Error('Expected one managed showcase block.');
  const sections = new Map(groups.map((group) => [group.key, []]));
  for (const [id, project] of [...eligible].sort(([a], [b]) => a.localeCompare(b))) {
    const presentation = presentations.get(id);
    if (!presentation) continue;
    const curated = curatedGroups.get(id);
    const group = groups.find((section) => section.zh === curated) || inferredGroup(project);
    sections.get(group.key).push(galleryCell(project, presentation));
  }
  const active = groups.filter((group) => sections.get(group.key).length);
  const lines = [BEGIN_SHOWCASE, '', active.map((group) => `[${group.zh}](#showcase-${group.key})`).join(' · '), ''];
  for (const group of active) {
    lines.push(`<a id="showcase-${group.key}"></a>`, `### ${group.en} | ${group.zh}`, '', '<table>');
    const cards = sections.get(group.key);
    for (let i = 0; i < cards.length; i += 2) lines.push('<tr>', ...cards.slice(i, i + 2), '</tr>');
    lines.push('</table>', '');
  }
  lines.push(END_SHOWCASE);
  return readme.slice(0, start) + lines.join('\n') + readme.slice(end + END_SHOWCASE.length);
}
