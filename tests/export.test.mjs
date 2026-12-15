// Settings → Your data (export.js): the ZIP and Excel writers, the file names
// inside the monthly invoice ZIPs, the Excel tabs, and the Settings markup the
// script needs. The server route is checked for its role rule.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { suite } from './helpers/assert.mjs';
import { loadBrowserModule } from './helpers/browser-module.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const t = suite('export');

const m = loadBrowserModule(['utils.js', 'export.js'], [
  'expCrc32', 'expZip', 'expXml', 'expColName', 'expSheetName', 'expSheetXml', 'expWorkbookEntries',
  'expCleanName', 'expToday', 'exportMonthFiles', 'exportGroupMonths', 'exportMonthLabel',
  'exportSizeLabel', 'exportPnlMonths', 'exportBuildSheets', 'buildLiveCostIndex',
]);

const enc = new TextEncoder();
const join8 = parts => {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};

// ── checksum and ZIP ──────────────────────────────────────────
t.section('ZIP file');
t.check('CRC-32 of "123456789" is the standard check value', m.expCrc32(enc.encode('123456789')) === 0xCBF43926);
t.check('CRC-32 of nothing is 0', m.expCrc32(new Uint8Array(0)) === 0);

const zip = join8(m.expZip([
  { name: 'a.txt', data: enc.encode('hello') },
  { name: '2026-11-24 Café Supplies 55.pdf', data: enc.encode('%PDF-1.4 test') },
], new Date(2026, 10, 24, 9, 30, 0)));
const dv = new DataView(zip.buffer);
t.check('starts with a local file header', dv.getUint32(0, true) === 0x04034b50);
const eocd = zip.length - 22;
t.check('ends with the end-of-archive record', dv.getUint32(eocd, true) === 0x06054b50);
t.check('the end record counts both files', dv.getUint16(eocd + 10, true) === 2);
const cdOffset = dv.getUint32(eocd + 16, true), cdSize = dv.getUint32(eocd + 12, true);
t.check('the directory sits right before the end record', cdOffset + cdSize === eocd);
t.check('the directory starts with a central header', dv.getUint32(cdOffset, true) === 0x02014b50);
t.check('the first file stores its checksum', dv.getUint32(14, true) === m.expCrc32(enc.encode('hello')));
t.check('names are flagged as UTF-8', (dv.getUint16(6, true) & 0x0800) !== 0);
{
  // The second file's local header, found through the directory.
  const second = cdOffset + 46 + 5;
  const localAt = dv.getUint32(second + 42, true);
  const nameLen = dv.getUint16(localAt + 26, true);
  const name = new TextDecoder().decode(zip.subarray(localAt + 30, localAt + 30 + nameLen));
  t.check('an accented name survives', name === '2026-11-24 Café Supplies 55.pdf', name);
  const body = new TextDecoder().decode(zip.subarray(localAt + 30 + nameLen, localAt + 30 + nameLen + 13));
  t.check('the file is stored as it is', body === '%PDF-1.4 test', body);
}

// ── Excel pieces ──────────────────────────────────────────────
t.section('Excel file');
t.check('XML text is escaped', m.expXml(`Tom & Jerry's <"best">`) === 'Tom &amp; Jerry&apos;s &lt;&quot;best&quot;&gt;');
t.check('control characters are removed', m.expXml('a\u0001b\u000Bc\td') === 'abc\td');
t.check('column A', m.expColName(0) === 'A');
t.check('column Z', m.expColName(25) === 'Z');
t.check('column AA', m.expColName(26) === 'AA');
t.check('column ZZ', m.expColName(701) === 'ZZ');
t.check('column AAA', m.expColName(702) === 'AAA');
t.check('tab names lose : / ? * [ ]', m.expSheetName('P&L [by] month/year?') === 'P&L -by- month-year-');
t.check('tab names stop at 31 characters', m.expSheetName('x'.repeat(40)).length === 31);

