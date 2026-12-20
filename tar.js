'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

const BLOCK_SIZE = 512;
const REGULAR_TYPES = new Set(['0', '\0', '7', '']);
const UNSAFE_TYPES = new Set(['1', '2', '3', '4', '6']);
const DEFAULT_EXCLUDES = Object.freeze(['.git', 'node_modules', '.venv', '__pycache__']);
const DEFAULT_MAX_BYTES = Number(process.env.GEMCATCH_SEED_MAX_BYTES) || 100 * 1024 * 1024;

function tarError(code, message) {
  return Object.assign(new Error(message), { code });
}

function isZeroBlock(buf, offset) {
  const end = offset + BLOCK_SIZE;
  for (let i = offset; i < end; i += 1) {
    if (buf[i] !== 0) return false;
  }
  return true;
}

function headerChecksum(hdr) {
  let sum = 0;
  for (let i = 0; i < BLOCK_SIZE; i += 1) {
    sum += i >= 148 && i < 156 ? 32 : hdr[i];
  }
  return sum;
}

function readString(buf, start, len) {
  const slice = buf.subarray(start, start + len);
  const nul = slice.indexOf(0);
  return slice.subarray(0, nul === -1 ? len : nul).toString('utf8');
}

function parseOctal(buf, start, len) {
  // GNU tar encodes sizes >= 8 GiB with high bit set (base-256).
  if (buf[start] & 0x80) {
    let val = BigInt(buf[start] & 0x7f);
    for (let i = 1; i < len; i += 1) {
      val = (val << 8n) | BigInt(buf[start + i]);
    }
    const num = Number(val);
    if (!Number.isSafeInteger(num) || num < 0) throw tarError('TAR_CORRUPT', 'invalid tar entry size');
    return num;
  }
  const raw = readString(buf, start, len).trim();
  if (!raw) return 0;
  if (!/^[0-7]+$/.test(raw)) throw tarError('TAR_CORRUPT', `invalid octal field '${raw}' in tar header`);
  const num = parseInt(raw, 8);
  if (!Number.isSafeInteger(num) || num < 0) throw tarError('TAR_CORRUPT', 'invalid tar entry size');
  return num;
}

function writeOctal(buf, start, len, value) {
  const str = Math.max(0, Math.floor(value)).toString(8).padStart(len - 1, '0');
  buf.write(str.slice(-(len - 1)), start, len - 1, 'ascii');
  buf[start + len - 1] = 0;
}

function isTarArchive(buf, contentType) {
  if (!Buffer.isBuffer(buf) || buf.length < BLOCK_SIZE) return false;
  if (contentType && /application\/(?:x-)?tar/i.test(contentType)) return true;
  if (isZeroBlock(buf, 0)) return false;
  try {
    const stored = parseOctal(buf, 148, 8);
    if (stored !== headerChecksum(buf.subarray(0, BLOCK_SIZE))) return false;
    const magic = buf.subarray(257, 262).toString('ascii');
    if (magic === 'ustar') return true;
    // Accept legacy V7 headers whose checksum and octal size fields both validate cleanly.
    parseOctal(buf, 124, 12);
    return buf[0] !== 0;
  } catch (_) {
    return false;
  }
}

// Validates that an archive entry resolves strictly inside `outRoot`, rejecting
// traversal segments (`..`), leading slashes, Windows drive letters, and NUL bytes.
function safeEntryPath(outRoot, rawName, isDir) {
  const name = String(rawName || '');
  if (!name || name.includes('\0')) {
    throw tarError('TAR_UNSAFE', 'refusing empty or NUL-byte entry name in archive');
  }
  if (/^[\\/]/.test(name) || /^[a-zA-Z]:/.test(name)) {
    throw tarError('TAR_UNSAFE', `refusing absolute or drive-prefixed path '${name}' in archive`);
  }
  const normalized = name.replace(/\\/g, '/');
  const rawSegments = normalized.split('/');
  const clean = [];
  for (const seg of rawSegments) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      throw tarError('TAR_UNSAFE', `refusing path traversal entry '${name}' in archive`);
    }
    clean.push(seg);
  }
  if (!clean.length) {
    if (isDir) return { relPosix: '.', dest: outRoot };
    throw tarError('TAR_UNSAFE', `refusing empty target path '${name}' in archive`);
  }
  const dest = path.resolve(outRoot, ...clean);
  const rel = path.relative(outRoot, dest);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw tarError('TAR_UNSAFE', `refusing path escaping output directory '${name}'`);
  }
  return { relPosix: clean.join('/'), dest };
}

