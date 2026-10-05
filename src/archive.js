import { gunzipSync } from 'node:zlib';
import { CliError } from './errors.js';

const invalid = () => new CliError('unsafe_archive', '归档文件损坏或包含不安全路径、链接、重复文件或不兼容 Windows 的文件名。');
const text = (buffer) => buffer.toString('utf8').split('\0')[0];

export function safeRelative(value) {
  if (typeof value !== 'string' || !value || value.length > 1024 || value.includes('\\') || value.startsWith('/') || /[\x00-\x1f\x7f]/.test(value)) throw invalid();
  const parts = value.replace(/\/$/, '').split('/');
  if (parts.some((part) => !part || part === '.' || part === '..' || /[<>:"|?*]|[. ]$/.test(part) || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part))) throw invalid();
  return parts.join('/');
}

function number(buffer) {
  if (buffer[0] & 0x80) throw invalid();
  const value = text(buffer).trim();
  if (!/^[0-7]*$/.test(value)) throw invalid();
  return value ? parseInt(value, 8) : 0;
}

function pax(buffer) {
  const result = Object.create(null);
  for (let offset = 0; offset < buffer.length;) {
    const space = buffer.indexOf(32, offset);
    if (space < 0) throw invalid();
    const digits = buffer.subarray(offset, space).toString();
    if (!/^[1-9][0-9]*$/.test(digits)) throw invalid();
    const length = Number(digits);
    if (length <= space - offset + 2 || offset + length > buffer.length || buffer[offset + length - 1] !== 10) throw invalid();
    const pair = buffer.subarray(space + 1, offset + length - 1).toString('utf8');
    const equal = pair.indexOf('=');
    if (equal < 1) throw invalid();
    const key = pair.slice(0, equal);
    if (['linkpath', 'GNU.sparse.map', 'GNU.sparse.size', 'SCHILY.filetype'].includes(key)) throw invalid();
    result[key] = pair.slice(equal + 1);
    offset += length;
  }
  return result;
}

export function readArchive(compressed, { maxBytes = 256 * 1024 * 1024, maxFiles = 15_000 } = {}) {
  let data;
  try { data = gunzipSync(compressed, { maxOutputLength: maxBytes }); } catch { throw invalid(); }
  const files = new Map();
  const entries = new Map();
  let offset = 0, extended = {}, longName = null, root = null, ended = false, count = 0;
  while (offset + 512 <= data.length) {
    const header = data.subarray(offset, offset + 512);
    offset += 512;
    if (header.every((byte) => byte === 0)) { ended = true; break; }
    let checksum = 0;
    for (let i = 0; i < 512; i++) checksum += i >= 148 && i < 156 ? 32 : header[i];
    if (number(header.subarray(148, 156)) !== checksum) throw invalid();
    const size = number(header.subarray(124, 136));
    if (!Number.isSafeInteger(size) || size > maxBytes || offset + size > data.length) throw invalid();
    const content = data.subarray(offset, offset + size);
    offset += Math.ceil(size / 512) * 512;
    if (offset > data.length) throw invalid();
    const type = String.fromCharCode(header[156] || 48);
    if (type === 'x' || type === 'g') {
      if (size > 1024 * 1024) throw invalid();
      const fields = pax(content);
      if (type === 'g' && fields.path) throw invalid();
      if (type === 'x') extended = fields;
      continue;
    }
    if (type === 'L') {
      if (size > 2048) throw invalid();
      longName = text(content); continue;
    }
    if (!['0', '5'].includes(type)) throw invalid();
    let name = text(header.subarray(0, 100));
    const prefix = text(header.subarray(345, 500));
    if (prefix) name = `${prefix}/${name}`;
    name = safeRelative(extended.path || longName || name);
    if (extended.size !== undefined && Number(extended.size) !== size) throw invalid();
    extended = {}; longName = null;
    if (++count > maxFiles) throw new CliError('archive_limit', '仓库归档文件数超过上限。');
    const parts = name.split('/');
    if (!root) root = parts[0];
    if (root !== parts[0] || (parts.length === 1 && type !== '5') || (type === '5' && size !== 0)) throw invalid();
    const key = name.toLowerCase();
    if (entries.has(key)) throw invalid();
    for (let i = 1; i < parts.length; i++) if (entries.get(parts.slice(0, i).join('/').toLowerCase()) === 'file') throw invalid();
    if (type === '0' && [...entries.keys()].some((entry) => entry.startsWith(key + '/'))) throw invalid();
    entries.set(key, type === '5' ? 'directory' : 'file');
    if (type === '0') files.set(parts.slice(1).join('/'), Buffer.from(content));
  }
  if (!ended || Object.keys(extended).length || longName || !files.size || data.subarray(offset).some((byte) => byte !== 0)) throw invalid();
  return files;
}