{
  const xml = m.expSheetXml({ name: 'T', cols: [{ title: 'Name' }, { title: 'Cost', type: 'money' }, { title: 'Pct', type: 'pct' }],
    rows: [['Flour', 12.5, 0.25], ['Salt & pepper', null, 'n/a']] });
  t.check('the header is bold (style 1)', xml.includes('<c r="A1" t="inlineStr" s="1">'));
  t.check('money is a number in dollars (style 2)', xml.includes('<c r="B2" s="2"><v>12.5</v></c>'));
  t.check('a percent is a number (style 3)', xml.includes('<c r="C2" s="3"><v>0.25</v></c>'));
  t.check('an empty cell is left out', !xml.includes('r="B3"'));
  t.check('text in a number column stays text', xml.includes('<c r="C3" t="inlineStr" s="3"><is><t xml:space="preserve">n/a</t></is></c>'));
  t.check('text is escaped', xml.includes('Salt &amp; pepper'));
  t.check('the header row is frozen', xml.includes('state="frozen"'));
  t.check('the filter covers every row', xml.includes('<autoFilter ref="A1:C3"/>'));
}
{
  const entries = m.expWorkbookEntries([
    { name: 'Products', cols: [{ title: 'A' }], rows: [['x']] },
    { name: 'Products', cols: [{ title: 'A' }], rows: [] },
  ]);
  const names = entries.map(e => e.name);
  t.check('the workbook has its required parts',
    ['[Content_Types].xml', '_rels/.rels', 'xl/workbook.xml', 'xl/_rels/workbook.xml.rels', 'xl/styles.xml',
     'xl/worksheets/sheet1.xml', 'xl/worksheets/sheet2.xml'].every(n => names.includes(n)));
  const wb = new TextDecoder().decode(entries.find(e => e.name === 'xl/workbook.xml').data);
  t.check('two tabs with one name get told apart', wb.includes('name="Products"') && wb.includes('name="Products (2)"'));
  t.check('a filtered tab has its hidden name', wb.includes('_xlnm._FilterDatabase') && wb.includes(`'Products'!$A$1:$A$2`));
}

// ── names inside the monthly ZIP ──────────────────────────────
t.section('invoice file names');
const invoices = [
  { id: 'i1', invoice_date: '2026-11-24', vendor: 'Sysco', invoice_number: '5520318', voided: false,
    files: [{ key: 'uploads/o1/aaa.pdf', size: 300000 }] },
  { id: 'i2', invoice_date: '2026-11-20', vendor: 'Sysco', invoice_number: '5519870', voided: true,
    files: [{ key: 'uploads/o1/bbb.PDF', size: 200000 }] },
  { id: 'i3', invoice_date: '2026-11-22', vendor: 'Fraser Valley Produce', invoice_number: '', voided: false,
    files: [{ key: 'uploads/o1/c1.jpg', size: 1000 }, { key: 'uploads/o1/c2.jpg', size: 2000 }] },
  { id: 'i4', invoice_date: '2026-11-24', vendor: 'Sysco', invoice_number: '5520318', voided: false,
    files: [{ key: 'uploads/o1/ddd.pdf', size: null }] },
  { id: 'i5', invoice_date: null, upload_date: '2026-10-02T10:00:00Z', vendor: 'A/B: "Foods"', invoice_number: '7?',
    voided: false, files: [{ key: 'uploads/o1/eee.png', size: 5 }] },
  { id: 'i6', invoice_date: null, upload_date: null, created_at: null, vendor: null, invoice_number: null,
    voided: false, files: [{ key: 'uploads/o1/fff', size: 7 }] },
];
const nov = m.exportMonthFiles(invoices.slice(0, 4));
const names = nov.map(f => f.name);
t.check('date, supplier and number', names.includes('2026-11-24 Sysco 5520318.pdf'), names.join(' | '));
t.check('a voided invoice says VOID', names.includes('2026-11-20 Sysco 5519870 VOID.pdf'));
t.check('no number says so', names.includes('2026-11-22 Fraser Valley Produce (no number) (page 1 of 2).jpg'));
t.check('every page of a multi-page invoice', names.includes('2026-11-22 Fraser Valley Produce (no number) (page 2 of 2).jpg'));
t.check('the same name twice gets (2)', names.includes('2026-11-24 Sysco 5520318 (2).pdf'));
t.check('in date order', names[0].startsWith('2026-11-20') && names[names.length - 1].startsWith('2026-11-24'));
t.check('each file keeps its invoice', nov.find(f => f.key === 'uploads/o1/bbb.PDF').invoice_id === 'i2');

