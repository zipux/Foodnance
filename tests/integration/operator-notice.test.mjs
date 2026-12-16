// INTEGRATION — needs a running sandbox and writes to the local D1.
//   npm run db:migrate:local   (once, for 0070)
//   npm run build && npm run dev:sandbox   (in another terminal)
//   npm run test:operator-notice
//
// "Invoices to check" — the email to the operator when a customer's upload
// waits in Processing (noticeInvoicesWaiting, migration 0070):
//   · a customer's upload into Processing tries to email, and the attempt is
//     recorded in operator_notices
//   · a failed email does not count as told: the next upload tries again
//   · once told, more uploads while those still wait send nothing
//   · when everything waiting has been dealt with, the next upload emails again
//   · releasing only the older ones: a later upload nobody was told about is
//     not left unannounced
//   · an email in flight (sending, < 10 minutes) blocks a second one; a stuck
//     one older than that does not
//   · the operator's own upload (viewing as) never emails
//   · an upload that goes straight to Action Required never emails
//
// The sandbox has no RESEND_API_KEY, so every real attempt ends 'failed' with
// "not set up"; a success is simulated by marking the row 'sent' in SQL. The
// email itself is checked on staging, where Resend is set up.
import { execFileSync } from 'node:child_process';
import { suite } from '../helpers/assert.mjs';

const BASE = process.env.TEST_BASE_URL || 'http://localhost:3000';
const STAMP = Date.now().toString(36);

