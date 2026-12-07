import { computeDashboardMetrics, escapeHtml, rp } from './config.js';

export function sanitizeSpreadsheetCell(val) {
  if (val === null || val === undefined) return '';
  const str = String(val);
  if (/^\s*[=+\-@\t\r]/.test(str)) {
    return "'" + str;
  }
  return str;
}

function buildSummaryText({ dashboard }) {
  const m = computeDashboardMetrics(dashboard);
  if (m.isAdmin) {
    const retPart = m.totalSetorBalik > 0 ? ` | Setor Balik: ${rp(m.totalSetorBalik)}` : '';
    const rabPart = m.totalRab > 0 ? ` | Total Pagu RAB: ${rp(m.totalRab)}` : '';
    return `Modal: ${rp(m.totalModal)} | Belanja Riil: ${rp(m.totalBelanjaRiil)}${retPart} | Belum Reimburs: ${rp(m.belumReimburs)} | Sisa Bersih: ${rp(m.sisaBersih)}${rabPart}`;
  }
  const retPart = m.disetorBalik > 0 ? ` | Setor Balik: ${rp(m.disetorBalik)}` : '';
  return `Dana Diterima: ${rp(m.danaDiterima)} | Terpakai Kas PIC: ${rp(m.terpakaiPic)}${retPart} | Sisa Kas PIC: ${rp(m.sisaPic)} | Belum Reimburs: ${rp(m.belumReimburs)}`;
}

export function buildCsvContent({ rows, eventName, eventId, user, dashboard, exportDate }) {
  const totalFilter = rows.reduce((s, r) => s + Number(r.nominal || 0), 0);
  const esc = (v, isNum = false) => {
    if (isNum) return `"${Number(v || 0)}"`;
    const safe = sanitizeSpreadsheetCell(v);
    return '"' + safe.replace(/"/g, '""') + '"';
  };
  const sep = ';';
  const uName = user && user.nama ? user.nama : '-';
  const uRole = user && user.peran ? String(user.peran).toUpperCase() : '-';

  const meta = [
    ['LAPORAN PENGELUARAN EVENT — FINSTAGE (POWERED BY BAAM ENTERTAINMENT)'],
    ['Nama Event', eventName || eventId],
    ['Tanggal Ekspor', exportDate],
    ['Dicetak Oleh', `${uName} (${uRole})`],
    ['Ringkasan Kas', buildSummaryText({ dashboard })],
    []
  ];

  const header = [
    'No', 'Tanggal', 'Bidang', 'Kategori', 'Vendor / Toko', 'Keterangan',
    'Sumber Dana', 'Status Reimburs', 'Tgl Reimburs', 'Nominal (Rp)',
    'Link Nota', 'Link Bukti TF', 'Dicatat Oleh'
  ];

  const body = rows.map((e, i) => [
    i + 1,
    e.tanggal || '',
    e.bidang || '',
    e.kategori || '',
    e.vendor || '',
    e.keterangan || '',
    e.dibayar_dari || '',
    e.reimburs || '',
    e.tgl_reimburs || '',
    Number(e.nominal || 0),
    e.nota_url || '',
    e.bukti_reimburs_url || '',
    e.oleh || ''
  ]);

  const footer = ['', '', '', '', '', '', '', '', 'TOTAL', totalFilter, '', '', ''];

  const lines = [
    ...meta.map((row) => row.map((cell) => esc(cell, false)).join(sep)),
    header.map((cell) => esc(cell, false)).join(sep),
    ...body.map((row) =>
      row.map((cell, idx) => esc(cell, idx === 0 || idx === 9)).join(sep)
    ),
    footer.map((cell, idx) => esc(cell, idx === 9)).join(sep)
  ];

  return '\uFEFF' + lines.join('\r\n');
}

/* ==================== ZERO-DEPENDENCY OOXML (.XLSX) GENERATOR ==================== */

function xmlEscape(str) {
  return String(str == null ? '' : str)
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function colLetter(colIdxZero) {
  let n = colIdxZero + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

const CRC32_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    tbl[i] = c >>> 0;
  }
  return tbl;
})();