const oct = m.exportMonthFiles([invoices[4]]);
t.check('no invoice date: the upload day, and bad characters go', oct[0].name === '2026-10-02 A-B- -Foods- 7-.png', oct[0].name);
const none = m.exportMonthFiles([invoices[5]]);
t.check('nothing known still gets a name', none[0].name === 'No date Unknown supplier (no number).bin', none[0].name);

const groups = m.exportGroupMonths(invoices);
t.check('months newest first, undated last', groups.map(g => g.month).join(',') === '2026-11,2026-10,', groups.map(g => g.month).join(','));
t.check('a month counts its invoices', groups[0].invoices === 4);
t.check('a month adds up the sizes it knows', groups[0].bytes === 503000);
t.check('size label in MB', m.exportSizeLabel(2.4 * 1024 * 1024) === '2.4 MB');
t.check('size label in KB', m.exportSizeLabel(503000) === '491 KB');
t.check('no size known', m.exportSizeLabel(0) === '—');
t.check('this month says so far', m.exportMonthLabel('2026-12', '2026-12-15') === 'December 2026 (so far)');
t.check('an earlier month', m.exportMonthLabel('2026-11', '2026-12-15') === 'November 2026');
t.check('the no-date row', m.exportMonthLabel('', '2026-12-15') === 'No date');
t.check('today is local, not UTC', m.expToday(new Date(2026, 11, 15, 23, 30)) === '2026-12-15');

// ── the P&L months ────────────────────────────────────────────
t.section('P&L months');
t.check('from the first invoice to this month',
  m.exportPnlMonths([{ invoice_date: '2026-09-14' }], [], '2026-12-15').join(',') === '2026-09,2026-10,2026-11,2026-12');
t.check('a voided invoice does not start it',
  m.exportPnlMonths([{ invoice_date: '2026-01-01', voided_at: 'x' }, { invoice_date: '2026-11-02' }], [], '2026-12-15').join(',') === '2026-11,2026-12');
t.check('a sales month can start it',
  m.exportPnlMonths([], [{ period: '2026-10' }], '2026-12-15').join(',') === '2026-10,2026-11,2026-12');
t.check('nothing yet: no months', m.exportPnlMonths([], [], '2026-12-15').length === 0);
t.check('at most 36 months', m.exportPnlMonths([{ invoice_date: '2020-01-05' }], [], '2026-12-15').length === 36);
t.check('the last of them is this month', m.exportPnlMonths([{ invoice_date: '2020-01-05' }], [], '2026-12-15').at(-1) === '2026-12');

