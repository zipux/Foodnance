/* ===== export.js — Settings → Your data ===== */
//
// "Download my data": one Excel file of everything, and the invoice photos and
// PDFs as one ZIP per month. Both are built here, in the browser:
//  - the Excel file from the same lists the app's own pages read, costed with
//    buildLiveCostIndex() and summed with periodProfitSummary() (utils.js), so
//    its numbers are the app's numbers;
//  - each ZIP from /api/files/…, the route the invoice screen opens a photo
//    with, so its ownership check is the one that already guards every photo.
// The server lists the files (/api/export/invoice-files) and decides who sees
// this box at all: the owner and managers.
//
// What a role cannot see in the app stays out of the file. The server refuses
// those lists (P&L tables, stock counts, till sales) and the tab is left out,
// with the reason written on the first tab. Prices are hidden on screen only
// (fmt() in utils.js), so without "See prices and costs" the price and cost
// columns are left out here too; invoice amounts stay, as on the invoice
// screens, because they are the supplier's own paper.
//
// Needs utils.js loaded first (apiGet, apiGetAll, buildLiveCostIndex,
// periodProfitSummary, purchasesNewestFirst, entryPackFacts, scalePriceUnit,
// liveProductLineCost, liveRecipeLineCost, roleAllows, taxNames).

// ── ZIP (stored, no compression) ─────────────────────────────────────────
// Photos and PDFs are already compressed, and an .xlsx is a ZIP too: storing
// keeps this short and fast. Each file's size and checksum are known before
// its header is written, so the archive needs no data descriptors and every
// unzip tool reads it.
const EXP_CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function expCrc32(bytes) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) c = EXP_CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