function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildZipStore(entries) {
  const encoder = new TextEncoder();
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const dataBytes = typeof entry.content === 'string' ? encoder.encode(entry.content) : entry.content;
    const sum = crc32(dataBytes);
    const len = dataBytes.length;

    const local = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true); // version needed
    lv.setUint16(6, 0x0800, true); // UTF-8 filename flag
    lv.setUint16(8, 0, true); // method 0 = Store
    lv.setUint16(10, 0, true);
    lv.setUint16(12, 0, true);
    lv.setUint32(14, sum, true);
    lv.setUint32(18, len, true);
    lv.setUint32(22, len, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    local.set(nameBytes, 30);

    localParts.push(local, dataBytes);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0, true);
    cv.setUint32(16, sum, true);
    cv.setUint32(20, len, true);
    cv.setUint32(24, len, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);

    centralParts.push(central);
    offset += local.length + len;
  }

  let centralSize = 0;
  for (const c of centralParts) centralSize += c.length;

  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  const totalSize = offset + centralSize + eocd.length;
  const out = new Uint8Array(totalSize);
  let pos = 0;
  for (const p of localParts) {
    out.set(p, pos);
    pos += p.length;
  }
  for (const p of centralParts) {
    out.set(p, pos);
    pos += p.length;
  }
  out.set(eocd, pos);
  return out;
}

