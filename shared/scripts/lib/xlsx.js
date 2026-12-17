import { openSync, readSync, closeSync, fstatSync, readFileSync, createReadStream } from 'node:fs';
import { inflateRawSync, createInflateRaw } from 'node:zlib';
import { StringDecoder } from 'node:string_decoder';
import { posix } from 'node:path';

const EOCD_SIG = 0x06054b50;
const CENTRAL_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;
const OLE_MAGIC = Buffer.from('d0cf11e0a1b11ae1', 'hex');

function readAt(fd, position, length) {
  const buf = Buffer.alloc(length);
  const n = readSync(fd, buf, 0, length, position);
  return buf.subarray(0, n);
}

function refuseNonZip(path, fd, size) {
  const head = readAt(fd, 0, 8);
  if (head.equals(OLE_MAGIC)) {
    const marker = Buffer.from('EncryptedPackage', 'utf16le');
    if (readFileSync(path).includes(marker)) {
      throw new Error(`${path} is password-protected; ask the provider for an unprotected copy`);
    }
    throw new Error(`${path} is not an xlsx (zip) file (legacy .xls?); ask the provider for an .xlsx copy`);
  }
  if (size < 22 || head.readUInt32LE(0) !== LOCAL_SIG) throw new Error(`${path} is not an xlsx (zip) file`);
}

function openArchive(path) {
  const fd = openSync(path, 'r');
  try {
    const size = fstatSync(fd).size;
    refuseNonZip(path, fd, size);
    const tailLength = Math.min(size, 22 + 0xffff);
    const tail = readAt(fd, size - tailLength, tailLength);
    let eocd = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === EOCD_SIG) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error(`${path} is not an xlsx (zip) file (no central directory)`);
    const count = tail.readUInt16LE(eocd + 10);
    const cdSize = tail.readUInt32LE(eocd + 12);
    const cdOffset = tail.readUInt32LE(eocd + 16);
    if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      throw new Error(`${path} is a ZIP64 archive, which is not supported; ask the provider to split or re-save the workbook`);
    }
    const cd = readAt(fd, cdOffset, cdSize);
    const entries = new Map();
    let p = 0;
    for (let i = 0; i < count; i++) {
      if (cd.readUInt32LE(p) !== CENTRAL_SIG) throw new Error(`${path}: corrupt zip central directory`);
      const flags = cd.readUInt16LE(p + 8);
      const method = cd.readUInt16LE(p + 10);
      const compressedSize = cd.readUInt32LE(p + 20);
      const size = cd.readUInt32LE(p + 24);
      const nameLength = cd.readUInt16LE(p + 28);
      const extraLength = cd.readUInt16LE(p + 30);
      const commentLength = cd.readUInt16LE(p + 32);
      const offset = cd.readUInt32LE(p + 42);
      if (compressedSize === 0xffffffff || size === 0xffffffff || offset === 0xffffffff) {
        throw new Error(`${path} is a ZIP64 archive, which is not supported; ask the provider to split or re-save the workbook`);
      }
      const name = cd.toString('utf8', p + 46, p + 46 + nameLength);
      entries.set(name, { flags, method, compressedSize, offset });
      p += 46 + nameLength + extraLength + commentLength;
    }
    return { path, fd, entries };
  } catch (err) {
    closeSync(fd);
    throw err;
  }
}

function locateEntry(archive, name) {
  const entry = archive.entries.get(name);
  if (!entry) return null;
  if (entry.flags & 1) throw new Error(`${archive.path} is password-protected; ask the provider for an unprotected copy`);
  if (entry.method !== 0 && entry.method !== 8) {
    throw new Error(`${archive.path}: zip entry ${name} uses unsupported compression method ${entry.method}`);
  }
  const header = readAt(archive.fd, entry.offset, 30);
  if (header.readUInt32LE(0) !== LOCAL_SIG) throw new Error(`${archive.path}: corrupt zip entry ${name}`);
  const start = entry.offset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
  return { start, length: entry.compressedSize, deflated: entry.method === 8 };
}

function readEntry(archive, name) {
  const loc = locateEntry(archive, name);
  if (!loc) return null;
  const body = readAt(archive.fd, loc.start, loc.length);
  return (loc.deflated ? inflateRawSync(body) : body).toString('utf8');
}

async function* entryText(path, loc, chunkSize) {
  if (loc.length === 0) return;
  const raw = createReadStream(path, { start: loc.start, end: loc.start + loc.length - 1, highWaterMark: chunkSize });
  let source = raw;
  if (loc.deflated) {
    source = raw.pipe(createInflateRaw({ chunkSize: Math.max(64, chunkSize) }));
    raw.on('error', (err) => source.destroy(err));
  }
  const decoder = new StringDecoder('utf8');
  for await (const chunk of source) yield decoder.write(chunk);
  yield decoder.end();
}

function withArchive(path, fn) {
  const archive = openArchive(path);
  try {
    return fn(archive);
  } finally {
    closeSync(archive.fd);
  }
}

