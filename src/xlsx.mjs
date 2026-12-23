// Minimal multi-sheet XLSX writer using only Node built-ins (zip stored entries).
// Layout mirrors the original jira-kit excel.py: one font/size, bold headers,
// zebra rows, total-row highlight, Y/N worklog fills, frozen header, autofilter.

const FONT = '微软雅黑';
const SIZE = 10;
const ROW_H = 18;
const HEAD_H = 22;
const C_HEAD_BG = '44546A';
const C_HEAD_FG = 'FFFFFF';
const C_GRID = 'D9D9D9';
const C_ZEBRA = 'F7F9FC';
const C_TOTAL = 'FFF2CC';
const C_YES = 'C6EFCE';
const C_NO = 'FFC7CE';
const C_TEXT = '1F2937';
const CENTER_KEYS = new Set(['has_worklog', 'date', 'time', 'month', 'relation']);

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function zipStore(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  const now = new Date();
  const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  for (const [name, data] of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(0, 30);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += local.length + nameBuf.length + data.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, end]);
}

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');

export function colLetter(n) {
  let s = '';
  while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); }
  return s;
}

const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const NS_R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

function stylesXml(styleList) {
  const fills = [
    '<fill><patternFill patternType="none"/></fill>',
    '<fill><patternFill patternType="gray125"/></fill>',
    ...[C_HEAD_BG, C_ZEBRA, C_TOTAL, C_YES, C_NO].map((c) =>
      `<fill><patternFill patternType="solid"><fgColor rgb="FF${c}"/><bgColor indexed="64"/></patternFill></fill>`),
  ];
  const xfs = styleList.map((s) => {
    const align = `<alignment horizontal="${s.align}" vertical="center"${s.wrap ? ' wrapText="1"' : ''}/>`;
    return `<xf numFmtId="${s.numFmt}" fontId="${s.font}" fillId="${s.fill}" borderId="1" xfId="0" ` +
      'applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">' + align + '</xf>';
  });
  return XML_HEAD + `<styleSheet xmlns="${NS}">` +
    '<numFmts count="1"><numFmt numFmtId="164" formatCode="0.##"/></numFmts>' +
    `<fonts count="3"><font><sz val="${SIZE}"/><color rgb="FF${C_TEXT}"/><name val="${FONT}"/></font>` +
    `<font><b/><sz val="${SIZE}"/><color rgb="FF${C_TEXT}"/><name val="${FONT}"/></font>` +
    `<font><b/><sz val="${SIZE}"/><color rgb="FF${C_HEAD_FG}"/><name val="${FONT}"/></font></fonts>` +
    `<fills count="${fills.length}">${fills.join('')}</fills>` +
    `<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border>` +
    `<border><left style="thin"><color rgb="FF${C_GRID}"/></left><right style="thin"><color rgb="FF${C_GRID}"/></right>` +
    `<top style="thin"><color rgb="FF${C_GRID}"/></top><bottom style="thin"><color rgb="FF${C_GRID}"/></bottom><diagonal/></border></borders>` +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    `<cellXfs count="${xfs.length}">${xfs.join('')}</cellXfs>` +
    '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>';
}