export function buildXlsxBytes({ rows, eventName, eventId, user, dashboard, exportDate }) {
  const totalFilter = rows.reduce((s, r) => s + Number(r.nominal || 0), 0);
  const uName = user && user.nama ? user.nama : '-';
  const uRole = user && user.peran ? String(user.peran).toUpperCase() : '-';

  const headerCols = [
    'No', 'Tanggal', 'Bidang', 'Kategori', 'Vendor / Toko', 'Keterangan',
    'Sumber Dana', 'Reimburs', 'Tgl Reimburs', 'Nominal (Rp)',
    'Nota', 'Bukti TF', 'Dicatat Oleh'
  ];

  const colWidths = headerCols.map((h) => h.length);
  const trackWidth = (cIdx, val) => {
    const len = String(val == null ? '' : val).length;
    if (len > colWidths[cIdx]) colWidths[cIdx] = len;
  };

  const sheetRowsXml = [];
  const makeStrCell = (r, c, style, text) => {
    const safe = sanitizeSpreadsheetCell(text);
    const ref = `${colLetter(c)}${r}`;
    return `<c r="${ref}" s="${style}" t="inlineStr"><is><t>${xmlEscape(safe)}</t></is></c>`;
  };
  const makeNumCell = (r, c, style, num) => {
    const ref = `${colLetter(c)}${r}`;
    return `<c r="${ref}" s="${style}"><v>${Number(num || 0)}</v></c>`;
  };

  // Row 1: Title
  sheetRowsXml.push(
    `<row r="1">${makeStrCell(1, 0, 1, `LAPORAN PENGELUARAN EVENT — ${eventName || eventId}`)}</row>`
  );
  // Row 2: Metadata
  sheetRowsXml.push(
    `<row r="2">${makeStrCell(2, 0, 2, `FinStage • Powered by Baam Entertainment | Tanggal Ekspor: ${exportDate} | Dicetak oleh: ${uName} (${uRole})`)}</row>`
  );
  // Row 3: Summary
  sheetRowsXml.push(
    `<row r="3">${makeStrCell(3, 0, 2, buildSummaryText({ dashboard }))}</row>`
  );
  // Row 4: Blank
  sheetRowsXml.push(`<row r="4"/>`);

  // Row 5: Header
  const headerCells = headerCols.map((title, c) =>
    makeStrCell(5, c, c === 9 ? 4 : 3, title)
  );
  sheetRowsXml.push(`<row r="5">${headerCells.join('')}</row>`);

  // Data rows start at row 6
  rows.forEach((e, i) => {
    const r = 6 + i;
    const isOdd = i % 2 === 1;
    const textStyle = isOdd ? 6 : 5;
    const numStyle = isOdd ? 8 : 7;

    const values = [
      i + 1,
      e.tanggal || '',
      e.bidang || '',
      e.kategori || '',
      e.vendor || '',
      e.keterangan || '',
      e.dibayar_dari || '',
      e.reimburs || '',
      e.tgl_reimburs || '',
      Number(e.nominal || 0),
      e.nota_url || '',
      e.bukti_reimburs_url || '',
      e.oleh || ''
    ];

    const cells = values.map((val, c) => {
      trackWidth(c, c === 9 ? rp(val) : val);
      if (c === 0) return makeNumCell(r, c, textStyle, val);
      if (c === 9) return makeNumCell(r, c, numStyle, val);
      return makeStrCell(r, c, textStyle, val);
    });
    sheetRowsXml.push(`<row r="${r}">${cells.join('')}</row>`);
  });

  // Total row
  const totRow = 6 + rows.length;
  const totCells = [
    ...Array.from({ length: 8 }, (_, c) => makeStrCell(totRow, c, 9, '')),
    makeStrCell(totRow, 8, 9, 'TOTAL TERFILTER'),
    makeNumCell(totRow, 9, 10, totalFilter),
    ...Array.from({ length: 3 }, (_, idx) => makeStrCell(totRow, 10 + idx, 9, ''))
  ];
  sheetRowsXml.push(`<row r="${totRow}">${totCells.join('')}</row>`);

  const colsXml = colWidths
    .map((w, idx) => {
      const width = Math.min(44, Math.max(idx === 0 ? 6 : 11, w + 3));
      return `<col min="${idx + 1}" max="${idx + 1}" width="${width}" customWidth="1"/>`;
    })
    .join('');

  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>`;

  const rootRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;

  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Laporan FinStage" sheetId="1" r:id="rId1"/>
  </sheets>
</workbook>`;

  const workbookRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;

  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <numFmts count="1">
    <numFmt numFmtId="164" formatCode="#,##0"/>
  </numFmts>
  <fonts count="4">
    <font><sz val="11"/><color rgb="FF0F172A"/><name val="Calibri"/></font>
    <font><b/><sz val="14"/><color rgb="FF1B2F58"/><name val="Calibri"/></font>
    <font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>
    <font><b/><sz val="11"/><color rgb="FF0F172A"/><name val="Calibri"/></font>
  </fonts>
  <fills count="5">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF1B2F58"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFF8FAFC"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFFEF3C7"/></patternFill></fill>
  </fills>
  <borders count="3">
    <border><left/><right/><top/><bottom/><diagonal/></border>
    <border>
      <left style="thin"><color rgb="FFCBD5E1"/></left>
      <right style="thin"><color rgb="FFCBD5E1"/></right>
      <top style="thin"><color rgb="FFCBD5E1"/></top>
      <bottom style="thin"><color rgb="FFCBD5E1"/></bottom>
      <diagonal/>
    </border>
    <border>
      <left style="thin"><color rgb="FF334155"/></left>
      <right style="thin"><color rgb="FF334155"/></right>
      <top style="thin"><color rgb="FF334155"/></top>
      <bottom style="thin"><color rgb="FF334155"/></bottom>
      <diagonal/>
    </border>
  </borders>
  <cellStyleXfs count="1">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>
  </cellStyleXfs>
  <cellXfs count="11">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="2" fillId="2" borderId="2" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/>
    <xf numFmtId="0" fontId="2" fillId="2" borderId="2" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right"/></xf>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1"/>
    <xf numFmtId="0" fontId="0" fillId="3" borderId="1" xfId="0" applyFill="1" applyBorder="1"/>
    <xf numFmtId="164" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right"/></xf>
    <xf numFmtId="164" fontId="0" fillId="3" borderId="1" xfId="0" applyNumberFormat="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right"/></xf>
    <xf numFmtId="0" fontId="3" fillId="4" borderId="2" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right"/></xf>
    <xf numFmtId="164" fontId="3" fillId="4" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right"/></xf>
  </cellXfs>
</styleSheet>`;

  const sheet1Xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <cols>${colsXml}</cols>
  <sheetData>${sheetRowsXml.join('')}</sheetData>
</worksheet>`;

  return buildZipStore([
    { name: '[Content_Types].xml', content: contentTypesXml },
    { name: '_rels/.rels', content: rootRelsXml },
    { name: 'xl/workbook.xml', content: workbookXml },
    { name: 'xl/_rels/workbook.xml.rels', content: workbookRelsXml },
    { name: 'xl/styles.xml', content: stylesXml },
    { name: 'xl/worksheets/sheet1.xml', content: sheet1Xml }
  ]);
}

function isSafePrintImgUrl(url) {
  const u = String(url || '').trim();
  return /^(https?:\/\/|\/|data:image\/)/i.test(u);
}