// ── the tabs ──────────────────────────────────────────────────
t.section('Excel tabs');
const data = {
  generics: [{ id: 'g1', name: 'Flour', category: 'Dry goods', base_unit: 'kg' },
             { id: 'g2', name: 'Basil', category: 'Produce', base_unit: 'g' }],
  entries: [{ id: 'e1', generic_product_id: 'g1', supplier_name: 'Sysco', pack_qty: 20, pack_unit: 'kg',
              cost: 30, cost_per_unit: 1.5, qty_ordered: 1, purchase_date: '2026-11-02', invoice_ref: '55' }],
  inventory: [{ id: 'v1', item_id: 'g1', item_type: 'raw_material', item_name: 'Flour', quantity: 12, unit: 'kg' }],
  recipes: [{ id: 'r1', name: 'Dough', servings: 2, yield_unit: 'kg' }],
  recipeItems: [{ id: 'ri1', recipe_id: 'r1', product_id: 'g1', product_name: 'Flour', quantity: 1, unit: 'kg' },
                { id: 'ri2', recipe_id: 'r1', product_id: 'g2', product_name: 'Basil', quantity: 10, unit: 'g' }],
  finished: [{ id: 'f1', name: 'Pizza', selling_price: 10 }],
  fpItems: [{ id: 'fi1', finished_product_id: 'f1', item_type: 'recipe', ref_id: 'r1', ref_name: 'Dough', quantity: 0.5, unit: 'kg' }],
  suppliers: [{ id: 's1', name: 'Sysco' }],
  invoices: [{ id: 'i1', invoice_date: '2026-11-02', vendor: 'Sysco', invoice_number: '55', total: 31.5, status: 'Closed' }],
  invoiceLines: [{ id: 'l1', invoice_id: 'i1', vendor_item: 'FLOUR 20KG', generic_product_id: 'g1', qty: 1, price: 30, line_total: 30 }],
  stockLog: [{ id: 'sl2', item_name: 'Flour', change: -8, inventory_id: 'v1', moved_at: '2026-11-10T10:00:00Z', reason: 'Used' },
             { id: 'sl1', item_name: 'Flour', change: 20, inventory_id: 'v1', moved_at: '2026-11-02T10:00:00Z', reason: 'Invoice' }],
  notes: [],
};
const sheets = m.exportBuildSheets(data, { prices: true, today: '2026-12-15', province: 'BC',
  fileNames: new Map([['i1', ['2026-11-02 Sysco 55.pdf']]]) });
const tab = n => sheets.find(s => s.name === n);
const col = (s, title) => s.cols.findIndex(c => c.title === title);
t.check('the first tab explains the file', sheets[0].name === 'About this file');
t.check('the core tabs are there', ['Products', 'Price history', 'Suppliers', 'Invoices', 'Invoice lines', 'Recipes',
  'Dishes', 'Stock', 'Stock history'].every(n => tab(n)));
t.check('no P&L tab without P&L data', !tab('P&L by month'));
t.check('no staff, counts, sales or expenses tabs without that data',
  !tab('Staff') && !tab('Stock counts') && !tab('Sales') && !tab('Expenses') && !tab('Till sales'));

const cost = m.buildLiveCostIndex({ generics: data.generics, entries: data.entries, inventory: data.inventory,
  recipes: data.recipes, recipeItems: data.recipeItems, finishedProducts: data.finished, fpItems: data.fpItems, plan: '' });
const rTab = tab('Recipes');
t.check('a recipe costs what the app says', rTab.rows[0][col(rTab, 'Recipe cost today')] === Math.round(cost.recipe.get('r1').total_cost * 100) / 100,
  `${rTab.rows[0][col(rTab, 'Recipe cost today')]} vs ${cost.recipe.get('r1').total_cost}`);
t.check('a never-bought ingredient is flagged', rTab.rows[1][col(rTab, 'Note')].startsWith('Not bought yet'));
t.check('cost per unit made is per kg, as in the app', rTab.rows[0][col(rTab, 'per')] === 'kg'
  && rTab.rows[0][col(rTab, 'Cost per unit made')] === Math.round(cost.recipe.get('r1').cost_per_yield_unit * 1e4) / 1e4);