function parsePaxRecords(data) {
  const out = {};
  let pos = 0;
  while (pos < data.length) {
    const sp = data.indexOf(0x20, pos);
    if (sp === -1) break;
    const len = parseInt(data.subarray(pos, sp).toString('ascii'), 10);
    if (!Number.isFinite(len) || len <= sp - pos + 1 || pos + len > data.length) break;
    let recEnd = pos + len;
    if (data[recEnd - 1] === 0x0a) recEnd -= 1;
    const rec = data.subarray(sp + 1, recEnd).toString('utf8');
    const eq = rec.indexOf('=');
    if (eq !== -1) out[rec.slice(0, eq)] = rec.slice(eq + 1);
    pos += len;
  }
  return out;
}

function parseArchive(buf, outDir) {
  if (!Buffer.isBuffer(buf) || buf.length < BLOCK_SIZE) {
    throw tarError('TAR_CORRUPT', 'invalid tar buffer');
  }
  const outRoot = path.resolve(outDir);
  const entries = [];
  let offset = 0;
  let paxPath = null;
  let globalPaxPath = null;
  let gnuLongName = null;

  while (offset + BLOCK_SIZE <= buf.length) {
    const hdr = buf.subarray(offset, offset + BLOCK_SIZE);
    offset += BLOCK_SIZE;
    if (isZeroBlock(hdr, 0)) break;

    const storedSum = parseOctal(hdr, 148, 8);
    if (storedSum !== headerChecksum(hdr)) {
      throw tarError('TAR_CORRUPT', 'tar header checksum mismatch');
    }
    const size = parseOctal(hdr, 124, 12);
    const padded = Math.ceil(size / BLOCK_SIZE) * BLOCK_SIZE;
    if (offset + padded > buf.length) {
      throw tarError('TAR_CORRUPT', 'truncated tar entry payload');
    }
    const payload = buf.subarray(offset, offset + size);
    offset += padded;

    const typeflag = String.fromCharCode(hdr[156]);
    const headerName = readString(hdr, 0, 100);
    const prefix = readString(hdr, 345, 155);
    const baseName = prefix ? `${prefix}/${headerName}` : headerName;
    const rawName = gnuLongName || paxPath || globalPaxPath || baseName;

    if (typeflag === 'x' || typeflag === 'g') {
      const recs = parsePaxRecords(payload);
      if (recs.path !== undefined) {
        if (typeflag === 'x') paxPath = recs.path;
        else globalPaxPath = recs.path;
      }
      continue;
    }
    if (typeflag === 'L') {
      gnuLongName = payload.toString('utf8').replace(/\0+$/, '');
      continue;
    }

    paxPath = null;
    gnuLongName = null;

    if (UNSAFE_TYPES.has(typeflag)) {
      throw tarError('TAR_UNSAFE', `refusing unsafe link/device entry '${rawName}' in archive`);
    }
    const isDir = typeflag === '5';
    if (!isDir && !REGULAR_TYPES.has(typeflag)) {
      throw tarError('TAR_UNSAFE', `unsupported tar entry type '${typeflag}' for '${rawName}'`);
    }

    const safe = safeEntryPath(outRoot, rawName, isDir);
    entries.push({ isDir, relPosix: safe.relPosix, dest: safe.dest, data: isDir ? null : payload });
  }
  return { outRoot, entries };
}

function ensureNoSymlinkAncestors(root, target) {
  let cur = path.resolve(root);
  const rel = path.relative(cur, path.resolve(target));
  if (!rel || rel === '.') return;
  for (const part of rel.split(path.sep)) {
    cur = path.join(cur, part);
    const st = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (st && st.isSymbolicLink()) {
      throw tarError('TAR_UNSAFE', `refusing write through symlink path '${cur}'`);
    }
  }
}

