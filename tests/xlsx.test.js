import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync, crc32 } from 'node:zlib';
import { listSheets, readSheet, sheetToTsv } from '../shared/scripts/lib/xlsx.js';

function zip(entries, { zip64 = false } = {}) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, data, store } of entries) {
    const raw = Buffer.from(data);
    const body = store ? raw : deflateRawSync(raw);
    const method = store ? 0 : 8;
    const nameBuf = Buffer.from(name);
    const crc = crc32(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, body);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + body.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(zip64 ? 0xffff : entries.length, 8);
  end.writeUInt16LE(zip64 ? 0xffff : entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(zip64 ? 0xffffffff : offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

const workbookXml = `<?xml version="1.0"?><workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>
<sheet name="Readme &amp; notes" sheetId="1" r:id="rId2"/><sheet name="Data" sheetId="2" r:id="rId1"/></sheets></workbook>`;
const relsXml = `<?xml version="1.0"?><Relationships>
<Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/>
<Relationship Id="rId2" Type="worksheet" Target="/xl/worksheets/sheet2.xml"/>
<Relationship Id="rId3" Type="sharedStrings" Target="sharedStrings.xml"/></Relationships>`;
const sharedXml = `<sst><si><t>Protein</t></si><si><r><rPr><b/></rPr><t>Abun</t></r><r><t xml:space="preserve">dance 1</t></r></si><si><t>a &lt;b&gt; &amp; &quot;c&quot; &#65;&#x42;</t></si><si><t xml:space="preserve">  tab	in
line </t></si></sst>`;
const sheet1Xml = `<worksheet><sheetData>
<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="D1" t="inlineStr"><is><t>Inline</t></is></c></row>
<row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>1.2345678901234567E-3</v></c><c r="C2" t="b"><v>1</v></c><c r="D2" t="str"><f>X</f><v>calc</v></c></row>
<row r="4"><c r="A4"><v>0.1</v></c><c r="AB4" t="b"><v>0</v></c></row>
<row r="5"><c r="B5" t="s"><v>3</v></c><c r="C5" s="1"/></row>
</sheetData></worksheet>`;
const sheet2Xml = `<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><r><t>Read</t></r><r><t>me</t></r></is></c></row></sheetData></worksheet>`;

const parts = (extra = []) => [
  { name: '[Content_Types].xml', data: '<Types/>', store: true },
  { name: 'xl/workbook.xml', data: workbookXml },
  { name: 'xl/_rels/workbook.xml.rels', data: relsXml, store: true },
  { name: 'xl/sharedStrings.xml', data: sharedXml },
  { name: 'xl/worksheets/sheet1.xml', data: sheet1Xml },
  { name: 'xl/worksheets/sheet2.xml', data: sheet2Xml, store: true },
  ...extra,
];

describe('xlsx', () => {
  let dir;
  let book;
  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'xlsx-'));
    book = join(dir, 'book.xlsx');
    writeFileSync(book, zip(parts()));
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  it('lists sheets in workbook order with names decoded', () => {
    assert.deepEqual(listSheets(book), [
      { name: 'Readme & notes', index: 0 },
      { name: 'Data', index: 1 },
    ]);
  });

  it('reads shared, rich, inline, boolean, str and numeric cells into a gap-filled grid', () => {
    const { rows, maxColumn } = readSheet(book, 'Data');
    assert.equal(maxColumn, 28);
    const pad = (r) => [...r, ...Array(28 - r.length).fill('')];
    assert.deepEqual(rows, [
      pad(['Protein', 'Abundance 1', '', 'Inline']),
      pad(['a <b> & "c" AB', '1.2345678901234567E-3', 'TRUE', 'calc']),
      pad([]),
      [...pad(['0.1']).slice(0, 27), 'FALSE'],
      pad(['', '  tab\tin\nline ', '']),
    ]);
  });

  it('follows rels to the right part (absolute target)', () => {
    assert.deepEqual(readSheet(book, 'Readme & notes').rows, [['Readme']]);
  });

  it('refuses an unknown sheet, listing the names', () => {
    assert.throws(() => readSheet(book, 'Nope'), /Nope.*not in .*Readme & notes.*Data/);
  });

  it('reads an .xlsm without touching vbaProject.bin', () => {
    const xlsm = join(dir, 'macro.xlsm');
    writeFileSync(xlsm, zip(parts([{ name: 'xl/vbaProject.bin', data: Buffer.from([1, 2, 3]), store: true }])));
    assert.equal(readSheet(xlsm, 'Data').rows[0][0], 'Protein');
  });

  it('refuses a non-zip', () => {
    const p = join(dir, 'plain.xlsx');
    writeFileSync(p, 'Protein\tAbundance\n');
    assert.throws(() => listSheets(p), /not an xlsx \(zip\) file/);
  });

  it('refuses ZIP64', () => {
    const p = join(dir, 'big.xlsx');
    writeFileSync(p, zip(parts(), { zip64: true }));
    assert.throws(() => listSheets(p), /ZIP64/);
  });

  it('refuses an encrypted workbook', () => {
    const p = join(dir, 'locked.xlsx');
    const ole = Buffer.concat([Buffer.from('d0cf11e0a1b11ae1', 'hex'), Buffer.alloc(64), Buffer.from('EncryptedPackage', 'utf16le')]);
    writeFileSync(p, ole);
    assert.throws(() => readSheet(p, 'Data'), new RegExp(`${p.replace(/[.]/g, '\\.')} is password-protected; ask the provider for an unprotected copy`));
  });

  it('writes TSV, replacing tabs and newlines in cells and counting them', () => {
    assert.deepEqual(sheetToTsv([['a', 'b\tc'], ['d\r\ne', '']]), { tsv: 'a\tb c\nd e\t\n', replaced: 2 });
  });
});