export function buildWorkbook(sheets, meta = null) {
  const styleIndex = new Map();
  const styleList = [];
  const styleOf = (font, fill, align, numFmt, wrap) => {
    const key = `${font}|${fill}|${align}|${numFmt}|${wrap ? 1 : 0}`;
    if (!styleIndex.has(key)) { styleIndex.set(key, styleList.length); styleList.push({ font, fill, align, numFmt, wrap }); }
    return styleIndex.get(key);
  };
  const HEAD = styleOf(2, 2, 'center', 0, true);

  const all = [...sheets];
  if (meta && Object.keys(meta).length) all.push({ name: '说明', meta: true, entries: Object.entries(meta) });

  const sheetXmls = all.map((sheet) => {
    if (sheet.meta) {
      const rows = sheet.entries.map(([k, v], i) => {
        const r = i + 1;
        const a = `<c r="A${r}" s="${styleOf(1, 0, 'left', 0, false)}" t="inlineStr"><is><t>${esc(k)}</t></is></c>`;
        const b = `<c r="B${r}" s="${styleOf(0, 0, 'left', 0, false)}" t="inlineStr"><is><t>${esc(v)}</t></is></c>`;
        return `<row r="${r}" ht="${ROW_H}" customHeight="1">${a}${b}</row>`;
      });
      return XML_HEAD + `<worksheet xmlns="${NS}"><sheetViews><sheetView showGridLines="0" workbookViewId="0"/></sheetViews>` +
        `<sheetFormatPr defaultRowHeight="${ROW_H}"/><cols><col min="1" max="1" width="20" customWidth="1"/>` +
        `<col min="2" max="2" width="88" customWidth="1"/></cols><sheetData>${rows.join('')}</sheetData></worksheet>`;
    }
    const cols = sheet.cols;
    const cells = [];
    cells.push(`<row r="1" ht="${HEAD_H}" customHeight="1">` + cols.map((c, ci) =>
      `<c r="${colLetter(ci + 1)}1" s="${HEAD}" t="inlineStr"><is><t>${esc(c.header)}</t></is></c>`).join('') + '</row>');
    sheet.rows.forEach((row, ri0) => {
      const ri = ri0 + 2;
      const isTotal = ['author', 'month', 'display'].some((k) => String(row[k] ?? '').includes('合计'));
      const tds = [];
      cols.forEach((c, ci) => {
        const v = row[c.key];
        if (v === undefined || v === null || v === '') return;
        const numeric = typeof v === 'number' && Number.isFinite(v);
        let fill = isTotal ? 4 : c.key === 'has_worklog' ? (v === 'Y' ? 5 : 6) : ri % 2 === 0 ? 3 : 0;
        const align = numeric ? 'right' : CENTER_KEYS.has(c.key) ? 'center' : 'left';
        const s = styleOf(isTotal ? 1 : 0, fill, align, numeric ? 164 : 0, false);
        const ref = `${colLetter(ci + 1)}${ri}`;
        tds.push(numeric ? `<c r="${ref}" s="${s}"><v>${v}</v></c>`
          : `<c r="${ref}" s="${s}" t="inlineStr"><is><t>${esc(v)}</t></is></c>`);
      });
      cells.push(`<row r="${ri}" ht="${ROW_H}" customHeight="1">${tds.join('')}</row>`);
    });
    const last = colLetter(cols.length);
    const filter = sheet.rows.length ? `<autoFilter ref="A1:${last}${sheet.rows.length + 1}"/>` : '';
    return XML_HEAD + `<worksheet xmlns="${NS}"><sheetViews><sheetView showGridLines="0" workbookViewId="0">` +
      '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>' +
      `<sheetFormatPr defaultRowHeight="${ROW_H}"/><cols>` +
      cols.map((c, ci) => `<col min="${ci + 1}" max="${ci + 1}" width="${c.width}" customWidth="1"/>`).join('') +
      `</cols><sheetData>${cells.join('')}</sheetData>${filter}</worksheet>`;
  });

  const entries = [];
  const overrides = all.map((_, i) =>
    `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('');
  entries.push(['[Content_Types].xml', Buffer.from(XML_HEAD +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    overrides +
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
    '</Types>', 'utf8')]);
  entries.push(['_rels/.rels', Buffer.from(XML_HEAD +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    `<Relationship Id="rId1" Type="${NS_R}/officeDocument" Target="xl/workbook.xml"/></Relationships>`, 'utf8')]);
  entries.push(['xl/workbook.xml', Buffer.from(XML_HEAD +
    `<workbook xmlns="${NS}" xmlns:r="${NS_R}"><sheets>` +
    all.map((s, i) => `<sheet name="${esc(s.name.slice(0, 31))}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('') +
    '</sheets></workbook>', 'utf8')]);
  entries.push(['xl/_rels/workbook.xml.rels', Buffer.from(XML_HEAD +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    all.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${NS_R}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('') +
    `<Relationship Id="rId${all.length + 1}" Type="${NS_R}/styles" Target="styles.xml"/></Relationships>`, 'utf8')]);
  all.forEach((_, i) => entries.push([`xl/worksheets/sheet${i + 1}.xml`, Buffer.from(sheetXmls[i], 'utf8')]));
  // styles.xml is built last so every referenced style index exists.
  entries.push(['xl/styles.xml', Buffer.from(stylesXml(styleList), 'utf8')]);
  return zipStore(entries);
}