// Pre-validates every header before touching disk so unsafe archives extract nothing.
function extract(buf, outDir) {
  const { outRoot, entries } = parseArchive(buf, outDir);
  fs.mkdirSync(outRoot, { recursive: true, mode: 0o700 });
  const extracted = [];
  for (const entry of entries) {
    if (entry.isDir) {
      if (entry.relPosix !== '.') {
        ensureNoSymlinkAncestors(outRoot, path.dirname(entry.dest));
        fs.mkdirSync(entry.dest, { recursive: true, mode: 0o700 });
      }
      continue;
    }
    const parent = path.dirname(entry.dest);
    ensureNoSymlinkAncestors(outRoot, parent);
    fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
    fs.writeFileSync(entry.dest, entry.data, { mode: 0o600 });
    extracted.push({ path: entry.relPosix, fullPath: entry.dest, bytes: entry.data.length });
  }
  return extracted;
}

function encodePaxRecord(key, value) {
  const prefix = `${key}=${value}\n`;
  const baseBytes = Buffer.byteLength(prefix, 'utf8');
  let total = baseBytes + String(baseBytes).length + 1;
  while (String(total).length + 1 + baseBytes !== total) {
    total = baseBytes + String(total).length + 1;
  }
  return Buffer.from(`${total} ${prefix}`, 'utf8');
}

function fitsUstarPath(name) {
  const nameBuf = Buffer.from(name, 'utf8');
  if (nameBuf.length <= 100) return true;
  const slash = name.lastIndexOf('/');
  const prefix = slash > 0 ? name.slice(0, slash) : '';
  const base = slash > 0 ? name.slice(slash + 1) : name;
  return Buffer.byteLength(prefix, 'utf8') <= 155 && Buffer.byteLength(base, 'utf8') <= 100;
}

function truncatedUstarName(name) {
  const leaf = name.split('/').filter(Boolean).pop() || 'file';
  const safe = Buffer.from(leaf.replace(/[^\x20-\x7e]/g, '_'), 'utf8').subarray(0, 90).toString('utf8');
  return safe || 'file';
}

function makeHeader(name, size, typeflag, mode) {
  const hdr = Buffer.alloc(BLOCK_SIZE, 0);
  const nameBuf = Buffer.from(name, 'utf8');
  if (nameBuf.length <= 100) {
    nameBuf.copy(hdr, 0);
  } else {
    const slash = name.lastIndexOf('/');
    const prefix = slash > 0 ? name.slice(0, slash) : '';
    const base = slash > 0 ? name.slice(slash + 1) : name;
    if (Buffer.byteLength(prefix, 'utf8') > 155 || Buffer.byteLength(base, 'utf8') > 100) {
      throw new Error(`tar entry path too long for ustar header: ${name}`);
    }
    hdr.write(base, 0, 100, 'utf8');
    hdr.write(prefix, 345, 155, 'utf8');
  }
  writeOctal(hdr, 100, 8, mode || (typeflag === '5' ? 0o755 : 0o644));
  writeOctal(hdr, 108, 8, 0);
  writeOctal(hdr, 116, 8, 0);
  writeOctal(hdr, 124, 12, size);
  writeOctal(hdr, 136, 12, Math.floor(Date.now() / 1000));
  hdr.fill(32, 148, 156);
  hdr.write(typeflag || '0', 156, 1, 'ascii');
  hdr.write('ustar\0', 257, 6, 'ascii');
  hdr.write('00', 263, 2, 'ascii');
  const sum = headerChecksum(hdr);
  hdr.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  return hdr;
}

function appendPackedEntry(chunks, name, type, data, mode) {
  chunks.push(makeHeader(name, type === '5' ? 0 : data.length, type, mode));
  if (type !== '5' && data.length) {
    chunks.push(data);
    const rem = data.length % BLOCK_SIZE;
    if (rem) chunks.push(Buffer.alloc(BLOCK_SIZE - rem, 0));
  }
}

