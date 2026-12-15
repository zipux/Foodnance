// INTEGRATION — needs a running sandbox and writes to the local D1 and R2.
//   npm run build && npm run dev:sandbox     (in another terminal)
//   node tests/integration/export-data.test.mjs
//
// Settings → Your data: GET /api/export/invoice-files lists every uploaded page
// of every invoice, with its size, for the monthly ZIPs.
//   · the owner and managers get it; kitchen staff are refused
//   · only the business's own files, even if an invoice row names another's
//   · a multi-page invoice lists every page, the first upload first
//   · voided invoices are listed and marked
//   · each listed file opens through /api/files, the route the ZIP is built from
//   · the operator viewing as a customer gets that customer's files and name
import { suite } from '../helpers/assert.mjs';

const BASE = process.env.TEST_BASE_URL || 'http://localhost:3000';
const STAMP = Date.now().toString(36);

function jar() { return { cookies: {} }; }
function absorb(j, res) {
  const raw = res.headers.getSetCookie?.() ?? [res.headers.get('set-cookie')].filter(Boolean);
  for (const line of raw) {
    const [pair] = String(line).split(';'); const i = pair.indexOf('=');
    if (i > 0) j.cookies[pair.slice(0, i).trim()] = pair.slice(i + 1).trim();
  }
}
const cookieOf = j => Object.entries(j.cookies).filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join('; ');
async function call(method, path, body, j) {
  const cookie = cookieOf(j);
  const res = await fetch(`${BASE}${path}`, {
    method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  absorb(j, res);
  return { status: res.status, data: await res.json().catch(() => null) };
}
async function upload(j, name, text) {
  const fd = new FormData();
  fd.append('file', new Blob([text], { type: 'application/pdf' }), name);
  const res = await fetch(`${BASE}/api/upload`, { method: 'POST', body: fd, headers: { cookie: cookieOf(j) } });
  return (await res.json()).key;
}

const t = suite('integration/export-data');

// ── Setup: two businesses; the first has an owner, a manager and kitchen staff ──
const admin = jar();
const al = await call('POST', '/api/auth/login', { email: 'simoneisonni@gmail.com', password: 'correct-horse-battery' }, admin);
if (al.status !== 200) { console.error('\n  Cannot sign in as the local super-admin.\n'); process.exit(1); }

async function business(tag) {
  const email = `export-${tag}-${STAMP}@test.local`, pw = `export-${tag}-pw-1`;
  const org = await call('POST', '/api/admin/organizations',
    { name: `Export ${tag} ${STAMP}`, owner_email: email, owner_password: pw, owner_name: tag, plan: 'pro' }, admin);
  const id = org.data?.organization?.id;
  await call('POST', `/api/admin/organizations/${id}/review-mode`, { mode: 'direct' }, admin);
  await call('POST', `/api/admin/organizations/${id}/billing-exempt`, { exempt: true }, admin);
  const j = jar();
  await call('POST', '/api/auth/login', { email, password: pw }, j);
  return { id, j, name: `Export ${tag} ${STAMP}` };
}
const A = await business('a');
const B = await business('b');

async function join(role, tag) {
  const email = `export-${tag}-${STAMP}@test.local`;
  const inv = await call('POST', '/api/team/invite', { name: tag, email, role }, A.j);
  const j = jar();
  const acc = await call('POST', '/api/auth/accept-invite',
    { token: inv.data?.token, name: tag, email, password: `export-${tag}-pw-1`, agree: true }, j);
  return { j, ok: acc.status === 200 };
}
const mgr = await join('manager', 'manny');
const kit = await join('kitchen', 'kim');
t.check('setup: two businesses, a manager and kitchen staff', !!A.id && !!B.id && mgr.ok && kit.ok);

// A: a two-page invoice, a voided one, and one whose page list names B's file.
const a1 = await upload(A.j, 'page1.pdf', 'A page one');
const a2 = await upload(A.j, 'page2.jpg', 'A page two, longer');
const a3 = await upload(A.j, 'void.pdf', 'A voided');
const b1 = await upload(B.j, 'b.pdf', 'B secret');
t.check('uploads land in each business\'s own folder', a1.startsWith(`uploads/${A.id}/`) && b1.startsWith(`uploads/${B.id}/`));

const inv1 = await call('POST', '/api/tables/invoices', { vendor: 'Sysco', invoice_number: `X1-${STAMP}`, invoice_date: '2026-11-24',
  file_key: a1, parsed_data: JSON.stringify({ pages: [a1, a2] }) }, A.j);
const inv2 = await call('POST', '/api/tables/invoices', { vendor: 'Sysco', invoice_number: `X2-${STAMP}`, invoice_date: '2026-11-20', file_key: a3 }, A.j);
const inv3 = await call('POST', '/api/tables/invoices', { vendor: 'Nosy', invoice_number: `X3-${STAMP}`, invoice_date: '2026-10-02',
  file_key: b1, parsed_data: JSON.stringify({ pages: [b1] }) }, A.j);
const inv4 = await call('POST', '/api/tables/invoices', { vendor: 'No file', invoice_number: `X4-${STAMP}`, invoice_date: '2026-10-03' }, A.j);
await call('PATCH', `/api/tables/invoices/${inv2.data?.id}`, { status: 'Closed' }, A.j);
const voided = await call('POST', `/api/invoices/${inv2.data?.id}/void`, { reason: 'test' }, A.j);
t.check('setup: invoices made and one voided', [inv1, inv2, inv3, inv4].every(r => r.status === 201) && voided.status === 200,
  JSON.stringify([inv1.status, inv2.status, inv3.status, inv4.status, voided.status]));

t.section('who gets the list');
const kitList = await call('GET', '/api/export/invoice-files', null, kit.j);
t.check('kitchen staff are refused', kitList.status === 403 && 'permission_required' in (kitList.data || {}));
const mgrList = await call('GET', '/api/export/invoice-files', null, mgr.j);
t.check('a manager gets it', mgrList.status === 200);
const own = await call('GET', '/api/export/invoice-files', null, A.j);
t.check('the owner gets it', own.status === 200);
t.check('signed out: refused', (await call('GET', '/api/export/invoice-files', null, jar())).status === 401);

t.section('what is listed');
const list = own.data?.invoices || [];
const byId = id => list.find(i => i.id === id);
t.check('the business name comes with it', own.data?.org_name === A.name);
t.check('the two-page invoice lists both pages, first upload first',
  JSON.stringify(byId(inv1.data?.id)?.files?.map(f => f.key)) === JSON.stringify([a1, a2]));
t.check('each page has its size', byId(inv1.data?.id)?.files?.map(f => f.size).join(',') === `${'A page one'.length},${'A page two, longer'.length}`);
t.check('a voided invoice is listed and marked', byId(inv2.data?.id)?.voided === true);
t.check('another business\'s file is never listed', !byId(inv3.data?.id) && !JSON.stringify(list).includes(b1));
t.check('an invoice with no file is not listed', !byId(inv4.data?.id));
t.check('dates and names come through', byId(inv1.data?.id)?.invoice_date === '2026-11-24' && byId(inv1.data?.id)?.vendor === 'Sysco');
t.check('no AI reading is sent', !JSON.stringify(list).includes('parsed_data'));
t.check('the manager sees the same list', JSON.stringify(mgrList.data) === JSON.stringify(own.data));

t.section('the files open for the ZIP');
for (const f of byId(inv1.data?.id)?.files || []) {
  const r = await fetch(`${BASE}/api/files/${f.key}`, { headers: { cookie: cookieOf(mgr.j) } });
  const body = await r.text();
  t.check(`a manager can fetch ${f.key.split('/').pop()}`, r.ok && body.length === f.size);
}
const nosy = await fetch(`${BASE}/api/files/${b1}`, { headers: { cookie: cookieOf(A.j) } });
t.check('B\'s file stays closed to A', nosy.status === 404);

t.section('the operator, viewing as a customer');
const view = await call('POST', '/api/admin/view-as', { org_id: A.id }, admin);
const asA = await call('GET', '/api/export/invoice-files', null, admin);
t.check('viewing as A: A\'s list and name', view.status === 200 && asA.status === 200 && asA.data?.org_name === A.name
  && JSON.stringify(asA.data?.invoices) === JSON.stringify(own.data?.invoices));
await call('POST', '/api/admin/view-as', { org_id: null }, admin);

t.done();
