// INTEGRATION — needs a running sandbox and 0069 applied locally.
//   npm run db:migrate:local && npm run build && npm run dev:sandbox   (another terminal)
//   npm run test:signup-address
//
// The owner's sign-up page asks for the restaurant's name and full address
// (migration 0069):
//   · a missing or wrong answer is refused, nothing is created, the link still works
//   · the answers land on the account; their province replaces the operator's guess
//   · the admin list shows the address
//   · a teammate is not asked, and cannot rename or move the business by sending it
import { execFileSync } from 'node:child_process';
import { suite } from '../helpers/assert.mjs';
import { ownerAddress } from '../helpers/signup.mjs';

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
async function post(path, body, j = jar(), method = 'POST') {
  const cookie = Object.entries(j.cookies).filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join('; ');
  const res = await fetch(`${BASE}${path}`, {
    method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  absorb(j, res);
  return { status: res.status, data: await res.json().catch(() => null) };
}
function sql(q) {
  const out = execFileSync('npx', ['wrangler', 'd1', 'execute', 'invoicedb-production', '--local', '--json', '--command', q],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  return JSON.parse(out.slice(out.indexOf('[')))[0].results || [];
}
const t = suite('integration/signup-address');

const admin = jar();
const al = await post('/api/auth/login', { email: 'simoneisonni@gmail.com', password: 'correct-horse-battery' }, admin);
if (al.status !== 200) { console.error('\n  Cannot sign in as the local super-admin.\n'); process.exit(1); }
const orgRow = (id) => sql(`SELECT name, province, street_address, city, postal_code FROM organizations WHERE id = '${id}'`)[0];

t.section('the owner');
const email = `addr-owner-${STAMP}@test.local`;
const made = await post('/api/admin/organizations', { name: `Typed By Operator ${STAMP}`, owner_email: email, owner_name: 'Olive' }, admin);
const orgId = made.data?.organization?.id;
t.check('setup: account created, province still the default', !!orgId && orgRow(orgId).province === 'BC', JSON.stringify(made.data));
await post(`/api/admin/organizations/${orgId}/billing-exempt`, { exempt: true }, admin);
const token = sql(`SELECT token FROM invites WHERE org_id = '${orgId}'`)[0]?.token;
const look = await post('/api/invites/lookup', { token });
t.check('the page is told this is the owner, with the name to pre-fill', look.data?.owner === true && look.data?.org_name === `Typed By Operator ${STAMP}`, JSON.stringify(look.data));

const good = { token, name: 'Olive', email, password: 'addr-owner-pw-1', agree: true,
  ...ownerAddress(`Olive's Table ${STAMP}`), city: 'Markham', province: 'ON', postal_code: 'l3r9r4' };
const bad = [
  ['no restaurant name', { business_name: '  ' }, /name of your restaurant/], ['no street', { street_address: '' }, /street/],
  ['no name of their own', { name: '' }, /your name/], ['only spaces for a name', { name: '   ' }, /your name/],
  ['no city', { city: '' }, /city/], ['no province', { province: '' }, /province/], ['Quebec', { province: 'QC' }, /province/],
  ['no postal code', { postal_code: '' }, /postal/], ['a US zip code', { postal_code: '90210' }, /postal/],
];
for (const [label, over, msg] of bad) {
  const r = await post('/api/auth/accept-invite', { ...good, ...over });
  t.check(`${label}: refused, says what to fix`, r.status === 400 && msg.test(r.data?.error || ''), JSON.stringify(r));
}
t.check('nothing was created or changed by the refusals',
  sql(`SELECT COUNT(*) AS n FROM users WHERE email = '${email}'`)[0].n === 0 && orgRow(orgId).street_address === null
  && orgRow(orgId).name === `Typed By Operator ${STAMP}`);

const owner = jar();
const ok = await post('/api/auth/accept-invite', good, owner);
t.check('with a full address: account made, same link', ok.status === 200, JSON.stringify(ok.data));
const row = orgRow(orgId);
t.check("the owner's name, address and province are saved", row.name === `Olive's Table ${STAMP}` && row.street_address === '123 Main St'
  && row.city === 'Markham' && row.province === 'ON', JSON.stringify(row));
t.check('the postal code is tidied', row.postal_code === 'L3R 9R4', row.postal_code);
const me = (await post('/api/auth/me', null, owner, 'GET')).data?.user;
t.check('their screens get Ontario (HST)', me?.province === 'ON', JSON.stringify(me));
const listed = (await post('/api/admin/organizations', null, admin, 'GET')).data?.data?.find(r => r.id === orgId);
t.check('the admin list shows it', listed?.address === '123 Main St, Markham, L3R 9R4' && listed?.province === 'ON', JSON.stringify(listed?.address));

t.section('a teammate');
const mate = `addr-mate-${STAMP}@test.local`;
const inv = await post('/api/team/invite', { name: 'Max', email: mate, role: 'manager' }, owner);
const mlook = await post('/api/invites/lookup', { token: inv.data?.token });
t.check('is not asked for an address', mlook.status === 200 && mlook.data?.owner === false, JSON.stringify(mlook.data));
const mj = await post('/api/auth/accept-invite', { token: inv.data?.token, name: 'Max', email: mate, password: 'addr-mate-pw-1', agree: true,
  ...ownerAddress('Hijacked Bistro') });
t.check('joins as before', mj.status === 200, JSON.stringify(mj.data));
t.check('and cannot rename or move the business by sending one', JSON.stringify(orgRow(orgId)) === JSON.stringify(row), JSON.stringify(orgRow(orgId)));

t.done();