function pack(entries) {
  const chunks = [];
  for (const e of entries) {
    const type = e.type || '0';
    const data = e.content == null ? Buffer.alloc(0) : Buffer.isBuffer(e.content) ? e.content : Buffer.from(String(e.content), 'utf8');
    const needsPax = (type === '0' || type === '5') && !fitsUstarPath(e.name);
    if (needsPax) {
      const paxData = encodePaxRecord('path', e.name);
      const paxName = `PaxHeader/${truncatedUstarName(e.name)}`.slice(0, 100);
      appendPackedEntry(chunks, paxName, 'x', paxData, 0o644);
      appendPackedEntry(chunks, truncatedUstarName(e.name), type, data, e.mode);
    } else {
      appendPackedEntry(chunks, e.name, type, data, e.mode);
    }
  }
  chunks.push(Buffer.alloc(BLOCK_SIZE * 2, 0));
  return Buffer.concat(chunks);
}

function isInsideRoot(root, candidate) {
  const rel = path.relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function patternMatcher(pat) {
  if (pat instanceof RegExp) return (relPosix, name) => pat.test(relPosix) || pat.test(name);
  const norm = String(pat).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!norm) return () => false;
  if (norm.includes('*') || norm.includes('?')) {
    const escaped = norm
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*\*|\*|\?/g, (tok) => (tok === '**' ? '.*' : tok === '*' ? '[^/]*' : '[^/]'));
    const re = new RegExp(`^${escaped}$`);
    return norm.includes('/') ? (relPosix) => re.test(relPosix) : (relPosix, name) => re.test(name) || re.test(relPosix);
  }
  if (norm.includes('/')) return (relPosix) => relPosix === norm || relPosix.startsWith(`${norm}/`);
  return (_relPosix, name) => name === norm;
}

function stripTrailingSpaces(line) {
  let end = line.length;
  while (end > 0 && line[end - 1] === ' ') {
    let slashes = 0;
    while (end - 2 - slashes >= 0 && line[end - 2 - slashes] === '\\') {
      slashes += 1;
    }
    if (slashes % 2 === 1) break;
    end -= 1;
  }
  return line.slice(0, end);
}