const dTab = tab('Dishes');
t.check('a dish costs what the app says', dTab.rows[0][col(dTab, 'Cost today')] === Math.round(cost.finished.get('f1').total_cost * 100) / 100);
t.check('food cost % is cost over price', Math.abs(dTab.rows[0][col(dTab, 'Food cost %')] - cost.finished.get('f1').total_cost / 10) < 0.0001);
t.check('the dish lists what it is made from', dTab.rows[0][col(dTab, 'Made from')] === 'Dough 0.5 kg');
const pTab = tab('Products');
t.check('a product shows the price it is costed at', pTab.rows.find(r => r[0] === 'Flour')[col(pTab, 'Cost used in recipes')] === 1.5);
t.check('a never-bought product says so', pTab.rows.find(r => r[0] === 'Basil')[col(pTab, 'Costed from')] === 'Not bought yet');
const iTab = tab('Invoices');
t.check('an invoice row names its file in the ZIP', iTab.rows[0][col(iTab, 'File name')] === '2026-11-02 Sysco 55.pdf');
t.check('BC tax columns are GST and PST', col(iTab, 'GST') > 0 && col(iTab, 'PST') > 0);
const hTab = tab('Stock history');
t.check('stock history is in recorded order', hTab.rows[0][2] === 20 && hTab.rows[1][2] === -8);
t.check('stock history carries the unit', hTab.rows[0][3] === 'kg');

const noPrices = m.exportBuildSheets(data, { prices: false, today: '2026-12-15' });
// The invoice tabs keep their amounts: they are the supplier's own paper.
const allTitles = noPrices.filter(s => s.name !== 'Invoices' && s.name !== 'Invoice lines').flatMap(s => s.cols.map(c => c.title));
t.check('without prices: no cost or price columns', !['Last price paid', 'Cost used in recipes', 'Line total', 'Price per unit',
  'Cost today', 'Recipe cost today', 'Cost per unit made', 'Selling price', 'Margin', 'Food cost %'].some(x => allTitles.includes(x)));
t.check('without prices: the first tab says so', noPrices[0].rows.some(r => r[0] === 'Prices and costs'));
t.check('without prices: invoice amounts stay, as on the invoice screens', noPrices.find(s => s.name === 'Invoices').cols.some(c => c.title === 'Total'));

const left = m.exportBuildSheets(data, { prices: true, left: [{ tab: 'Staff', why: 'Not part of your plan.' }] });
t.check('a left-out tab is listed with its reason', left[0].rows.some(r => r[0] === 'Left out: Staff' && r[1] === 'Not part of your plan.'));

// The whole workbook builds and zips.
const bytes = join8(m.expZip(m.expWorkbookEntries(sheets)));
t.check('the workbook zips', bytes.length > 2000 && new DataView(bytes.buffer).getUint32(0, true) === 0x04034b50);

// ── Settings markup and the server rule ───────────────────────
t.section('Settings page and server');
const html = readFileSync(join(ROOT, 'public', 'settings.html'), 'utf8');
const js = readFileSync(join(ROOT, 'public', 'static', 'export.js'), 'utf8');
const ids = [...js.matchAll(/getElementById\('([^']+)'\)/g)].map(x => x[1]);
for (const id of new Set(ids)) t.check(`settings.html has #${id}`, html.includes(`id="${id}"`));
t.check('the box starts hidden', /<section class="card hidden" id="dataCard">/.test(html));
t.check('export.js loads after utils.js', html.indexOf('/static/utils.js') < html.indexOf('/static/export.js'));
t.check('export.js is versioned', /\/static\/export\.js\?v=\d{8}-\d+/.test(html));

const src = readFileSync(join(ROOT, 'src', 'index.ts'), 'utf8');
const route = src.slice(src.indexOf("app.get('/api/export/invoice-files'"));
const body = route.slice(0, route.indexOf('\n})\n'));
t.check('the route exists', body.length > 100);
t.check('kitchen staff are refused', /teamRoleOf\(me\.role\) === 'kitchen'\) return permissionRefused/.test(body));
t.check('only this business\'s own files', body.includes('orgFromKey(k) === org'));
t.check('only this business\'s folder is listed', body.includes('prefix = `uploads/${orgSegment(org)}/`'));

t.done();
