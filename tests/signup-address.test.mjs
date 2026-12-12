// The owner gives the restaurant's name and full address when they sign up
// (migration 0069, 2026-12-12). Static checks; the behaviour is in
// tests/integration/signup-address.test.mjs.
//
// What matters: only the OWNER is asked and only the owner's answer is written
// (a teammate must not be able to rename the business), the province is never
// pre-chosen (it names the taxes on screen), and the page offers exactly the
// provinces the server accepts.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { suite } from './helpers/assert.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (...p) => readFileSync(join(ROOT, ...p), 'utf8');
const src = read('src', 'index.ts');
const page = read('public', 'accept-invite.html');
const admin = read('public', 'admin.html');
const mig = read('migrations', '0069_org_address.sql');
const t = suite('signup-address');

const starts = [...src.matchAll(/^app\.(get|post|put|patch|delete)\(\s*'([^']+)'/gm)];
const body = (m, p) => {
  const i = starts.findIndex(x => x[1] === m && x[2] === p);
  return i < 0 ? '' : src.slice(starts[i].index, starts[i + 1]?.index ?? src.length);
};

t.section('the server');
for (const c of ['street_address', 'city', 'postal_code'])
  t.check(`0069 adds organizations.${c}`, new RegExp(`ALTER TABLE organizations ADD COLUMN ${c} TEXT`).test(mig));
const accept = body('post', '/api/auth/accept-invite');
t.check("only an owner's invite needs and writes the business", /invite\.role === 'owner' \? signupBusiness\(body\) : null/.test(accept));
t.check('checked before anything is written', accept.indexOf('signupBusiness(body)') > 0 && accept.indexOf('signupBusiness(body)') < accept.indexOf('DB.batch('));
t.check("saved on the invite's own organization, in the same batch as the user",
  /DB\.batch\(\[[\s\S]*INSERT INTO users[\s\S]*UPDATE organizations SET name = \?, street_address = \?, city = \?, province = \?, postal_code = \? WHERE id = \?[\s\S]*invite\.org_id\)\] : \[\]\),\s*\]\)/.test(accept));
t.check('the page is told whether this is the owner', /owner: invite\.role === 'owner'/.test(body('post', '/api/invites/lookup')));

t.section('the postal code');
const re = new RegExp(src.match(/const POSTAL_CODE = \/(.+)\/\n/)[1]);
for (const ok of ['V5K 0A1', 'M5V3L9', 'R2V-2A3', 'X0A 0H0']) t.check(`${ok} is accepted`, re.test(ok));
for (const no of ['', '90210', 'V5K 0A', 'D5K 0A1', 'W1A 1A1', 'V5O 0A1', 'V5K 0A11']) t.check(`"${no}" is refused`, !re.test(no));

t.section('the sign-up page');
const block = page.slice(page.indexOf('<select id="province"'), page.indexOf('</select>', page.indexOf('<select id="province"')));
const codes = [...block.matchAll(/value="([A-Z]{2})"/g)].map(m => m[1]).sort().join();
const server = [...src.match(/const PROVINCES = \[([^\]]+)\]/)[1].matchAll(/'([A-Z]{2})'/g)].map(m => m[1]).sort().join();
t.check('offers exactly the provinces the server accepts', codes === server, `${codes} vs ${server}`);
t.check('no province is chosen for them', /<option value="">Choose…<\/option>/.test(block) && !/selected/.test(block));
t.check('the fields are hidden until the server says owner',
  /<div id="businessFields" class="hidden">/.test(page) && /if \(data\.owner\) \{[\s\S]*?classList\.remove\('hidden'\)/.test(page));
t.check("a hidden field is never 'required' in the HTML (it would block a teammate's form)",
  !/id="(businessName|street|city|postal|province)"[^>]*\srequired/.test(page));

t.check('an error is scrolled into view (the form is taller than the screen)',
  /function showError\(msg\) \{[\s\S]*?errBox\.scrollIntoView\(/.test(page));

t.section('the admin screen and the privacy policy');
t.check('the address shows under the name, escaped', /\$\{esc\(o\.address\)\}/.test(admin));
t.check('the list still loads without 0069', /try \{\s*const ar = await[\s\S]*?catch \(_\) \{ \/\* before 0069/.test(src));
t.check('the privacy policy says the address is collected', /Your business name, type and address/.test(read('public', 'privacy.html')));

t.done();