export function buildLpjPrintHtml({
  rows,
  eventName,
  eventId,
  user,
  dashboard,
  exportDate,
  includePhotos = true
}) {
  const m = computeDashboardMetrics(dashboard);
  const totalFilter = rows.reduce((s, r) => s + Number(r.nominal || 0), 0);
  const uName = user && user.nama ? user.nama : '-';

  const adminExtra = [];
  if (m.totalSetorBalik > 0) adminExtra.push(`Setor Balik Kas PIC: <strong>${rp(m.totalSetorBalik)}</strong>`);
  if (m.totalRab > 0) adminExtra.push(`Total Pagu RAB: <strong>${rp(m.totalRab)}</strong>`);

  const picExtra = [];
  if (m.disetorBalik > 0) picExtra.push(`Setor Balik ke Kas Induk: <strong>${rp(m.disetorBalik)}</strong>`);

  const summaryHtml = m.isAdmin
    ? `<p>Total Modal: <strong>${rp(m.totalModal)}</strong> | Belanja Riil: <strong>${rp(m.totalBelanjaRiil)}</strong> | Belum Reimburs: <strong>${rp(m.belumReimburs)}</strong> | Tunai Kas Induk: <strong>${rp(m.sisaKasInduk)}</strong> | Sisa Kas Fisik: <strong>${rp(m.sisaFisik)}</strong> | Sisa Anggaran Bersih: <strong>${rp(m.sisaBersih)}</strong>${adminExtra.length ? ' | ' + adminExtra.join(' | ') : ''}</p>`
    : `<p>Dana Diterima: <strong>${rp(m.danaDiterima)}</strong> | Terpakai Kas PIC: <strong>${rp(m.terpakaiPic)}</strong>${picExtra.length ? ' | ' + picExtra.join(' | ') : ''} | Sisa Kas PIC: <strong>${rp(m.sisaPic)}</strong> | Belum Reimburs: <strong>${rp(m.belumReimburs)}</strong></p>`;

  const rabRows = m.isAdmin
    ? (Array.isArray(dashboard && dashboard.rabList) ? dashboard.rabList : [])
    : (dashboard && dashboard.rabBidang ? [dashboard.rabBidang] : []);

  const rabHtml = rabRows.length
    ? `
    <h3 style="margin:14px 0 4px; font-size:13px;">Ringkasan Pagu Anggaran (RAB vs Realisasi)</h3>
    <table>
      <thead>
        <tr>
          <th>Bidang</th>
          <th style="text-align:right;">Pagu RAB</th>
          <th style="text-align:right;">Realisasi (+Komitmen)</th>
          <th style="text-align:right;">Sisa Pagu</th>
          <th style="text-align:right;">Serapan</th>
        </tr>
      </thead>
      <tbody>
        ${rabRows
          .map((rb) => {
            const realisasi = rb.realisasi != null
              ? Number(rb.realisasi || 0)
              : Number(rb.terpakai || 0) + Number(rb.belumReimburs || 0);
            return `<tr>
              <td>${escapeHtml(rb.bidang)}</td>
              <td style="text-align:right;">${rp(rb.pagu)}</td>
              <td style="text-align:right;">${rp(realisasi)}</td>
              <td style="text-align:right;">${rp(rb.sisa)}</td>
              <td style="text-align:right;">${Number(rb.persen || 0)}%</td>
            </tr>`;
          })
          .join('')}
      </tbody>
    </table>`
    : '';

  const photoCards = [];
  if (includePhotos) {
    rows.forEach((r, i) => {
      const rowNo = i + 1;
      const desc = `${r.vendor ? r.vendor + ' — ' : ''}${r.keterangan || r.kategori || '-'}`;
      if (isSafePrintImgUrl(r.nota_url)) {
        photoCards.push(`
          <div class="photo-card">
            <div class="photo-caption">
              <strong>#${rowNo} • Foto Nota</strong> (${escapeHtml(r.tanggal)})<br/>
              ${escapeHtml(r.bidang)} — ${escapeHtml(desc)}<br/>
              Nominal: <strong>${rp(r.nominal)}</strong> (${escapeHtml(r.dibayar_dari || '-')})
            </div>
            <img src="${escapeHtml(r.nota_url)}" alt="Nota #${rowNo}" />
          </div>`);
      }
      if (isSafePrintImgUrl(r.bukti_reimburs_url)) {
        photoCards.push(`
          <div class="photo-card">
            <div class="photo-caption">
              <strong>#${rowNo} • Bukti Transfer Reimburs</strong>${r.tgl_reimburs ? ` (${escapeHtml(r.tgl_reimburs)})` : ''}<br/>
              ${escapeHtml(r.bidang)} — ${escapeHtml(desc)}<br/>
              Nominal: <strong>${rp(r.nominal)}</strong>${r.oleh ? ` • ${escapeHtml(r.oleh)}` : ''}
            </div>
            <img src="${escapeHtml(r.bukti_reimburs_url)}" alt="Bukti Transfer #${rowNo}" />
          </div>`);
      }
    });
  }

  const photosHtml = photoCards.length
    ? `
    <div class="page-break"></div>
    <h3 style="margin:0 0 6px; font-size:15px;">Lampiran Foto Nota &amp; Bukti Transfer</h3>
    <p style="font-size:11px; margin:0 0 8px;">Total ${photoCards.length} lampiran bukti transaksi (${escapeHtml(eventName || eventId)}).</p>
    <div class="photo-grid">
      ${photoCards.join('')}
    </div>`
    : '';

  return `
    <h2>Laporan Pertanggungjawaban Keuangan — ${escapeHtml(eventName || eventId)}</h2>
    <p style="font-size:12px;">FinStage • Powered by Baam Entertainment | Dicetak: ${escapeHtml(exportDate)} oleh ${escapeHtml(uName)}</p>
    ${summaryHtml}
    ${rabHtml}
    <table>
      <thead>
        <tr><th>No</th><th>Tanggal</th><th>Bidang</th><th>Kategori</th><th>Vendor / Keterangan</th><th>Sumber</th><th>Dicatat Oleh</th><th style="text-align:right;">Nominal</th></tr>
      </thead>
      <tbody>
        ${rows.map((r, i) => `<tr>
          <td>${i + 1}</td>
          <td>${escapeHtml(r.tanggal)}</td>
          <td>${escapeHtml(r.bidang)}</td>
          <td>${escapeHtml(r.kategori)}</td>
          <td>${escapeHtml(r.vendor ? r.vendor + ' — ' : '')}${escapeHtml(r.keterangan || '')}</td>
          <td>${escapeHtml(r.dibayar_dari)}${r.reimburs ? ' (' + escapeHtml(r.reimburs) + ')' : ''}</td>
          <td>${escapeHtml(r.oleh || '-')}</td>
          <td style="text-align:right;">${rp(r.nominal)}</td>
        </tr>`).join('')}
        <tr>
          <th colspan="7" style="text-align:right;">TOTAL TERFILTER</th>
          <th style="text-align:right;">${rp(totalFilter)}</th>
        </tr>
      </tbody>
    </table>
    <div class="sig-grid">
      <div>
        <div>Mengetahui,</div>
        <strong>Ketua Pelaksana</strong>
        <div class="sig-space"></div>
        <div>( ______________________ )</div>
      </div>
      <div>
        <div>Diperiksa Oleh,</div>
        <strong>Bendahara</strong>
        <div class="sig-space"></div>
        <div>( ______________________ )</div>
      </div>
      <div>
        <div>Disusun Oleh,</div>
        <strong>PIC Bidang</strong>
        <div class="sig-space"></div>
        <div>( ${escapeHtml(uName)} )</div>
      </div>
    </div>
    ${photosHtml}
  `;
}

