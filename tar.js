'use strict';

const fs = require('fs');
const path = require('path');

const BLOCK_SIZE = 512;
const REGULAR_TYPES = new Set(['0', '\0', '7', '']);
const UNSAFE_TYPES = new Set(['1', '2', '3', '4', '6']);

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

function pack(entries) {
  const chunks = [];
  for (const e of entries) {
    const type = e.type || '0';
    const data = e.content == null ? Buffer.alloc(0) : Buffer.isBuffer(e.content) ? e.content : Buffer.from(String(e.content), 'utf8');
    chunks.push(makeHeader(e.name, type === '5' ? 0 : data.length, type, e.mode));
    if (type !== '5' && data.length) {
      chunks.push(data);
      const rem = data.length % BLOCK_SIZE;
      if (rem) chunks.push(Buffer.alloc(BLOCK_SIZE - rem, 0));
    }
  }
  chunks.push(Buffer.alloc(BLOCK_SIZE * 2, 0));
  return Buffer.concat(chunks);
}

module.exports = {
  isTarArchive,
  extract,
  pack,
};