function escapeRegexChar(ch) {
  return ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function parseCharClass(glob, start) {
  let i = start + 1;
  if (i >= glob.length) return null;
  let neg = false;
  if (glob[i] === '!' || glob[i] === '^') {
    neg = true;
    i += 1;
  }
  let body = '';
  if (i < glob.length && glob[i] === ']') {
    body += '\\]';
    i += 1;
  }
  while (i < glob.length && glob[i] !== ']') {
    const ch = glob[i];
    if (ch === '\\' && i + 1 < glob.length) {
      const next = glob[i + 1];
      body += next === ']' || next === '\\' || next === '^' || next === '-' ? `\\${next}` : next;
      i += 2;
    } else if (ch === '[') {
      body += '\\[';
      i += 1;
    } else {
      body += ch;
      i += 1;
    }
  }
  if (i >= glob.length || glob[i] !== ']' || !body) return null;
  const expr = neg ? `[^/${body}]` : `(?!\\/)[${body}]`;
  return { expr, nextIndex: i + 1 };
}

function globToRegex(glob) {
  if (glob === '**') return /^.*$/;
  let out = '';
  let i = 0;
  if (glob.startsWith('**/')) {
    out += '(?:.+/)?';
    i = 3;
    while (glob.startsWith('**/', i)) i += 3;
  }
  while (i < glob.length) {
    if (glob.startsWith('/**/', i)) {
      out += '(?:/|/.+/)';
      i += 4;
      while (glob.startsWith('**/', i)) i += 3;
      continue;
    }
    if (i + 3 === glob.length && glob.startsWith('/**', i)) {
      out += '/.*';
      i += 3;
      continue;
    }
    const ch = glob[i];
    if (ch === '\\' && i + 1 < glob.length) {
      out += escapeRegexChar(glob[i + 1]);
      i += 2;
    } else if (ch === '*') {
      if (glob[i + 1] === '*') {
        out += i > 0 && glob[i - 1] === '/' && i + 2 === glob.length ? '.*' : '[^/]*';
        i += 2;
      } else {
        out += '[^/]*';
        i += 1;
      }
    } else if (ch === '?') {
      out += '[^/]';
      i += 1;
    } else if (ch === '[') {
      const cls = parseCharClass(glob, i);
      if (cls) {
        out += cls.expr;
        i = cls.nextIndex;
      } else {
        out += '\\[';
        i += 1;
      }
    } else {
      out += escapeRegexChar(ch);
      i += 1;
    }
  }
  try {
    return new RegExp(`^${out}$`);
  } catch (_) {
    return null;
  }
}

function parseGitignore(content, baseRelPosix) {
  const base = baseRelPosix ? String(baseRelPosix).replace(/^\/+|\/+$/g, '') : '';
  const rules = [];
  for (const rawLine of String(content || '').split(/\r?\n/)) {
    if (!rawLine || rawLine.startsWith('#')) continue;
    let line = stripTrailingSpaces(rawLine);
    if (!line) continue;

    let negated = false;
    if (line.startsWith('!')) {
      negated = true;
      line = line.slice(1);
    }
    if (!line) continue;
    line = line.replace(/^\\([#!])/, '$1');

    const dirOnly = line.endsWith('/');
    if (dirOnly) {
      line = line.replace(/\/+$/, '');
      if (!line) continue;
    }

    const anchored = line.includes('/');
    if (line.startsWith('/')) {
      line = line.replace(/^\/+/, '');
      if (!line) continue;
    }

    const regex = globToRegex(line);
    if (regex) rules.push({ base, negated, dirOnly, anchored, regex });
  }
  return rules;
}

function matchGitignoreRule(rule, relPosix, name, isDir) {
  if (rule.dirOnly && !isDir) return false;
  let subRel = relPosix;
  if (rule.base) {
    const prefix = `${rule.base}/`;
    if (!relPosix.startsWith(prefix)) return false;
    subRel = relPosix.slice(prefix.length);
  }
  return rule.anchored ? rule.regex.test(subRel) : rule.regex.test(name);
}

function compileGitignore(rules) {
  const list = rules || [];
  return (relPosix, name, isDir) => {
    let ignored = false;
    for (const rule of list) {
      if (matchGitignoreRule(rule, relPosix, name, isDir)) {
        ignored = !rule.negated;
      }
    }
    return ignored;
  };
}

function compileExcludes(exclude, include) {
  if (typeof exclude === 'function') return exclude;
  let list;
  if (exclude === undefined) list = DEFAULT_EXCLUDES.slice();
  else if (exclude === null || exclude === false) list = [];
  else if (Array.isArray(exclude) || exclude instanceof Set) list = [...exclude];
  else throw tarError('TAR_INVALID', 'exclude must be an array, Set, function, or false');

  if (include && (Array.isArray(include) || include instanceof Set)) {
    const incSet = new Set([...include].map((v) => String(v).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')));
    list = list.filter((p) => !(typeof p === 'string' && incSet.has(p.replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''))));
  }
  const matchers = list.map(patternMatcher);
  return (relPosix, name, isDir) => matchers.some((fn) => fn(relPosix, name, isDir));
}

function validateMaxBytes(maxBytes) {
  if (maxBytes === undefined) return DEFAULT_MAX_BYTES;
  if (typeof maxBytes !== 'number' || Number.isNaN(maxBytes) || maxBytes <= 0) {
    throw tarError('TAR_LIMIT', `invalid maxBytes ceiling '${maxBytes}'`);
  }
  return maxBytes;
}

function assertReadableFile(filePath, label) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
  } catch (err) {
    throw tarError('TAR_UNREADABLE', `cannot read '${label}': ${err.message}`);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function resolveSafeSymlink(realRoot, curDir, fullPath, relPosix) {
  let linkTarget;
  try {
    linkTarget = fs.readlinkSync(fullPath);
  } catch (err) {
    throw tarError('TAR_UNSAFE', `refusing unreadable symlink '${relPosix}': ${err.message}`);
  }
  let realTarget;
  try {
    realTarget = fs.realpathSync(fullPath);
  } catch (_) {
    const logical = path.resolve(curDir, linkTarget.replace(/^\\\\\?\\/, ''));
    if (!isInsideRoot(realRoot, logical)) {
      throw tarError('TAR_UNSAFE', `refusing escaping symlink '${relPosix}' -> '${linkTarget}'`);
    }
    throw tarError('TAR_UNSAFE', `refusing broken or cyclic symlink '${relPosix}'`);
  }
  if (!isInsideRoot(realRoot, realTarget)) {
    throw tarError('TAR_UNSAFE', `refusing escaping symlink '${relPosix}' -> '${linkTarget}'`);
  }
  return realTarget;
}

function walkTarget(rootPath, opts) {
  const o = opts || {};
  const maxBytes = validateMaxBytes(o.maxBytes);
  const raw = String(rootPath || '').trim();
  if (!raw) throw tarError('TAR_NOT_FOUND', 'seed path is required');
  let rootLstat;
  try {
    rootLstat = fs.lstatSync(raw);
  } catch (_) {
    throw tarError('TAR_NOT_FOUND', `seed path not found: ${raw}`);
  }
  let realRoot;
  try {
    realRoot = fs.realpathSync(raw);
  } catch (err) {
    throw tarError('TAR_UNREADABLE', `cannot resolve '${raw}': ${err.message}`);
  }
  const rootStat = rootLstat.isSymbolicLink() ? fs.statSync(realRoot) : rootLstat;

  if (rootStat.isFile()) {
    const leaf = path.basename(path.resolve(raw));
    if (!leaf || leaf === '.' || leaf === '..') {
      throw tarError('TAR_UNSAFE', `invalid seed filename '${raw}'`);
    }
    assertReadableFile(realRoot, leaf);
    if (rootStat.size > maxBytes) {
      throw tarError('TAR_LIMIT', `seed file '${raw}' (${rootStat.size} bytes) exceeds maxBytes limit (${maxBytes} bytes)`);
    }
    const mode = rootStat.mode & 0o111 ? 0o755 : 0o644;
    return {
      rootPath: realRoot,
      isFile: true,
      rawBytes: rootStat.size,
      files: [{ relPosix: leaf, fullPath: realRoot, size: rootStat.size, mode }],
    };
  }

  if (!rootStat.isDirectory()) {
    throw tarError('TAR_UNSAFE', `seed path must be a regular file or directory: ${raw}`);
  }

  const useGitignore = Boolean(o.gitignore);
  const isExcluded = compileExcludes(o.exclude, o.include);
  const ancestors = new Set([realRoot]);
  const files = [];
  let rawBytes = 0;

  function loadDirGitignore(curDir, relPosix, parentRules) {
    const giPath = path.join(curDir, '.gitignore');
    const lst = fs.lstatSync(giPath, { throwIfNoEntry: false });
    if (!lst || !lst.isFile()) return parentRules;
    let content;
    try {
      content = fs.readFileSync(giPath, 'utf8');
    } catch (err) {
      throw tarError('TAR_UNREADABLE', `cannot read '${relPosix ? `${relPosix}/.gitignore` : '.gitignore'}': ${err.message}`);
    }
    const parsed = parseGitignore(content, relPosix);
    return parsed.length ? parentRules.concat(parsed) : parentRules;
  }

  function walk(curDir, relParts, ignoreRules) {
    const activeRules = useGitignore ? loadDirGitignore(curDir, relParts.join('/'), ignoreRules) : ignoreRules;
    const isGitignored = useGitignore && activeRules.length ? compileGitignore(activeRules) : null;

    let dirents;
    try {
      dirents = fs.readdirSync(curDir, { withFileTypes: true });
    } catch (err) {
      throw tarError('TAR_UNREADABLE', `cannot read directory '${curDir}': ${err.message}`);
    }
    dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const d of dirents) {
      if (d.name.includes('\0')) throw tarError('TAR_UNSAFE', `refusing NUL byte in filename '${d.name}'`);
      const rel = relParts.concat(d.name);
      const relPosix = rel.join('/');
      if (isExcluded(relPosix, d.name, d.isDirectory())) continue;

      const fullPath = path.join(curDir, d.name);
      const lst = fs.lstatSync(fullPath);
      const targetPath = lst.isSymbolicLink() ? resolveSafeSymlink(realRoot, curDir, fullPath, relPosix) : fullPath;
      const st = lst.isSymbolicLink() ? fs.statSync(targetPath) : lst;
      if (isGitignored && isGitignored(relPosix, d.name, st.isDirectory())) continue;

      if (st.isDirectory()) {
        const realSub = fs.realpathSync(targetPath);
        if (ancestors.has(realSub)) {
          throw tarError('TAR_UNSAFE', `refusing cyclic directory symlink '${relPosix}'`);
        }
        ancestors.add(realSub);
        try {
          walk(realSub, rel, activeRules);
        } finally {
          ancestors.delete(realSub);
        }
      } else if (st.isFile()) {
        assertReadableFile(targetPath, relPosix);
        rawBytes += st.size;
        if (rawBytes > maxBytes) {
          throw tarError('TAR_LIMIT', `seed directory '${raw}' exceeds maxBytes limit (${rawBytes} > ${maxBytes} bytes)`);
        }
        files.push({
          relPosix,
          fullPath: targetPath,
          size: st.size,
          mode: st.mode & 0o111 ? 0o755 : 0o644,
        });
      } else {
        throw tarError('TAR_UNSAFE', `refusing unsupported non-regular entry '${relPosix}'`);
      }
    }
  }

  walk(realRoot, [], []);
  if (!files.length) {
    throw tarError('TAR_EMPTY', `no files found to pack in '${raw}' (directory is empty or all files were excluded)`);
  }
  return { rootPath: realRoot, isFile: false, rawBytes, files };
}

function inspectDirectory(rootPath, opts) {
  const res = walkTarget(rootPath, opts);
  return {
    rootPath: res.rootPath,
    isFile: res.isFile,
    fileCount: res.files.length,
    rawBytes: res.rawBytes,
    files: res.files.map((f) => f.relPosix),
  };
}

// Deterministic content hash over the exact file set walkTarget would pack,
// so content-addressed task memoization notices edits to any seeded file.
function hashDirectory(rootPath, opts) {
  const res = walkTarget(rootPath, opts);
  const sorted = [...res.files].sort((a, b) => (a.relPosix < b.relPosix ? -1 : a.relPosix > b.relPosix ? 1 : 0));
  const outer = crypto.createHash('sha256');
  for (const f of sorted) {
    const fileHash = crypto.createHash('sha256').update(fs.readFileSync(f.fullPath)).digest('hex');
    outer.update(`${f.relPosix}\0${f.size}\0${fileHash}\n`);
  }
  return outer.digest('hex');
}

// Walks a file or directory safely, normalizing POSIX paths and packing via
// pack() (gzipped by default for environment upload).
function packDirectory(rootPath, opts) {
  const o = opts || {};
  const maxBytes = validateMaxBytes(o.maxBytes);
  const gzip = o.gzip !== false;
  const res = walkTarget(rootPath, o);
  const entries = res.files.map((f) => {
    let content;
    try {
      content = fs.readFileSync(f.fullPath);
    } catch (err) {
      throw tarError('TAR_UNREADABLE', `cannot read '${f.relPosix}': ${err.message}`);
    }
    if (content.length !== f.size) {
      throw tarError('TAR_CHANGED', `'${f.relPosix}' changed size while packing; run again`);
    }
    return { name: f.relPosix, content, mode: f.mode };
  });
  const tarBuf = pack(entries);
  const buffer = gzip ? zlib.gzipSync(tarBuf) : tarBuf;
  if (buffer.length > maxBytes) {
    throw tarError('TAR_LIMIT', `packed archive (${buffer.length} bytes) exceeds maxBytes limit (${maxBytes} bytes)`);
  }
  return {
    buffer,
    bytes: buffer.length,
    tarBytes: tarBuf.length,
    rawBytes: res.rawBytes,
    fileCount: res.files.length,
    files: res.files.map((f) => f.relPosix),
    isFile: res.isFile,
    gzip,
  };
}

module.exports = {
  DEFAULT_EXCLUDES,
  DEFAULT_MAX_BYTES,
  isTarArchive,
  extract,
  pack,
  inspectDirectory,
  hashDirectory,
  packDirectory,
};