function decode(text) {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|lt|gt|amp|quot|apos);/g, (_, e) => {
    if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
    return { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" }[e];
  });
}

function attr(attrs, name) {
  const m = new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(attrs);
  return m ? decode(m[1]) : undefined;
}

function richText(xml) {
  const plain = xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '');
  let out = '';
  for (const m of plain.matchAll(/<t\b[^>]*?(?:\/>|>([\s\S]*?)<\/t>)/g)) out += decode(m[1] ?? '');
  return out;
}

function sheetTargets(archive) {
  const workbook = readEntry(archive, 'xl/workbook.xml');
  if (workbook == null) throw new Error(`${archive.path} is not an xlsx workbook (no xl/workbook.xml)`);
  const rels = new Map();
  for (const m of (readEntry(archive, 'xl/_rels/workbook.xml.rels') ?? '').matchAll(/<Relationship\b([^>]*)\/?>/g)) {
    const target = attr(m[1], 'Target');
    const part = target.startsWith('/') ? target.slice(1) : posix.normalize(posix.join('xl', target));
    rels.set(attr(m[1], 'Id'), part);
  }
  return [...workbook.matchAll(/<sheet\b([^>]*)\/?>/g)].map((m, index) => ({
    name: attr(m[1], 'name'),
    index,
    part: rels.get(attr(m[1], 'r:id')),
  }));
}

function sharedStrings(archive) {
  const xml = readEntry(archive, 'xl/sharedStrings.xml');
  if (xml == null) return [];
  return [...xml.matchAll(/<si\b[^>]*?(?:\/>|>([\s\S]*?)<\/si>)/g)].map((m) => richText(m[1] ?? ''));
}

function columnIndex(ref) {
  const letters = /^[A-Z]+/.exec(ref)?.[0];
  if (!letters) return undefined;
  let n = 0;
  for (const ch of letters) n = n * 26 + ch.charCodeAt(0) - 64;
  return n - 1;
}

function cellValue(attrs, inner, strings) {
  const type = attr(attrs, 't');
  if (type === 'inlineStr') return richText(/<is\b[^>]*>([\s\S]*?)<\/is>/.exec(inner)?.[1] ?? '');
  const raw = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner)?.[1];
  if (raw == null) return '';
  const value = decode(raw);
  if (type === 's') return strings[Number(value)] ?? '';
  if (type === 'b') return value === '1' ? 'TRUE' : 'FALSE';
  return value;
}

export function listSheets(path) {
  return withArchive(path, (archive) => sheetTargets(archive).map(({ name, index }) => ({ name, index })));
}

const ROW_END = '</row>';

export async function readSheet(path, name, { chunkSize = 1 << 20 } = {}) {
  const { loc, strings } = withArchive(path, (archive) => {
    const sheets = sheetTargets(archive);
    const sheet = sheets.find((s) => s.name === name);
    if (!sheet) throw new Error(`sheet "${name}" is not in ${path}; its sheets are: ${sheets.map((s) => s.name).join(', ')}`);
    const loc = locateEntry(archive, sheet.part);
    if (loc == null) throw new Error(`${path}: sheet "${name}" part ${sheet.part} is missing`);
    return { loc, strings: sharedStrings(archive) };
  });
  const sparse = [];
  let maxColumn = 0;
  let nextRow = 0;
  const parseRows = (xml) => {
    for (const rm of xml.matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
      const r = attr(rm[1], 'r');
      const rowIndex = r ? Number(r) - 1 : nextRow;
      nextRow = rowIndex + 1;
      const cells = [];
      let nextCol = 0;
      for (const cm of (rm[2] ?? '').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const col = columnIndex(attr(cm[1], 'r') ?? '') ?? nextCol;
        nextCol = col + 1;
        cells[col] = cellValue(cm[1], cm[2] ?? '', strings);
      }
      maxColumn = Math.max(maxColumn, cells.length);
      sparse[rowIndex] = cells;
    }
  };
  let tail = '';
  for await (const text of entryText(path, loc, chunkSize)) {
    tail += text;
    const cut = tail.lastIndexOf(ROW_END);
    if (cut < 0) continue;
    parseRows(tail.slice(0, cut + ROW_END.length));
    tail = tail.slice(cut + ROW_END.length);
  }
  parseRows(tail);
  const rows = Array.from(sparse, (cells) => Array.from({ length: maxColumn }, (_, i) => cells?.[i] ?? ''));
  return { rows, maxColumn };
}

export function sheetToTsv(rows) {
  let replaced = 0;
  const tsv = rows.map((row) => row.map((cell) => {
    if (!/[\t\r\n]/.test(cell)) return cell;
    replaced++;
    return cell.replace(/\r\n|[\t\r\n]/g, ' ');
  }).join('\t')).join('\n');
  return { tsv: rows.length ? `${tsv}\n` : '', replaced };
}