// entries: [{ name, data: Uint8Array }]. Returns the archive as a list of
// pieces, for new Blob(pieces): a month of photos is never copied into one
// big array.
function expZip(entries, when) {
  const d = when || new Date();
  const dosTime = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
  const dosDate = (Math.max(0, d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  const enc = new TextEncoder();
  const parts = [], central = [];
  let offset = 0;
  for (const e of entries) {
    const name = enc.encode(e.name);
    const data = e.data;
    const crc  = expCrc32(data);
    const head = new DataView(new ArrayBuffer(30));
    head.setUint32(0, 0x04034b50, true);
    head.setUint16(4, 20, true);
    head.setUint16(6, 0x0800, true);            // file names are UTF-8
    head.setUint16(8, 0, true);                 // stored
    head.setUint16(10, dosTime, true);
    head.setUint16(12, dosDate, true);
    head.setUint32(14, crc, true);
    head.setUint32(18, data.length, true);
    head.setUint32(22, data.length, true);
    head.setUint16(26, name.length, true);
    head.setUint16(28, 0, true);
    parts.push(new Uint8Array(head.buffer), name, data);

    const cen = new DataView(new ArrayBuffer(46));
    cen.setUint32(0, 0x02014b50, true);
    cen.setUint16(4, 20, true);
    cen.setUint16(6, 20, true);
    cen.setUint16(8, 0x0800, true);
    cen.setUint16(10, 0, true);
    cen.setUint16(12, dosTime, true);
    cen.setUint16(14, dosDate, true);
    cen.setUint32(16, crc, true);
    cen.setUint32(20, data.length, true);
    cen.setUint32(24, data.length, true);
    cen.setUint16(28, name.length, true);
    cen.setUint32(42, offset, true);
    central.push(new Uint8Array(cen.buffer), name);

    offset += 30 + name.length + data.length;
    if (offset > 0xFFFFFFFF) throw new Error('This download is too large for one ZIP file.');
  }
  const cdSize = central.reduce((s, p) => s + p.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, cdSize, true);
  end.setUint32(16, offset, true);
  return [...parts, ...central, new Uint8Array(end.buffer)];
}

// ── Excel (.xlsx) ─────────────────────────────────────────────────────────
// The smallest workbook Excel, Numbers and Google Sheets all open: one XML
// part per sheet, text as inline strings, three styles (bold header, dollars,
// percent). Dates stay as YYYY-MM-DD text, which sorts correctly everywhere.

// XML text: escaped, and without the control characters XML 1.0 forbids (an
// AI reading can carry one, and a single one makes Excel refuse the file).
function expXml(s) {
  return String(s ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function expColName(i) {
  let s = '';
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

// Excel's rule for a tab name: at most 31 characters, none of : \ / ? * [ ].
function expSheetName(name) {
  return String(name || 'Sheet').replace(/[:\\/?*\[\]]/g, '-').slice(0, 31) || 'Sheet';
}

const EXP_STYLE = { text: 0, head: 1, money: 2, pct: 3, num: 0 };

// sheet: { name, cols: [{ title, type: 'text'|'money'|'pct'|'num', width }], rows: [[…]] }
function expSheetXml(sheet) {
  const cols = sheet.cols;
  const cell = (v, type, ref, style) => {
    if (v === null || v === undefined || v === '') return '';
    if ((type === 'money' || type === 'pct' || type === 'num') && typeof v === 'number' && isFinite(v)) {
      return `<c r="${ref}"${style ? ` s="${style}"` : ''}><v>${v}</v></c>`;
    }
    // Excel refuses a file with more than 32,767 characters in one cell.
    const text = String(v).slice(0, 32767);
    return `<c r="${ref}" t="inlineStr"${style ? ` s="${style}"` : ''}><is><t xml:space="preserve">${expXml(text)}</t></is></c>`;
  };
  const rowsXml = [];
  rowsXml.push(`<row r="1">${cols.map((c, i) => cell(c.title, 'text', `${expColName(i)}1`, EXP_STYLE.head)).join('')}</row>`);
  sheet.rows.forEach((r, ri) => {
    const n = ri + 2;
    rowsXml.push(`<row r="${n}">${cols.map((c, i) =>
      cell(r[i], c.type || 'text', `${expColName(i)}${n}`, EXP_STYLE[c.type || 'text'])).join('')}</row>`);
  });
  const widths = cols.map((c, i) =>
    `<col min="${i + 1}" max="${i + 1}" width="${c.width || 14}" customWidth="1"/>`).join('');
  const last = `${expColName(Math.max(0, cols.length - 1))}${sheet.rows.length + 1}`;
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    + '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>'
    + `<cols>${widths}</cols>`
    + `<sheetData>${rowsXml.join('')}</sheetData>`
    + (sheet.rows.length && sheet.filter !== false ? `<autoFilter ref="A1:${last}"/>` : '')
    + '</worksheet>';
}

// sheets → the .xlsx file's entries, ready for expZip.
function expWorkbookEntries(sheets) {
  const enc = new TextEncoder();
  const x = s => enc.encode(s);
  const head = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const used = new Set();
  const names = sheets.map(s => {
    let n = expSheetName(s.name), k = 2;
    while (used.has(n.toLowerCase())) n = expSheetName(`${s.name.slice(0, 27)} (${k++})`);
    used.add(n.toLowerCase());
    return n;
  });
  const out = [];
  out.push({ name: '[Content_Types].xml', data: x(head
    + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    + '<Default Extension="xml" ContentType="application/xml"/>'
    + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
    + '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
    + sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')
    + '</Types>') });
  out.push({ name: '_rels/.rels', data: x(head
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
    + '</Relationships>') });
  out.push({ name: 'xl/workbook.xml', data: x(head
    + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
    + `<sheets>${names.map((n, i) => `<sheet name="${expXml(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets>`
    + (() => {
      // A filter needs its hidden name, or Excel repairs the file on opening.
      const dn = sheets.map((s, i) => s.rows.length && s.filter !== false
        ? `<definedName name="_xlnm._FilterDatabase" localSheetId="${i}" hidden="1">'${expXml(names[i].replace(/'/g, "''"))}'!$A$1:$${expColName(Math.max(0, s.cols.length - 1))}$${s.rows.length + 1}</definedName>`
        : '').join('');
      return dn ? `<definedNames>${dn}</definedNames>` : '';
    })()
    + '</workbook>') });
  out.push({ name: 'xl/_rels/workbook.xml.rels', data: x(head
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')
    + `<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>`
    + '</Relationships>') });
  out.push({ name: 'xl/styles.xml', data: x(head
    + '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    + '<numFmts count="2"><numFmt numFmtId="164" formatCode="&quot;$&quot;#,##0.00"/><numFmt numFmtId="165" formatCode="0.0%"/></numFmts>'
    + '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>'
    + '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>'
    + '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>'
    + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
    + '<cellXfs count="4">'
    + '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'
    + '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>'
    + '<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>'
    + '<xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>'
    + '</cellXfs>'
    + '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>'
    + '</styleSheet>') });
  sheets.forEach((s, i) => out.push({ name: `xl/worksheets/sheet${i + 1}.xml`, data: x(expSheetXml(s)) }));
  return out;
}

// ── Names ─────────────────────────────────────────────────────────────────
// A piece of a file name: no characters Windows or macOS refuse, no runs of
// spaces, not too long.
function expCleanName(s, max) {
  const t = String(s ?? '').replace(/[\\/:*?"<>|\u0000-\u001F]/g, '-').replace(/\s+/g, ' ').trim();
  return t.slice(0, max || 60).trim();
}

// Today as YYYY-MM-DD in this computer's own time (never toISOString, which
// is UTC and is tomorrow for an evening in Vancouver).
function expToday(d) {
  const t = d || new Date();
  return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`;
}

function expDate(s) {
  const m = String(s || '').match(/^\d{4}-\d{2}-\d{2}/);
  return m ? m[0] : '';
}

// The month an invoice's files belong to: the date on the invoice, else the
// day it was uploaded. '' when it has neither.
function exportInvoiceMonth(inv) {
  const d = expDate(inv.invoice_date) || expDate(inv.upload_date) || expDate(inv.created_at);
  return d ? d.slice(0, 7) : '';
}

// One month's files with their names inside the ZIP:
//   "2026-11-24 Sysco 5520318.pdf", "… (page 2 of 3).jpg", "… VOID.pdf",
//   "2026-11-22 Fraser Valley Produce (no number).jpg".
// The Excel file's Invoices tab uses the same names, so a row finds its photo.
function exportMonthFiles(invoices) {
  const sorted = invoices.slice().sort((a, b) => {
    const ka = [expDate(a.invoice_date) || expDate(a.upload_date) || expDate(a.created_at), a.vendor || '', a.invoice_number || '', a.id].join('\u0001');
    const kb = [expDate(b.invoice_date) || expDate(b.upload_date) || expDate(b.created_at), b.vendor || '', b.invoice_number || '', b.id].join('\u0001');
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  const taken = new Set();
  const out = [];
  for (const inv of sorted) {
    const date   = expDate(inv.invoice_date) || expDate(inv.upload_date) || expDate(inv.created_at) || 'No date';
    const vendor = expCleanName(inv.vendor, 50) || 'Unknown supplier';
    const number = expCleanName(inv.invoice_number, 30) || '(no number)';
    const files  = inv.files || [];
    files.forEach((f, i) => {
      const ext  = (String(f.key).match(/\.([A-Za-z0-9]{1,5})$/) || [])[1] || 'bin';
      let stem = `${date} ${vendor} ${number}`;
      if (files.length > 1) stem += ` (page ${i + 1} of ${files.length})`;
      if (inv.voided) stem += ' VOID';
      let name = `${stem}.${ext.toLowerCase()}`, k = 2;
      while (taken.has(name.toLowerCase())) name = `${stem} (${k++}).${ext.toLowerCase()}`;
      taken.add(name.toLowerCase());
      out.push({ invoice_id: inv.id, key: f.key, size: f.size, name });
    });
  }
  return out;
}

// The listing grouped by month, newest month first; '' (no date) last.
function exportGroupMonths(invoices) {
  const by = new Map();
  for (const inv of invoices || []) {
    const m = exportInvoiceMonth(inv);
    if (!by.has(m)) by.set(m, []);
    by.get(m).push(inv);
  }
  return [...by.entries()]
    .sort((a, b) => (a[0] === '' ? 1 : b[0] === '' ? -1 : a[0] < b[0] ? 1 : a[0] > b[0] ? -1 : 0))
    .map(([month, invs]) => {
      const files = exportMonthFiles(invs);
      const known = files.filter(f => typeof f.size === 'number');
      return { month, invoices: invs.length, files, bytes: known.reduce((s, f) => s + f.size, 0) };
    });
}

function exportMonthLabel(month, today) {
  if (!month) return 'No date';
  const [y, m] = month.split('-').map(Number);
  const label = new Date(y, m - 1, 1).toLocaleDateString('en-CA', { month: 'long', year: 'numeric' });
  return month === String(today || expToday()).slice(0, 7) ? `${label} (so far)` : label;
}

function exportSizeLabel(bytes) {
  if (!bytes) return '—';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  const mb = bytes / (1024 * 1024);
  return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
}

// ── The Excel file's tabs ─────────────────────────────────────────────────
const EXP_ITEM_TYPE = { raw_material: 'Product', batch: 'Batch', finished_product: 'Finished product' };

const expNum = v => {
  if (v === null || v === undefined || v === '') return null;
  const n = parseFloat(v);
  return isNaN(n) ? null : n;
};
const expRound = (n, p) => (n === null || n === undefined || !isFinite(n)) ? null : Math.round(n * 10 ** p) / 10 ** p;

// d: everything loaded (see exportLoadAll). opts: { prices, basis, today,
// orgName, planLabel, fileNames: Map(invoice id → [names]), left: [{ tab, why }] }.
// Pure, so it can be tested without a browser.
function exportBuildSheets(d, opts) {
  const o = opts || {};
  const prices = o.prices !== false;
  const sheets = [];
  const generics = d.generics || [];
  const gName = new Map(generics.map(g => [g.id, g.name]));
  const cost = buildLiveCostIndex({
    generics, entries: d.entries || [], inventory: d.inventory || [],
    recipes: d.recipes || [], recipeItems: d.recipeItems || [],
    finishedProducts: d.finished || [], fpItems: d.fpItems || [],
    plan: o.plan || '',
  });
  const unitPrice = (cpu, unit) => {
    const s = scalePriceUnit(cpu, unit);
    return { cost: expRound(s.cost, 4), unit: s.unit };
  };
  const tax = taxNames(o.province);

  // About this file
  const about = [
    ['Business', o.orgName || ''],
    ['Downloaded', o.downloadedAt || o.today || ''],
    ['Plan', o.planLabel || ''],
    ['Recipe and dish costs', 'At today’s prices, worked out the same way as in the app.'],
  ];
  if (d.pnl) about.push(['P&L food and drinks', o.basis === 'cogs'
    ? 'What was used, from your stock counts, where the counts allow (your P&L page setting).'
    : 'What was bought (your P&L page setting).']);
  if (!prices) about.push(['Prices and costs', 'Left out: not part of your role.']);
  for (const l of o.left || []) about.push([`Left out: ${l.tab}`, l.why]);
  for (const n of d.notes || []) about.push([n.tab, n.text]);
  about.push(['Invoice photos and PDFs', 'Download them by month in Settings → Your data.']);
  sheets.push({ name: 'About this file', filter: false,
    cols: [{ title: 'About this file', width: 28 }, { title: '', width: 90 }], rows: about });

  // Products
  {
    const byProduct = new Map();
    for (const e of d.entries || []) {
      if (!byProduct.has(e.generic_product_id)) byProduct.set(e.generic_product_id, []);
      byProduct.get(e.generic_product_id).push(e);
    }
    const cols = [
      { title: 'Product', width: 30 }, { title: 'Category', width: 22 }, { title: 'Archived', width: 10 },
      { title: 'Last bought', width: 12 }, { title: 'Supplier', width: 24 },
    ];
    if (prices) cols.push(
      { title: 'Last price paid', type: 'money', width: 15 }, { title: 'per', width: 8 },
      { title: 'Cost used in recipes', type: 'money', width: 19 }, { title: 'per', width: 8 },
      { title: 'Costed from', width: 20 });
    const rows = generics.slice().sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''))).map(g => {
      const last = purchasesNewestFirst(byProduct.get(g.id) || [])[0];
      const row = [g.name || '', g.category || '', g.deleted_at ? 'Yes' : '',
        last ? expDate(last.purchase_date) : '', last ? (last.supplier_name || '') : ''];
      if (prices) {
        const lp = last ? unitPrice(entryPackFacts(last).cost_per_unit, entryPackFacts(last).pack_unit) : null;
        const pc = cost.product.get(g.id);
        const cu = pc && pc.priced ? unitPrice(pc.cost_per_unit, pc.pack_unit) : null;
        row.push(lp ? lp.cost : null, lp ? lp.unit : '', cu ? cu.cost : null, cu ? cu.unit : '',
          !pc || !pc.priced ? 'Not bought yet'
            : pc.basis === COST_BASIS_LATEST ? 'Latest invoice' : 'Oldest stock first');
      }
      return row;
    });
    sheets.push({ name: 'Products', cols, rows });
  }

  // Price history: every purchase that counts. Voided invoices' lines are on
  // the Invoice lines tab, marked.
  {
    const cols = [
      { title: 'Date', width: 12 }, { title: 'Product', width: 30 }, { title: 'Supplier', width: 24 },
      { title: 'Supplier’s name for it', width: 30 }, { title: 'Brand', width: 14 }, { title: 'Invoice #', width: 14 },
      { title: 'Qty', type: 'num', width: 8 }, { title: 'Pack', width: 12 },
    ];
    if (prices) cols.push({ title: 'Line total', type: 'money', width: 13 },
      { title: 'Price per unit', type: 'money', width: 14 }, { title: 'per', width: 8 });
    const rows = purchasesNewestFirst(d.entries || []).map(e => {
      const f = entryPackFacts(e);
      const row = [expDate(e.purchase_date), gName.get(e.generic_product_id) || e.generic_product_name || '',
        e.supplier_name || '', e.vendor_item_name || '', e.brand || '', e.invoice_ref || '',
        expNum(e.qty_ordered), `${f.pack_qty} ${f.pack_unit}`];
      if (prices) {
        const up = unitPrice(f.cost_per_unit, f.pack_unit);
        row.push(expRound(f.cost, 2), up.cost, up.unit);
      }
      return row;
    });
    sheets.push({ name: 'Price history', cols, rows });
  }

  // Suppliers
  sheets.push({ name: 'Suppliers',
    cols: [{ title: 'Supplier', width: 30 }, { title: 'Contact', width: 22 }, { title: 'Email', width: 28 },
           { title: 'Notes', width: 40 }, { title: 'Added', width: 12 }],
    rows: (d.suppliers || []).slice().sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')))
      .map(s => [s.name || '', s.contact || '', s.email || '', s.notes || '', expDate(s.created_at)]) });

  // Invoices
  {
    const names = o.fileNames || new Map();
    const rows = (d.invoices || []).slice()
      .sort((a, b) => (expDate(b.invoice_date) || '').localeCompare(expDate(a.invoice_date) || ''))
      .map(i => [expDate(i.invoice_date), i.vendor || '', i.invoice_number || '',
        i.invoice_kind === 'expense' ? 'Yes' : '', i.invoice_kind === 'expense' ? (i.expense_category || '') : '', i.status || '',
        expNum(i.total), expNum(i.tax_gst), expNum(i.tax_pst), expNum(i.delivery), expNum(i.fuel_surcharge),
        expNum(i.deposit), expNum(i.credit), expNum(i.other_cost), i.other_desc || '',
        i.voided_at ? 'Yes' : '', i.void_reason || '', expDate(i.upload_date) || expDate(i.created_at),
        (names.get(i.id) || []).join('; ')]);
    sheets.push({ name: 'Invoices', rows, cols: [
      { title: 'Date', width: 12 }, { title: 'Supplier', width: 24 }, { title: 'Invoice #', width: 14 },
      { title: 'Expense bill', width: 12 }, { title: 'Expense category', width: 18 }, { title: 'Status', width: 16 },
      { title: 'Total', type: 'money', width: 12 }, { title: tax.fed, type: 'money', width: 10 },
      { title: tax.provOr, type: 'money', width: 10 }, { title: 'Delivery', type: 'money', width: 10 },
      { title: 'Fuel surcharge', type: 'money', width: 14 }, { title: 'Deposit', type: 'money', width: 10 },
      { title: 'Credit', type: 'money', width: 10 }, { title: 'Other', type: 'money', width: 10 },
      { title: 'Other (what)', width: 18 }, { title: 'Voided', width: 8 }, { title: 'Why voided', width: 22 },
      { title: 'Uploaded', width: 12 }, { title: 'File name', width: 50 },
    ] });
  }

  // Invoice lines
  {
    const inv = new Map((d.invoices || []).map(i => [i.id, i]));
    const rows = (d.invoiceLines || []).map(l => ({ l, i: inv.get(l.invoice_id) || {} }))
      .sort((a, b) => (expDate(b.i.invoice_date) || '').localeCompare(expDate(a.i.invoice_date) || ''))
      .map(({ l, i }) => [expDate(i.invoice_date), i.vendor || '', i.invoice_number || '',
        l.vendor_item || '', l.item_code || '', (l.generic_product_id && gName.get(l.generic_product_id)) || l.product_name || '',
        l.category || '', l.packaging || '', expNum(l.qty), expNum(l.price), expNum(l.line_total),
        i.voided_at ? 'Yes' : '']);
    sheets.push({ name: 'Invoice lines', rows, cols: [
      { title: 'Date', width: 12 }, { title: 'Supplier', width: 24 }, { title: 'Invoice #', width: 14 },
      { title: 'Written on invoice', width: 32 }, { title: 'Item code', width: 12 }, { title: 'Your product', width: 30 },
      { title: 'Category', width: 20 }, { title: 'Packaging', width: 14 }, { title: 'Qty', type: 'num', width: 8 },
      { title: 'Price', type: 'money', width: 11 }, { title: 'Line total', type: 'money', width: 12 },
      { title: 'Invoice voided', width: 14 },
    ] });
  }

  // Recipes: one row per ingredient, the recipe's total on its first row.
  {
    const items = new Map();
    for (const ri of d.recipeItems || []) {
      if (!items.has(ri.recipe_id)) items.set(ri.recipe_id, []);
      items.get(ri.recipe_id).push(ri);
    }
    const cols = [{ title: 'Recipe', width: 28 }, { title: 'Makes', width: 12 }, { title: 'Ingredient', width: 30 },
      { title: 'Quantity', type: 'num', width: 10 }, { title: 'Unit', width: 8 }];
    if (prices) cols.push({ title: 'Cost today', type: 'money', width: 12 }, { title: 'Recipe cost today', type: 'money', width: 17 },
      { title: 'Cost per unit made', type: 'money', width: 18 }, { title: 'per', width: 8 }, { title: 'Note', width: 34 });
    const rows = [];
    for (const r of (d.recipes || []).slice().sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')))) {
      const rc = cost.recipe.get(r.id);
      const lines = items.get(r.id) || [];
      const makes = `${expNum(r.servings) ?? ''} ${r.yield_unit || ''}`.trim();
      const total = rc && !rc.uncostable ? expRound(rc.total_cost, 2) : null;
      // Per kg or L rather than per g or ml, as the app shows it (scalePriceUnit).
      const perYield = rc && !rc.uncostable && rc.cost_per_yield_unit != null
        ? unitPrice(rc.cost_per_yield_unit, r.yield_unit) : null;
      (lines.length ? lines : [null]).forEach((ri, i) => {
        const row = [r.name || '', i === 0 ? makes : '', ri ? (gName.get(ri.product_id) || ri.product_name || '') : '',
          ri ? expNum(ri.quantity) : null, ri ? (ri.unit || '') : ''];
        if (prices) {
          let lineCost = null, note = '';
          if (ri) {
            const pc = cost.product.get(ri.product_id);
            const c = liveProductLineCost(pc, ri.quantity, ri.unit);
            if (c === null || isNaN(c)) note = 'Can’t be costed: the units don’t match';
            else { lineCost = expRound(c, 2); if (pc && pc.priced === false) note = 'Not bought yet: counted as $0'; }
          }
          if (i === 0 && rc && rc.uncostable) note = note || 'Recipe total left blank: a line can’t be costed';
          row.push(lineCost, i === 0 ? total : null, i === 0 && perYield ? perYield.cost : null,
            i === 0 && perYield ? perYield.unit : '', note);
        }
        rows.push(row);
      });
    }
    sheets.push({ name: 'Recipes', cols, rows });
  }

  // Dishes (finished products)
  {
    const items = new Map();
    for (const fi of d.fpItems || []) {
      if (!items.has(fi.finished_product_id)) items.set(fi.finished_product_id, []);
      items.get(fi.finished_product_id).push(fi);
    }
    const recipeName = new Map((d.recipes || []).map(r => [r.id, r.name]));
    const cols = [{ title: 'Dish', width: 28 }];
    if (prices) cols.push({ title: 'Selling price', type: 'money', width: 13 }, { title: 'Cost today', type: 'money', width: 12 },
      { title: 'Food cost %', type: 'pct', width: 12 }, { title: 'Margin', type: 'money', width: 11 });
    cols.push({ title: 'Made from', width: 70 });
    if (prices) cols.push({ title: 'Note', width: 34 });
    const rows = (d.finished || []).slice().sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''))).map(fp => {
      const fc = cost.finished.get(fp.id);
      const madeFrom = (items.get(fp.id) || []).map(fi => {
        const nm = fi.item_type === 'recipe' ? (recipeName.get(fi.ref_id) || fi.ref_name) : (gName.get(fi.ref_id) || fi.ref_name);
        return `${nm || ''} ${expNum(fi.quantity) ?? ''} ${fi.unit || ''}`.replace(/\s+/g, ' ').trim();
      }).join('; ');
      const row = [fp.name || ''];
      if (prices) {
        const selling = expNum(fp.selling_price);
        const ok = fc && !fc.uncostable;
        row.push(selling, ok ? expRound(fc.total_cost, 2) : null,
          ok && selling > 0 ? expRound(fc.total_cost / selling, 4) : null,
          ok ? expRound(fc.profit, 2) : null);
      }
      row.push(madeFrom);
      if (prices) row.push(fc && fc.uncostable ? 'Cost left blank: a line can’t be costed'
        : fc && fc.unpriced ? 'Something in it is not bought yet: counted as $0' : '');
      return row;
    });
    sheets.push({ name: 'Dishes', cols, rows });
  }

  // P&L by month: periodProfitSummary, the P&L page's own sum, one month at a time.
  if (d.pnl) {
    const rows = d.pnl.months.map(({ month, costs }) => {
      const p = periodProfitSummary([month], {
        costs, sales_rows: d.salesMonthly || [], one_offs: d.oneOffs || [],
        fixed: d.fixed || [], spread: d.spread || [], labor: d.labor || [],
      }, o.basis === 'cogs' ? 'cogs' : 'purchases');
      const has = p.hasSales;
      return [month, has ? expRound(p.sales, 2) : null, expRound(p.cogsTotal, 2),
        has ? expRound(p.cogsTotal / p.sales, 4) : null, expRound(p.running - p.laborTotal, 2),
        expRound(p.laborTotal, 2), has ? expRound(p.net, 2) : null,
        p.useCogs ? 'Used (stock counts)' : 'Bought',
        !has ? 'No sales for this month yet' : p.salesByMonth[0].source === 'pos' ? 'Till file' : 'Typed in'];
    });
    sheets.push({ name: 'P&L by month', rows, cols: [
      { title: 'Month', width: 10 }, { title: 'Sales', type: 'money', width: 13 },
      { title: 'Food and drinks', type: 'money', width: 15 }, { title: 'Food cost %', type: 'pct', width: 12 },
      { title: 'Running costs', type: 'money', width: 14 }, { title: 'Labour', type: 'money', width: 12 },
      { title: 'Profit', type: 'money', width: 13 }, { title: 'Food and drinks counted as', width: 24 },
      { title: 'Sales', width: 26 },
    ] });
  }

  // Stock now
  sheets.push({ name: 'Stock',
    cols: [{ title: 'Item', width: 30 }, { title: 'Type', width: 16 }, { title: 'Category', width: 22 },
           { title: 'On hand', type: 'num', width: 10 }, { title: 'Unit', width: 8 }, { title: 'Lot', width: 12 }],
    rows: (d.inventory || []).slice().sort((a, b) => String(a.item_name || '').localeCompare(String(b.item_name || '')))
      .map(r => [r.item_name || '', EXP_ITEM_TYPE[r.item_type] || r.item_type || '', r.category || '',
        expNum(r.quantity), r.unit || '', r.lot_number || '']) });

  // Stock counts
  if (d.stockTakes) {
    const takes = new Map(d.stockTakes.map(s => [s.id, s]));
    const rows = (d.stockTakeItems || []).map(it => ({ it, s: takes.get(it.stock_take_id) || {} }))
      .sort((a, b) => (expDate(b.s.count_date || b.s.started_at) || '').localeCompare(expDate(a.s.count_date || a.s.started_at) || ''))
      .map(({ it, s }) => [expDate(s.count_date || s.started_at), s.status || '', it.item_name || '', it.category || '',
        it.unit || '', expNum(it.expected_qty), expNum(it.counted_qty), expNum(it.variance), it.reason || it.reason_code || '']);
    sheets.push({ name: 'Stock counts', rows, cols: [
      { title: 'Count date', width: 12 }, { title: 'Status', width: 12 }, { title: 'Item', width: 30 },
      { title: 'Category', width: 20 }, { title: 'Unit', width: 8 }, { title: 'Expected', type: 'num', width: 10 },
      { title: 'Counted', type: 'num', width: 10 }, { title: 'Difference', type: 'num', width: 11 }, { title: 'Reason', width: 30 },
    ] });
  }

  // Stock history, in the order it was recorded (the server lists newest first).
  {
    const unitOf = new Map((d.inventory || []).map(r => [r.id, r.unit]));
    const rows = (d.stockLog || []).slice().reverse().map(l => [
      String(l.moved_at || '').replace('T', ' ').slice(0, 16), l.item_name || '', expNum(l.change), unitOf.get(l.inventory_id) || '',
      l.reason || '', l.reason_code || '', l.note || '', l.lot_number || '']);
    sheets.push({ name: 'Stock history', rows, cols: [
      { title: 'When', width: 17 }, { title: 'Item', width: 30 }, { title: 'Change', type: 'num', width: 10 },
      { title: 'Unit', width: 8 }, { title: 'Reason', width: 20 }, { title: 'Reason code', width: 14 },
      { title: 'Note', width: 34 }, { title: 'Lot', width: 12 },
    ] });
  }

  // Sales typed in by month
  if (d.salesMonthly) {
    sheets.push({ name: 'Sales',
      cols: [{ title: 'Month', width: 10 }, { title: 'Total sales', type: 'money', width: 13 },
             { title: 'Food', type: 'money', width: 12 }, { title: 'Drinks', type: 'money', width: 12 },
             { title: 'Counts as', width: 14 }, { title: 'Notes', width: 40 }],
      rows: d.salesMonthly.slice().sort((a, b) => String(b.period || '').localeCompare(String(a.period || '')))
        .map(s => [s.period || '', expNum(s.sales_total), expNum(s.food_sales), expNum(s.beverage_sales),
          s.revenue_source === 'manual' ? 'Typed in' : (s.revenue_source || ''), s.notes || '']) });
  }

  // Till sales: every item line of every uploaded till file
  if (d.tillLines) {
    sheets.push({ name: 'Till sales',
      cols: [{ title: 'Date', width: 12 }, { title: 'Time', width: 8 }, { title: 'Item on till', width: 30 },
             { title: 'Till category', width: 18 }, { title: 'Qty', type: 'num', width: 8 },
             { title: 'Gross', type: 'money', width: 11 }, { title: 'Discounts', type: 'money', width: 11 },
             { title: 'Net', type: 'money', width: 11 }, { title: 'Tax', type: 'money', width: 10 },
             { title: 'Taken off stock as', width: 28 }, { title: 'Till file', width: 28 }, { title: 'Voided', width: 8 }],
      rows: d.tillLines.map(l => [expDate(l.sold_date), l.sold_time || '', l.pos_item_name || '', l.pos_category || '',
        expNum(l.qty), expNum(l.gross_sales), expNum(l.discounts), expNum(l.net_sales), expNum(l.tax),
        l.target_name || '', l.file_name || '', l.voided_at || l.import_voided ? 'Yes' : '']) });
  }

  // Expenses and labour
  if (d.oneOffs) {
    const rows = [];
    for (const r of d.fixed || []) rows.push(['Every month', r.name || '',
      [r.start_period ? `from ${r.start_period}` : '', r.end_period ? `to ${r.end_period}` : ''].filter(Boolean).join(' ') || 'Every month',
      expNum(r.amount), r.active == null || Number(r.active) === 1 ? 'Yes' : 'No', r.notes || '']);
    for (const r of d.oneOffs) rows.push(['One-off', r.name || '', r.period || '', expNum(r.amount), '', r.notes || '']);
    for (const r of d.spread || []) rows.push(['Spread over months', r.name || '',
      `${expDate(r.start_date)} to ${expDate(r.end_date)}`, expNum(r.total_amount), '', r.notes || '']);
    for (const r of d.labor || []) rows.push(['Labour', r.name || '',
      `${expDate(r.start_date)} to ${expDate(r.end_date)}`, expNum(r.total_amount), '', r.notes || '']);
    sheets.push({ name: 'Expenses', rows, cols: [
      { title: 'Type', width: 18 }, { title: 'Expense', width: 28 }, { title: 'When', width: 26 },
      { title: 'Amount', type: 'money', width: 12 }, { title: 'Active', width: 8 }, { title: 'Notes', width: 40 },
    ] });
  }

  // Staff and certificates
  if (d.staff) {
    const certs = new Map();
    for (const sc of d.staffCerts || []) {
      if (!certs.has(sc.staff_id)) certs.set(sc.staff_id, []);
      certs.get(sc.staff_id).push(sc);
    }
    const rows = [];
    for (const s of d.staff.slice().sort((a, b) => String(a.full_name || '').localeCompare(String(b.full_name || '')))) {
      const base = [s.full_name || '', s.role || '', s.department || '', s.email || '', s.phone || '',
        expDate(s.hire_date), s.status || ''];
      const mine = certs.get(s.id) || [];
      if (!mine.length) rows.push([...base, '', '', '', '', '', s.notes || '']);
      for (const c of mine) rows.push([...base, c.cert_type_name || '', expDate(c.issue_date), expDate(c.expiry_date),
        c.issuer || '', c.cert_number || '', c.notes || s.notes || '']);
    }
    sheets.push({ name: 'Staff', rows, cols: [
      { title: 'Name', width: 24 }, { title: 'Role', width: 16 }, { title: 'Department', width: 16 },
      { title: 'Email', width: 26 }, { title: 'Phone', width: 16 }, { title: 'Hired', width: 12 },
      { title: 'Status', width: 10 }, { title: 'Certificate', width: 26 }, { title: 'Issued', width: 12 },
      { title: 'Expires', width: 12 }, { title: 'Issuer', width: 20 }, { title: 'Number', width: 16 }, { title: 'Notes', width: 30 },
    ] });
  }

  return sheets;
}

// ── Loading ───────────────────────────────────────────────────────────────
// A list the role or the plan does not include comes back 403; that tab is
// left out and the first tab says why. Anything else is a real failure.
async function expTry(load) {
  try { return { ok: true, data: await load() }; }
  catch (e) {
    if (e && e.status === 403 && e.payload && e.payload.upgrade_required) return { ok: false, why: 'Not part of your plan.' };
    if (e && e.status === 403 && e.payload && 'permission_required' in e.payload) return { ok: false, why: 'Not part of your role.' };
    throw e;
  }
}
const expRows = path => apiGetAll(path).then(r => r.data || []);

// The months the P&L tab covers: from the first invoice or sales month to
// this month, at most the last 36.
function exportPnlMonths(invoices, salesRows, today, max) {
  const firsts = [];
  for (const i of invoices || []) if (!i.voided_at && expDate(i.invoice_date)) firsts.push(expDate(i.invoice_date).slice(0, 7));
  for (const s of salesRows || []) if (/^\d{4}-\d{2}$/.test(String(s.period || ''))) firsts.push(s.period);
  const end = String(today || expToday()).slice(0, 7);
  if (!firsts.length) return [];
  let start = firsts.sort()[0];
  if (start > end) return [];
  const out = [];
  let [y, m] = start.split('-').map(Number);
  for (;;) {
    const k = `${y}-${String(m).padStart(2, '0')}`;
    out.push(k);
    if (k >= end) break;
    m++; if (m > 12) { m = 1; y++; }
  }
  return out.slice(-(max || 36));
}

async function exportLoadAll(progress) {
  const say = progress || (() => {});
  const d = { notes: [] }, left = [];
  say('Gathering your products, invoices and recipes…');
  [d.generics, d.entries, d.suppliers, d.invoices, d.invoiceLines, d.inventory,
   d.recipes, d.recipeItems, d.finished, d.fpItems, d.stockLog] = await Promise.all([
    expRows('tables/generic_products'), expRows('tables/product_entries'), expRows('tables/suppliers'),
    expRows('tables/invoices'), expRows('tables/invoice_lines'), expRows('tables/inventory'),
    expRows('tables/recipes'), expRows('tables/recipe_items'), expRows('tables/finished_products'),
    expRows('tables/finished_product_items'), expRows('tables/stock_log'),
  ]);

  say('Gathering stock counts, sales, expenses and staff…');
  const takes = await expTry(async () => ({ takes: await expRows('tables/stock_takes'), items: await expRows('tables/stock_take_items') }));
  if (takes.ok) { d.stockTakes = takes.data.takes; d.stockTakeItems = takes.data.items; }
  else left.push({ tab: 'Stock counts', why: takes.why });

  const money = await expTry(async () => ({
    sales: await expRows('tables/sales_monthly'), oneOffs: await expRows('tables/operating_expenses'),
    fixed: await expRows('tables/recurring_expenses'), spread: await expRows('tables/spread_expenses'),
    labor: await expRows('tables/labor_periods'),
  }));
  if (money.ok) {
    d.salesMonthly = money.data.sales; d.oneOffs = money.data.oneOffs; d.fixed = money.data.fixed;
    d.spread = money.data.spread; d.labor = money.data.labor;
  } else {
    left.push({ tab: 'P&L by month', why: money.why }, { tab: 'Sales', why: money.why }, { tab: 'Expenses', why: money.why });
  }

  const till = await expTry(async () => {
    const imports = (await apiGet('pos-imports')).data || [];
    // The till-files list answers at most 200 files, newest first.
    if (imports.length >= 200) d.notes.push({ tab: 'Till sales', text: 'Only the latest 200 till files. Write to hello@foodnance.com for older ones.' });
    const lines = [];
    for (const [n, imp] of imports.entries()) {
      say(`Gathering till sales: file ${n + 1} of ${imports.length}…`);
      const part = (await apiGet(`pos-imports/${encodeURIComponent(imp.id)}/lines`)).data || [];
      for (const l of part) lines.push({ ...l, file_name: imp.file_name || '', import_voided: !!imp.voided_at });
    }
    return lines;
  });
  if (till.ok) d.tillLines = till.data; else left.push({ tab: 'Till sales', why: till.why });

  const staff = await expTry(async () => ({ staff: await expRows('tables/staff'), certs: await expRows('tables/staff_certifications') }));
  if (staff.ok) { d.staff = staff.data.staff; d.staffCerts = staff.data.certs; }
  else left.push({ tab: 'Staff', why: staff.why });

  if (money.ok) {
    const months = exportPnlMonths(d.invoices, d.salesMonthly);
    if (exportPnlMonths(d.invoices, d.salesMonthly, undefined, 100000).length > months.length) {
      d.notes.push({ tab: 'P&L by month', text: `The last ${months.length} months. The P&L page shows any earlier month.` });
    }
    const out = [];
    for (let i = 0; i < months.length; i++) {
      say(`Adding up the P&L: month ${i + 1} of ${months.length}…`);
      out.push({ month: months[i], costs: await apiGet(`pnl?month=${months[i]}`) });
    }
    d.pnl = { months: out };
  }
  return { d, left };
}

// ── The Settings box ──────────────────────────────────────────────────────
let exportListing = null;     // /api/export/invoice-files
let exportMonths = [];        // exportGroupMonths(listing)
const EXPORT_MONTHS_SHOWN = 6;

function exportSave(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 60000);
}

function exportBase() {
  return expCleanName(exportListing && exportListing.org_name, 60) || 'My business';
}

function exportStatus(id, text, isError) {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = text || '';
  el.style.color = isError ? 'var(--danger)' : '';
}

async function exportDownloadXlsx() {
  const btn = document.getElementById('exportXlsxBtn');
  btn.disabled = true;
  try {
    const { d, left } = await exportLoadAll(t => exportStatus('exportXlsxStatus', t));
    exportStatus('exportXlsxStatus', 'Building the Excel file…');
    const fileNames = new Map();
    for (const m of exportMonths) for (const f of m.files) {
      if (!fileNames.has(f.invoice_id)) fileNames.set(f.invoice_id, []);
      fileNames.get(f.invoice_id).push(f.name);
    }
    let basis = 'purchases';
    try { if (localStorage.getItem('pnlBasis') === 'cogs') basis = 'cogs'; } catch (_) {}
    const now = new Date();
    const plan = window.__accountPlan || '';
    const sheets = exportBuildSheets(d, {
      prices: roleAllows('prices'), basis, plan, province: window.__province,
      orgName: (exportListing && exportListing.org_name) || '',
      planLabel: plan === 'pro' ? 'Pro' : plan ? 'Essential' : '',
      today: expToday(now),
      downloadedAt: `${expToday(now)} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`,
      fileNames, left,
    });
    const blob = new Blob(expZip(expWorkbookEntries(sheets), now),
      { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    exportSave(blob, `Foodnance – ${exportBase()} – ${expToday(now)}.xlsx`);
    exportStatus('exportXlsxStatus', left.length
      ? `Downloaded. Left out: ${left.map(l => l.tab).join(', ')} (the first tab says why).`
      : 'Downloaded.');
  } catch (e) {
    exportStatus('exportXlsxStatus', `Could not build the file: ${e.message || e}. Please try again.`, true);
  } finally {
    btn.disabled = false;
  }
}

async function exportDownloadMonth(month, btn) {
  const group = exportMonths.find(m => m.month === month);
  if (!group) return;
  document.querySelectorAll('#exportMonthsBody button').forEach(b => { b.disabled = true; });
  const entries = [];
  let missing = 0;
  try {
    for (let i = 0; i < group.files.length; i++) {
      const f = group.files[i];
      exportStatus('exportZipStatus', `${exportMonthLabel(month)}: adding file ${i + 1} of ${group.files.length}…`);
      const r = await fetch(`/api/files/${f.key}`);
      if (!r.ok) { missing++; continue; }
      entries.push({ name: f.name, data: new Uint8Array(await r.arrayBuffer()) });
    }
    if (!entries.length) {
      exportStatus('exportZipStatus', `None of the files for ${exportMonthLabel(month)} could be found. Please write to hello@foodnance.com.`, true);
      return;
    }
    const blob = new Blob(expZip(entries), { type: 'application/zip' });
    exportSave(blob, `Foodnance invoices – ${exportBase()} – ${month || 'no date'}.zip`);
    exportStatus('exportZipStatus', missing
      ? `Downloaded ${entries.length} files. ${missing} could not be found; please write to hello@foodnance.com.`
      : `Downloaded ${entries.length} files.`, missing > 0);
  } catch (e) {
    exportStatus('exportZipStatus', `Could not build the ZIP file: ${e.message || e}. Please try again.`, true);
  } finally {
    document.querySelectorAll('#exportMonthsBody button').forEach(b => { b.disabled = false; });
  }
}

function exportRenderMonths(showAll) {
  const body = document.getElementById('exportMonthsBody');
  const more = document.getElementById('exportMonthsMore');
  const list = showAll ? exportMonths : exportMonths.slice(0, EXPORT_MONTHS_SHOWN);
  if (!exportMonths.length) {
    document.getElementById('exportMonthsWrap').classList.add('hidden');
    document.getElementById('exportMonthsEmpty').classList.remove('hidden');
    more.classList.add('hidden');
    return;
  }
  body.innerHTML = list.map(m => `
    <tr>
      <td>${esc(exportMonthLabel(m.month))}</td>
      <td>${m.invoices}</td>
      <td class="export-size">${esc(exportSizeLabel(m.bytes))}</td>
      <td class="export-act"><button type="button" class="btn btn-secondary" data-month="${esc(m.month)}">Download ZIP</button></td>
    </tr>`).join('');
  more.classList.toggle('hidden', showAll || exportMonths.length <= EXPORT_MONTHS_SHOWN);
}

async function exportInit() {
  const card = document.getElementById('dataCard');
  if (!card) return;
  let r = null;
  try { r = await fetch('/api/export/invoice-files'); } catch (_) { r = null; }
  // 401/403: not signed in, or kitchen staff. They never see the box.
  if (r && (r.status === 401 || r.status === 403)) return;
  if (r && r.ok) {
    exportListing = await r.json();
  } else {
    // The owner or a manager still gets the Excel file; only the month list failed.
    exportListing = { org_name: '', invoices: [] };
    exportStatus('exportZipStatus', 'Could not load the list of invoice files. Please reload the page.', true);
  }
  exportMonths = exportGroupMonths(exportListing.invoices || []);
  document.getElementById('exportXlsxName').textContent =
    `Foodnance – ${exportBase()} – ${expToday()}.xlsx`;
  exportRenderMonths(false);
  card.classList.remove('hidden');

  document.getElementById('exportXlsxBtn').addEventListener('click', exportDownloadXlsx);
  document.getElementById('exportMonthsBody').addEventListener('click', e => {
    const b = e.target.closest('button[data-month]');
    if (b && !b.disabled) exportDownloadMonth(b.dataset.month, b);
  });
  document.getElementById('exportMonthsMore').addEventListener('click', e => {
    e.preventDefault();
    exportRenderMonths(true);
  });
}

document.addEventListener('DOMContentLoaded', exportInit);