export function buildNeedsCsvContent(rows = []) {
  const escapeCell = (val) => {
    const safe = sanitizeSpreadsheetCell(val);
    return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  const headers = ['Nama Kebutuhan', 'Kategori', 'Jumlah', 'Satuan', 'Estimasi Biaya', 'PIC', 'Status'];
  const lines = [headers.map(escapeCell).join(',')];
  for (const row of Array.isArray(rows) ? rows : []) {
    const rawJumlah = Number(row?.jumlah);
    const jumlah = Number.isFinite(rawJumlah) && rawJumlah >= 1 ? Math.floor(rawJumlah) : 1;
    const satuan = String(row?.satuan || '').trim() || 'pcs';
    const est = Number(row?.estimasi_biaya || 0);
    const estimasi = Number.isFinite(est) && est >= 0 ? Math.round(est) : 0;
    const status = String(row?.status || '').toUpperCase() === 'COMPLETE' ? 'COMPLETE' : 'LISTED';
    const cells = [
      row?.nama_item ?? '',
      row?.kategori || 'Umum',
      jumlah,
      satuan,
      estimasi,
      row?.dibuat_oleh || row?.bidang || '-',
      status
    ];
    lines.push(cells.map(escapeCell).join(','));
  }
  return `\uFEFF${lines.join('\r\n')}`;
}

export function triggerBlobDownload(blob, filename) {
  const blobUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = blobUrl;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(blobUrl), 5000);
}