function sql(q) {
  const out = execFileSync('npx', ['wrangler', 'd1', 'execute', 'invoicedb-production', '--local', '--json', '--command', q],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  return JSON.parse(out.slice(out.indexOf('[')))[0].results || [];
}
function jar() { return { cookies: {} }; }
function absorb(j, res) {
  const raw = res.headers.getSetCookie?.() ?? [res.headers.get('set-cookie')].filter(Boolean);
  for (const line of raw) {
    const [pair] = String(line).split(';'); const i = pair.indexOf('=');
    if (i > 0) j.cookies[pair.slice(0, i).trim()] = pair.slice(i + 1).trim();
  }
}
async function call(method, path, body, j) {
  const cookie = Object.entries(j.cookies).filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join('; ');
  const res = await fetch(`${BASE}${path}`, {
    method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  absorb(j, res);
  return { status: res.status, data: await res.json().catch(() => null) };
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
let n = 0;
const upload = (j) => call('POST', '/api/tables/invoices', {
  vendor: 'Notice Vendor', invoice_number: `N${++n}-${STAMP}`, total: 10 + n, status: 'Action Required',
  parsed_data: JSON.stringify({ vendor: 'Notice Vendor', total: 10 + n, items: [] }),
}, j);

const t = suite('integration/operator-notice');

// ── Setup ─────────────────────────────────────────────────────
const admin = jar();
const al = await call('POST', '/api/auth/login', { email: 'simoneisonni@gmail.com', password: 'correct-horse-battery' }, admin);
if (al.status !== 200) { console.error('\n  Cannot sign in as the local super-admin.\n'); process.exit(1); }
const EMAIL = `notice-${STAMP}@test.local`, PW = 'notice-owner-pw-1';
const o = await call('POST', '/api/admin/organizations', { name: `Notice ${STAMP}`, owner_email: EMAIL, owner_password: PW, owner_name: 'N' }, admin);
const orgId = o.data?.organization?.id;
if (!orgId) { console.error('\n  Could not create the test account:', JSON.stringify(o.data), '\n'); process.exit(1); }
const cust = jar();
await call('POST', '/api/auth/login', { email: EMAIL, password: PW }, cust);   // first sign-in → first month
let tableOk = true;
try { sql('SELECT 1 FROM operator_notices LIMIT 1'); } catch (_) { tableOk = false; }
if (!tableOk) { console.error('\n  operator_notices is missing — run npm run db:migrate:local (0070).\n'); process.exit(1); }

const notices = () => sql(`SELECT id, status, error, created_at FROM operator_notices WHERE org_id = '${orgId}' ORDER BY created_at, rowid`);
// The email runs after the response (waitUntil): give it a moment.
async function settle(expected) {
  for (let i = 0; i < 20; i++) {
    const rows = notices();
    if (expected !== undefined && rows.length >= expected && !rows.some(r => r.status === 'sending')) return rows;
    await sleep(150);
  }
  return notices();
}
const markLatestSent = () => sql(`UPDATE operator_notices SET status = 'sent', error = NULL
  WHERE id = (SELECT id FROM operator_notices WHERE org_id = '${orgId}' ORDER BY created_at DESC, rowid DESC LIMIT 1)`);
const clearQueue = () => sql(`DELETE FROM invoices WHERE org_id = '${orgId}' AND status = 'Processing'`);

// ── 1 ─────────────────────────────────────────────────────────
t.section("a customer's upload into Processing tries to email");
const a = await upload(cust);
t.check('the upload is in Processing', a.status === 201 && a.data.status === 'Processing');
let rows = await settle(1);
t.check('one attempt recorded', rows.length === 1, JSON.stringify(rows));
t.check("...ending 'failed' because the sandbox has no email key",
  rows[0]?.status === 'failed' && /RESEND_API_KEY|not set up/i.test(rows[0]?.error || ''), JSON.stringify(rows[0]));

t.section('a failed email does not count as told');
await upload(cust);
rows = await settle(2);
t.check('the next upload tries again', rows.length === 2, JSON.stringify(rows));

t.section('once told, more uploads while those wait send nothing');
markLatestSent();
await upload(cust);
await sleep(1500);
rows = notices();
t.check('no new attempt', rows.length === 2, JSON.stringify(rows));

// ── 2 ─────────────────────────────────────────────────────────
t.section('all dealt with → the next upload emails again');
clearQueue();
const b = await upload(cust);
rows = await settle(3);
t.check('a new attempt', rows.length === 3 && b.data.status === 'Processing', JSON.stringify(rows));

t.section('releasing only the older ones does not hide a later upload');
// Told about B a minute ago; C came in after that email and nobody mentioned it.
markLatestSent();
sql(`UPDATE operator_notices SET created_at = datetime('now', '-1 minutes') WHERE org_id = '${orgId}' AND status = 'sent'`);
sql(`UPDATE invoices SET created_at = datetime('now', '-2 minutes') WHERE id = '${b.data.id}'`);
const c = await upload(cust);
await sleep(1500);
t.check('C alone sends nothing (B is still waiting and was told)', notices().length === 3);
await call('POST', '/api/admin/view-as', { org_id: orgId }, admin);
const rel = await call('POST', `/api/admin/invoices/${b.data.id}/release`, {}, admin);
await call('POST', '/api/admin/view-as', { org_id: null }, admin);
t.check('B released', rel.status === 200);
await upload(cust);
rows = await settle(4);
t.check('the next upload emails, because C was never announced', rows.length === 4, JSON.stringify(rows));
t.check('C is still waiting', sql(`SELECT status FROM invoices WHERE id = '${c.data.id}'`)[0]?.status === 'Processing');

// ── 3 ─────────────────────────────────────────────────────────
t.section('an email in flight blocks a second one; a stuck one does not');
clearQueue();
// Earlier rows out of the way, so only the one under test can count as told.
sql(`UPDATE operator_notices SET created_at = datetime('now', '-1 day') WHERE org_id = '${orgId}'`);
await upload(cust);
rows = await settle(5);
sql(`UPDATE operator_notices SET status = 'sending' WHERE id = '${rows[rows.length - 1].id}'`);
await upload(cust);
await sleep(1500);
t.check("a 'sending' younger than 10 minutes blocks", notices().length === 5);
sql(`UPDATE operator_notices SET created_at = datetime('now', '-11 minutes') WHERE org_id = '${orgId}' AND status = 'sending'`);
sql(`UPDATE invoices SET created_at = datetime('now', '-12 minutes') WHERE org_id = '${orgId}' AND status = 'Processing'`);
await upload(cust);
rows = await settle(6);
t.check('a stuck one older than that does not', rows.length === 6, JSON.stringify(rows));

// ── 4 ─────────────────────────────────────────────────────────
t.section("the operator's own upload never emails");
clearQueue();
await call('POST', '/api/admin/view-as', { org_id: orgId }, admin);
const op = await upload(admin);
await call('POST', '/api/admin/view-as', { org_id: null }, admin);
await sleep(1500);
t.check('viewing as: saved in Processing, no attempt',
  op.data?.status === 'Processing' && notices().length === 6, JSON.stringify(op.data));
await upload(cust);
rows = await settle(7);
t.check("...and it does not count as told: the customer's next upload emails", rows.length === 7, JSON.stringify(rows));

// ── 5 ─────────────────────────────────────────────────────────
t.section('an upload that skips Processing never emails');
clearQueue();
await call('POST', `/api/admin/organizations/${orgId}/review-mode`, { mode: 'direct' }, admin);
const d = await upload(cust);
await sleep(1500);
t.check('straight to Action Required, no attempt', d.data.status === 'Action Required' && notices().length === 7);

t.section('other accounts are untouched');
t.check('every attempt belongs to this account',
  sql(`SELECT COUNT(*) AS n FROM operator_notices WHERE id IN (${notices().map(r => `'${r.id}'`).join(',')}) AND org_id != '${orgId}'`)[0].n === 0);

t.done();
