import { Hono } from 'hono'
import { cors } from 'hono/cors'

type Bindings = {
  DB: D1Database
  FILES: R2Bucket
  ANTHROPIC_API_KEY: string     // secret set via wrangler / .dev.vars
  SESSION_SECRET: string        // secret — signs session cookies; see auth section
  // 'production' | 'staging' — a plain var, not a secret, set per environment in
  // wrangler.jsonc. Drives the staging banner and nothing else. It defaults to
  // 'production' everywhere it is missing, so a forgotten var can only ever hide
  // the banner on staging (harmless: you stay careful) and never show a
  // "safe to break" banner over live customer data.
  APP_ENV?: string
  // Transactional email through Resend (https://resend.com). All optional: with
  // no RESEND_API_KEY the app still works and the super-admin is handed the
  // invite link to send by hand, so a missing key can never block onboarding.
  RESEND_API_KEY?: string       // secret — per environment, like ANTHROPIC_API_KEY
  MAIL_FROM?: string            // e.g. 'Foodnance <hello@foodnance.com>' — the domain must be verified in Resend
  MAIL_REPLY_TO?: string        // where a customer's reply lands
  // Origin used in links we email out. Set on production only, so a link can't
  // point at the pages.dev duplicate; anywhere it is unset the request's own
  // origin is used, which keeps staging links on staging.
  PUBLIC_URL?: string
  // Paddle billing (migration 0064). The secret of this environment's Paddle
  // notification destination — sandbox on staging, live on production. Without
  // it the webhook answers 500 and Paddle keeps retrying; nothing else breaks.
  PADDLE_WEBHOOK_SECRET?: string
  PADDLE_API_KEY?: string         // server-side key for the Settings billing box (4 read, 2 write)
  // The card step after an owner sets their password. Plain vars in
  // wrangler.jsonc, public by design (Paddle.js needs them in the page). All
  // three unset = billing off: no card step, exactly as before. Set on staging
  // (sandbox) only until production goes live.
  PADDLE_ENV?: string             // 'sandbox' | 'production'
  PADDLE_CLIENT_TOKEN?: string    // client-side token: opens a checkout, nothing else
  PADDLE_PRICE_ESSENTIAL?: string // pri_… monthly, 14-day trial
  PADDLE_PRICE_PRO?: string
}

const app = new Hono<{ Bindings: Bindings; Variables: { user: SessionUser } }>()

app.use('*', cors())

// ══════════════════════════════════════════════════════════════
// API AUTH GATE — every /api/* route requires a session
// ══════════════════════════════════════════════════════════════
// Registered before any route so it runs first regardless of where handlers
// are declared further down. The body executes per request, so referencing
// helpers defined later in the file is fine.
//
// Fail-closed by design: if SESSION_SECRET is unset, currentUser() returns
// null and everything 401s. A misconfigured server serves nothing rather than
// serving everyone's data.
//
// Before this existed, `curl .../api/tables/invoices` returned every row to
// anyone on the internet. Do not add routes to PUBLIC_API without a reason
// that survives that sentence.
const PUBLIC_API = new Set([
  '/api/auth/login',      // can't require a session to create one
  '/api/auth/logout',     // clearing a cookie needn't be authenticated
  '/api/auth/me',         // its whole job is answering "am I signed in?" (401 when not)
  '/api/auth/bootstrap',  // first-run only; refuses once any user exists
  '/api/env',             // returns 'production'/'staging'; the URL already says as much
  '/api/invites/lookup',       // shows who's inviting before the visitor has a session
  '/api/auth/accept-invite',   // the one signup path — gated by a token, not by being public
  '/api/auth/forgot-password', // by definition called without a session; answers identically for every address
  '/api/auth/reset-lookup',    // is this emailed link still good? — gated by the token
  '/api/auth/reset-password',  // sets a new password — gated by the emailed token
  '/api/interest',              // the marketing "Request access" form — no account exists yet
  '/api/paddle/webhook',        // Paddle has no session — gated by the Paddle-Signature HMAC instead
])

// Still allowed while an account is suspended: everything about the session
// itself. Locking someone out of Sign out or Change password would be spite,
// not leverage, and none of them touch business data.
const SUSPEND_EXEMPT = new Set([
  '/api/auth/logout',
  '/api/auth/me',
  '/api/auth/change-password',
  '/api/auth/accept-terms',   // or a paused account could never get past the one-time panel to its own data
])

// Still allowed while an account has no card yet (see cardNeeded): the session
// itself, and the two routes /start-trial.html needs to take one.
const CARD_EXEMPT = new Set([
  '/api/auth/logout',
  '/api/auth/me',
  '/api/auth/change-password',
  '/api/auth/accept-terms',
  '/api/billing/status',
  '/api/billing/checkout',
])

app.use('/api/*', async (c, next) => {
  const path = new URL(c.req.url).pathname
  if (PUBLIC_API.has(path)) return next()

  const me = await currentUser(c)
  if (!me) return c.json({ error: 'Not signed in.' }, 401)

  // Account lifecycle. Checked here for the same reason auth is: one chokepoint
  // covers all 27 tables and every custom endpoint, and can't be forgotten when
  // a new route is added. Super-admins are exempt — they have no organization,
  // and while "viewing as" a customer they are staff looking in, not the
  // customer, so a suspension must not stop them investigating or exporting.
  if (me.role !== 'super_admin') {
    if (me.org_archived_at) {
      return c.json({ error: 'This account has been closed. Contact us if this is unexpected.' }, 403)
    }
    // Suspension is read-only, not a lockout: they must be able to see the
    // banner explaining why, and get their own data out. GET stays open; every
    // write is refused. 402 is the honest status code for "you owe us money".
    if (me.org_suspended_at && c.req.method !== 'GET' && !SUSPEND_EXEMPT.has(path)) {
      return c.json({
        error: 'Your account is paused because payment is overdue. Contact us to restore access.',
        suspended: true,
      }, 402)
    }

    // Plan gating, in the same chokepoint and for the same reason: one place
    // covers every route, including ones added later. Unlike suspension this
    // blocks GETs too — a Pro feature is not readable on Essential.
    //
    // NOTE this is a commercial boundary, not a security one. The data behind a
    // gated feature is the customer's own, and the static pages are served by
    // Pages without touching this worker (see public/_routes.json), so the
    // screens are hidden client-side rather than server-side. What the server
    // guarantees is that Pro *actions* cannot be performed on an Essential plan.
    const feature = featureForPath(path)
    if (feature && !planFeatures(me.org_plan).has(feature)) {
      return c.json({
        error: "That's part of the Pro plan. Get in touch and we'll switch you over.",
        upgrade_required: true,
        feature,
        plan: (me.org_plan || 'essential').toLowerCase(),
      }, 403)
    }

    // Team roles (0067): what this person's role is allowed on this request.
    const role = teamRoleOf(me.role)
    if (role !== 'owner') {
      const need = await roleNeedFor(c, path, c.req.method)
      if (need === 'not_kitchen') {
        if (role === 'kitchen') return permissionRefused(c, null)
      } else if (need && !(need.managerOpen && role === 'manager')) {
        const mine = permissionsOf(me)
        if (!need.any.some(p => mine.has(p))) return permissionRefused(c, need.any[0])
      }
    }
  }

  // No card, no app (billing plan step 3). Where payments are switched on, an
  // account without a Paddle subscription that has a card on it, and not marked
  // "No payment needed", can reach only what it takes to add one. Every route
  // added later is covered without anyone remembering to. A commercial gate,
  // like plan gating: if the check itself fails it lets the request through.
  if (!CARD_EXEMPT.has(path) && await cardNeeded(c.env, me)) {
    return c.json({ error: 'Add a card to start your free trial.', card_required: true }, 402)
  }

  // Downstream handlers read the caller from here rather than re-querying.
  c.set('user', me)
  await next()
})

// Is a till sale a drink? Decides only which P&L sales line it lands on; the
// total is the same either way. A till category that IS one of the account's
// own categories takes that category's type, drink or not. Otherwise the name
// is read: tills call it "Drinks", "Beer" or "Wine", never "Non-Alcoholic
// Beverages", and before this every such sale counted as food. Whole words
// only, so "Steak" is not "tea".
const DRINK_WORDS = /\b(drinks?|beverages?|beers?|wines?|cocktails?|spirits?|coffees?|teas?|juices?|sodas?)\b/i
function isDrinkSale(categoryType: unknown, posCategory: unknown): boolean {
  if (categoryType) return categoryType === 'beverage'
  return DRINK_WORDS.test(String(posCategory || ''))
}

// D1 refuses a statement with more than 100 bound values ("too many SQL
// variables"). Any `IN (?, ?, …)` built from a list must be sent in chunks of
// this size, which leaves room for the other values the statement binds.
// Local SQLite allows 32,766, so only a real D1 shows a mistake here.
const D1_IN_CHUNK = 90

// ─── Helper: generate uid ─────────────────────────────────────
function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
}

// Money rounding. Two handlers further down declare their own local round2 with
// the same behaviour and shadow this one; they predate it and are left alone.
function round2(n: number) {
  return Math.round((Number(n) || 0) * 100) / 100
}

// ══════════════════════════════════════════════════════════════
// AUTH — password hashing + signed session cookies
// ══════════════════════════════════════════════════════════════
// No library: PBKDF2-SHA256 and HMAC both come from Web Crypto, which is
// available in Workers. Passwords are never stored or logged in the clear.
//
// Iteration count is a deliberate compromise. OWASP wants far more for
// PBKDF2-SHA256, but Workers bill CPU time and login has to stay responsive,
// so 100k is the balance. It is stored PER USER (users.password_iter) so it
// can be raised later and old passwords re-hashed on next successful login
// rather than being invalidated.
const PBKDF2_ITERATIONS = 100_000
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 14   // 14 days
const SESSION_COOKIE = 'dm_session'

function toHex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('')
}

function randomHex(bytes: number): string {
  const a = new Uint8Array(bytes)
  crypto.getRandomValues(a)
  return [...a].map(b => b.toString(16).padStart(2, '0')).join('')
}

async function sha256Hex(text: string): Promise<string> {
  return toHex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))
}

// Constant-time string compare. A plain === leaks how many leading characters
// matched via timing, which is enough to forge a signature byte by byte.
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

async function hashPassword(password: string, salt: string, iterations = PBKDF2_ITERATIONS): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits'],
  )
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: new TextEncoder().encode(salt), iterations, hash: 'SHA-256' },
    key, 256,
  )
  return toHex(bits)
}

async function verifyPassword(password: string, salt: string, expected: string, iterations: number): Promise<boolean> {
  const actual = await hashPassword(password, salt, iterations || PBKDF2_ITERATIONS)
  return timingSafeEqual(actual, expected)
}

async function hmac(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  )
  return toHex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message)))
}

// Session token = "<userId>.<expiryEpochSeconds>.<hmac>". Self-contained, so
// there is no session table to read on every request; revocation is by
// changing SESSION_SECRET (logs everyone out) or archiving the user.
async function signSession(secret: string, userId: string, expiresAt: number): Promise<string> {
  const payload = `${userId}.${expiresAt}`
  return `${payload}.${await hmac(secret, payload)}`
}

async function readSession(secret: string, token: string): Promise<{ userId: string } | null> {
  if (!token) return null
  const parts = token.split('.')
  if (parts.length !== 3) return null
  const [userId, expStr, sig] = parts
  const payload = `${userId}.${expStr}`
  if (!timingSafeEqual(sig, await hmac(secret, payload))) return null
  const exp = parseInt(expStr, 10)
  if (!Number.isFinite(exp) || exp * 1000 < Date.now()) return null
  return { userId }
}

function readCookie(header: string | undefined, name: string): string {
  if (!header) return ''
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=')
    if (k === name) return decodeURIComponent(v.join('='))
  }
  return ''
}

function sessionCookieHeader(token: string, url: string, maxAge: number): string {
  // Secure must be omitted over plain http or the browser silently drops the
  // cookie — which breaks `npm run dev` on localhost while working in prod.
  const secure = new URL(url).protocol === 'https:' ? ' Secure;' : ''
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly;${secure} SameSite=Lax; Max-Age=${maxAge}`
}

type SessionUser = {
  id: string; email: string; role: string; org_id: string | null;
  name: string; org_name: string | null; account_type: string | null;
  // Account lifecycle (migration 0037). Read on every request so suspending or
  // archiving takes effect immediately, exactly like users.archived_at.
  org_suspended_at: string | null; org_archived_at: string | null;
  org_suspend_reason: string | null;
  // Plan tier (migration 0039). Read per request for the same reason: an upgrade
  // takes effect on the customer's next click, with no re-login.
  org_plan: string | null;
  // This business's role switches (migration 0067), JSON; NULL = defaults.
  org_role_permissions: string | null;
}

// The columns that make up a SessionUser.
//
// Shared because TWO places load one: currentUser() below, and the login handler,
// which has to re-query after setting the cookie (the cookie is on the response,
// so the incoming request still has none). They drifted the first time a column
// was added — `o.plan` went into currentUser only, so logging in reported every
// Pro account as Essential — hence one list instead of two copies.
// Provinces a business can be in (migration 0068). The screens name the taxes
// from it (taxNames() in public/static/utils.js); the AMOUNTS never depend on it.
// Quebec is not offered (QST is claimed back but read into tax_pst).
const PROVINCES = ['BC', 'AB', 'SK', 'MB', 'ON', 'NS', 'NB', 'NL', 'PE', 'YT', 'NT', 'NU']

// The business's province, or 'BC'. Read on its own and fail-soft, NOT in
// SESSION_USER_COLUMNS, so a database without 0068 can't break sign-in.
async function orgProvince(db: D1Database, org: string | null): Promise<string> {
  if (!org) return 'BC'
  try {
    const r = await db.prepare('SELECT province FROM organizations WHERE id = ?').bind(org).first<{ province: string | null }>()
    const p = String(r?.province || '').toUpperCase()
    return PROVINCES.includes(p) ? p : 'BC'
  } catch (_) { return 'BC' }
}

// What the owner types about the business on the sign-up page (migration 0069).
// The province is never assumed there: it names the taxes on their screens, so
// it has to be their answer, not a default. Returns the cleaned values, or the
// one thing to fix.
const POSTAL_CODE = /^([ABCEGHJ-NPRSTVXY]\d[ABCEGHJ-NPRSTV-Z])[ -]?(\d[ABCEGHJ-NPRSTV-Z]\d)$/
type SignupBusiness = { name: string; street: string; city: string; province: string; postal: string }
function signupBusiness(body: Record<string, unknown>): SignupBusiness | { error: string } {
  const name = cleanLabel(body.business_name, 120)
  const street = cleanLabel(body.street_address, 160)
  const city = cleanLabel(body.city, 80)
  const province = String(body.province || '').trim().toUpperCase()
  const postal = String(body.postal_code || '').trim().toUpperCase().match(POSTAL_CODE)
  if (!name) return { error: 'Please enter the name of your restaurant.' }
  if (!street) return { error: 'Please enter the street address.' }
  if (!city) return { error: 'Please enter the city.' }
  if (!PROVINCES.includes(province)) return { error: 'Please choose the province.' }
  if (!postal) return { error: 'Please enter a valid Canadian postal code, like V5K 0A1.' }
  return { name, street, city, province, postal: `${postal[1]} ${postal[2]}` }
}

const SESSION_USER_COLUMNS = `
       u.id, u.email, u.role, u.org_id, u.name,
       o.name           AS org_name,
       o.account_type   AS account_type,
       o.suspended_at   AS org_suspended_at,
       o.archived_at    AS org_archived_at,
       o.suspend_reason AS org_suspend_reason,
       o.plan           AS org_plan,
       o.role_permissions AS org_role_permissions`

// Resolves the caller from their cookie, or null when signed out. Reads the
// user fresh each time so archiving a user takes effect immediately.
async function currentUser(c: any): Promise<SessionUser | null> {
  const secret = c.env.SESSION_SECRET
  if (!secret) return null
  const token = readCookie(c.req.header('cookie'), SESSION_COOKIE)
  const session = await readSession(secret, token)
  if (!session) return null
  const row = await c.env.DB.prepare(
    `SELECT ${SESSION_USER_COLUMNS}
       FROM users u
       LEFT JOIN organizations o ON o.id = u.org_id
      WHERE u.id = ? AND u.archived_at IS NULL`,
  ).bind(session.userId).first()
  return (row as SessionUser) || null
}

// ─── Supplier name matching ────────────────────────────────────
// Dedupes near-identical vendor names (e.g. "Chefs' Warehouse" vs
// "Chefs Warehouse") so a punctuation/typo difference doesn't spawn a
// second supplier. Normalization strips case, punctuation and extra
// spaces; similarity uses Levenshtein on the normalized strings.
function normalizeSupplierName(s: string): string {
  return (s || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')  // punctuation → space
    .replace(/\s+/g, ' ')
    .trim()
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0
  if (!a.length) return b.length
  if (!b.length) return a.length
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  let curr = new Array(b.length + 1)
  for (let i = 1; i <= a.length; i++) {
    curr[0] = i
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost)
    }
    [prev, curr] = [curr, prev]
  }
  return prev[b.length]
}

// Score two supplier names in [0,1]; 1 = identical after normalization.
function supplierSimilarity(a: string, b: string): number {
  const na = normalizeSupplierName(a)
  const nb = normalizeSupplierName(b)
  if (!na || !nb) return 0
  if (na === nb) return 1
  const dist = levenshtein(na, nb)
  return 1 - dist / Math.max(na.length, nb.length)
}

// All significant (len ≥ 3) tokens of the shorter name appear in the longer,
// and the shorter has ≥ 2 such tokens. Catches "Oyster and King" ⊂
// "1088115 B.C. LTD. - Oyster and King" without matching a lone token like "BCL".
function supplierTokenContained(a: string, b: string): boolean {
  const ta = normalizeSupplierName(a).split(' ').filter(t => t.length >= 3)
  const tb = normalizeSupplierName(b).split(' ').filter(t => t.length >= 3)
  if (!ta.length || !tb.length) return false
  const [short, long] = ta.length <= tb.length ? [ta, tb] : [tb, ta]
  if (short.length < 2) return false
  const longSet = new Set(long)
  return short.every(t => longSet.has(t))
}

type SupplierMatch = {
  decision: 'auto' | 'suggest' | 'none'
  match: { id: string; name: string } | null
  score: number
}

// Classify a candidate name against a list of existing ones:
//   auto    → near-identical, safe to snap silently (≥ 0.88 or normalized-equal)
//   suggest → plausible but confirm first (≥ 0.70, or token-contained)
//   none    → treat as new
//
// Written for supplier names, and also used to match POS menu items against
// recipes and finished products. The thresholds were tuned on supplier names,
// which are long and distinctive; menu names are short and clustered ("Coke" vs
// "Coke Zero", "Small Pizza" vs "Sml Pizza"), so a short name is never snapped
// silently — see AUTO_MIN_LEN below.
function classifyNameMatch(
  name: string,
  suppliers: { id: string; name: string }[],
  autoMinLen = 0
): SupplierMatch {
  let best: { id: string; name: string } | null = null
  let bestScore = 0
  let bestContained = false
  for (const s of suppliers) {
    const score = supplierSimilarity(name, s.name)
    const contained = supplierTokenContained(name, s.name)
    if (score > bestScore || (score === bestScore && contained && !bestContained)) {
      best = { id: s.id, name: s.name }
      bestScore = score
      bestContained = contained
    }
  }
  if (!best) return { decision: 'none', match: null, score: 0 }
  // autoMinLen defaults to 0, so supplier matching behaves exactly as it always
  // has. POS item matching passes 8: a four-letter menu name can clear 0.88
  // against a different four-letter name on a single character, and snapping
  // silently there would deduct the wrong recipe's ingredients without ever
  // saying so — worse than one extra click.
  const shortest = Math.min(normalizeSupplierName(name).length, normalizeSupplierName(best.name).length)
  if (bestScore >= 0.88 && shortest >= autoMinLen) return { decision: 'auto', match: best, score: bestScore }
  if (bestScore >= 0.70 || bestContained) return { decision: 'suggest', match: best, score: bestScore }
  return { decision: 'none', match: null, score: bestScore }
}

// Like supplierTokenContained, but for product names — which run shorter and
// more clustered than supplier names ("Sugar" / "Granulated Sugar", "Cherry
// Tomato" / "Cherry Tomatoes"). supplierTokenContained requires 2+ significant
// tokens on the short side specifically to avoid firing on a single common
// word, which is exactly what misses "Sugar" ⊂ "Granulated Sugar" (one token).
// Deliberately looser: one token (≥4 chars) contained in a name at most 2
// tokens longer is enough. That same looseness will also suggest "Onion" ⊂
// "Green Onion" or "Milk" ⊂ "Skim Milk" — real products that must NOT merge —
// which is why classifyProductNameMatch below never lets this rise past
// 'suggest': worst case is one dismissible prompt, never a silent merge.
function productTokenContained(a: string, b: string): boolean {
  const fullA = normalizeSupplierName(a).split(' ').filter(Boolean)
  const fullB = normalizeSupplierName(b).split(' ').filter(Boolean)
  if (!fullA.length || !fullB.length) return false
  const [shortFull, longFull] = fullA.length <= fullB.length ? [fullA, fullB] : [fullB, fullA]
  if (longFull.length - shortFull.length > 2) return false
  const shortSig = shortFull.filter(t => t.length >= 4)
  if (!shortSig.length) return false
  const longSet = new Set(longFull)
  return shortSig.every(t => longSet.has(t))
}

// Classify a candidate product name against this org's existing products.
// Wraps classifyNameMatch (catches typos/plural variants like "Cherry
// Tomato(es)" via Levenshtein) with the looser single-token containment above
// (catches "Sugar" / "Granulated Sugar"). Unlike suppliers, this NEVER returns
// 'auto' — grocery names are too short and clustered to snap silently, so
// every match is 'suggest' tier, confirmed by a person.
function classifyProductNameMatch(
  name: string,
  products: { id: string; name: string }[]
): SupplierMatch {
  const base = classifyNameMatch(name, products)
  if (base.match) return { ...base, decision: 'suggest' }
  let best: { id: string; name: string } | null = null
  let bestScore = -1
  for (const p of products) {
    if (!productTokenContained(name, p.name)) continue
    const score = supplierSimilarity(name, p.name)
    if (score > bestScore) { best = p; bestScore = score }
  }
  if (best) return { decision: 'suggest', match: best, score: Math.max(bestScore, 0.7) }
  return { decision: 'none', match: null, score: 0 }
}

// ─── Helper: parse pack_size strings into { packQty, packUnit } ─
// Handles complex formats from OCR/GPT:
//   "12 LB"       → { packQty: 12, packUnit: "LB" }
//   "500g"        → { packQty: 500, packUnit: "g" }
//   "1 × 1.89L"   → { packQty: 1.89, packUnit: "L" }   (1 × 1.89 = 1.89)
//   "6 x 100OZ"   → { packQty: 600, packUnit: "OZ" }   (6 × 100 = 600)
//   "1/5 KG CS"   → { packQty: 5, packUnit: "KG" }     (fraction: qty/size)
//   "5L"          → { packQty: 5, packUnit: "L" }
//   "35 LB"       → { packQty: 35, packUnit: "LB" }
// ─── Helper: canonical casing for a unit of measure ────────────
// Mostly cosmetic — every unit conversion elsewhere is already case-insensitive,
// so the casing rules change display, never math. Lowercases the unit, except
// litre which uses the SI symbol 'L' (a lowercase 'l' reads as a 1). Applied to
// parsed invoice units so imports stay consistent (e.g. "LB" → "lb", "KG" →
// "kg", "Each" → "each"). Custom multi-word units pass through lowercased.
//
// The one rule here that is NOT cosmetic is 'lt' → 'L'. 'lt' is a supplier
// spelling of litre, never a unit in its own right, and it is translated here
// rather than added to DEFAULT_UNITS on purpose: a stored 'lt' would be a
// SECOND volume unit that does not convert into 'L', so oil invoiced in 'lt'
// could not be costed into a recipe measured in 'L' and would come back
// uncostable. Keeping it out of the master list keeps it out of every picker,
// so a customer never sees the token at all.
//
// Reached only from parsePackSize() below, so this translation cannot touch a
// unit a user typed themselves.
function normalizeUnit(u: string): string {
  const t = (u || '').trim()
  if (!t) return t
  const lower = t.toLowerCase()
  if (lower === 'l' || lower === 'lt') return 'L'
  return lower
}

// ─── The unit master list every new organization starts with ───
// Seeded into `units` when an account is created (POST /api/admin/organizations).
// Order here is the picker's sort_order. Already normalizeUnit()-cased.
// 'oz' is weight; fluid ounces are the separate 'fl oz' unit — the two never
// convert into each other, which is why both are present.
// 'gal' is here because the invoice reader already emits it (parsePackSize
// matches it) and both converters have always known it — leaving it out of the
// picker meant a product could be created in a unit the picker could not show.
const DEFAULT_UNITS = ['kg', 'g', 'lb', 'ml', 'L', 'each', 'case', 'oz', 'fl oz', 'gal']

// ─── The category master list every new organization starts with ───
// Seeded into `categories` at account creation, alongside DEFAULT_UNITS.
// Array order is the picker's sort_order.
//
// This is a taxonomy SYNC POINT — keep aligned with DEFAULT_CATEGORIES +
// DEFAULT_CATEGORY_TYPES in public/static/utils.js, the .cat-<slug> CSS in
// public/static/style.css, and the inferCategory() keyword rules below. The
// last one matters most here: inferCategory assigns these names to products
// during invoice import, so any name it can emit must exist in this list or a
// customer ends up with a category the picker cannot show.
const DEFAULT_CATEGORIES: Array<{ name: string; type: string }> = [
  // Food (COGS)
  { name: 'Produce',                   type: 'food' },
  { name: 'Meat & Poultry',            type: 'food' },
  { name: 'Seafood',                   type: 'food' },
  { name: 'Dairy & Eggs',              type: 'food' },
  { name: 'Dry Goods & Pantry',        type: 'food' },
  { name: 'Bakery',                    type: 'food' },
  { name: 'Frozen',                    type: 'food' },
  { name: 'Oils, Sauces & Condiments', type: 'food' },
  { name: 'Spices & Seasonings',       type: 'food' },
  // Beverage
  { name: 'Alcohol',                   type: 'beverage' },
  { name: 'Non-Alcoholic Beverages',   type: 'beverage' },
  // Operating supplies
  { name: 'Packaging',                 type: 'supplies' },
  { name: 'Disposables',               type: 'supplies' },
  { name: 'Cleaning & Sanitation',     type: 'supplies' },
  { name: 'Linen & Uniforms',          type: 'supplies' },
  { name: 'Smallwares & Equipment',    type: 'supplies' },
  { name: 'Office & Admin',            type: 'supplies' },
  // Fallback used by inferCategory when nothing matches
  { name: 'Other',                     type: 'food' },
]

function parsePackSize(raw: string): { packQty: number; packUnit: string } {
  const s = (raw || '').trim()
  if (!s) return { packQty: 1, packUnit: normalizeUnit('each') }

  // Known measurable unit pattern (case-insensitive).
  // MUST stay identical to the copy in public/static/invoices.js — the review
  // screen and this write path have to agree on what a pack size means.
  // tests/pack-size-pins.test.mjs fails the suite if they drift apart.
  // 'lt' is here so a multiplied pack written "4x3 lt" multiplies out to 12
  // instead of collapsing to 4 with an unusable unit; normalizeUnit() then
  // turns it into 'L', so 'lt' is never stored or shown.
  const unitPat = '(?:kg|g|lb|lbs|l|lt|ml|oz|fl\\s*oz|gal)'

  // Pattern 1: "N × N UNIT" or "N x N UNIT" (e.g. "1 × 1.89L", "6 x 100OZ", "6x100 OZ")
  const multMatch = s.match(
    new RegExp(`^([\\d.]+)\\s*[×xX]\\s*([\\d.]+)\\s*(${unitPat})\\b`, 'i')
  )
  if (multMatch) {
    const a = parseFloat(multMatch[1]) || 1
    const b = parseFloat(multMatch[2]) || 1
    return { packQty: Math.round(a * b * 1000) / 1000, packUnit: normalizeUnit(multMatch[3]) }
  }

  // Pattern 2: "N/N UNIT" fraction notation (e.g. "1/5 KG CS" → 5 KG)
  // The second number is the actual pack size
  const fracMatch = s.match(
    new RegExp(`^([\\d.]+)\\s*/\\s*([\\d.]+)\\s*(${unitPat})\\b`, 'i')
  )
  if (fracMatch) {
    return { packQty: parseFloat(fracMatch[2]) || 1, packUnit: normalizeUnit(fracMatch[3]) }
  }

  // Pattern 3: simple "N UNIT" or "NUNIT" (e.g. "12 LB", "500g", "5L", "1.89 L")
  const simpleMatch = s.match(/^([\d.]+)\s*(.*)$/)
  if (simpleMatch) {
    const qty  = parseFloat(simpleMatch[1]) || 1
    const unit = normalizeUnit(simpleMatch[2] || 'each')
    return { packQty: qty, packUnit: unit }
  }

  // Fallback: no number found — treat entire string as unit
  return { packQty: 1, packUnit: normalizeUnit(s || 'each') }
}

// cost_per_unit: line_total ÷ (pack_qty × qty_ordered) gives price per standard unit.
//   4 bags × 12 LB/bag at $111.84 total → $111.84 ÷ 48 lb = $2.33/lb
//   3 bags × 5 LB/bag at $53.28 total → $53.28 ÷ 15 lb = $3.552/lb
// For "Each" or non-standard units, cost per each = cost / qty_ordered.
//
// That second example used to be written "$3.55/lb" here, which was the ROUNDED
// output being quoted back as the arithmetic — the tell that the rounding below
// had stopped looking like a lossy step and started looking like the answer.
//
// DO NOT round this to cents. A per-unit price is a RATE, not a money amount:
// priced per g or per ml a real price is a fraction of a cent, so a
// Math.round(x*100)/100 here does not tidy the number, it destroys it. Measured
// on live data 2026-08-08: Heineken 0.0 at $43.96 for 4 × 1980 ml is
// $0.005551/ml and was stored as $0.01 — an 80% overstatement; sparkling water
// went the other way at −33%. Anything under half a cent per unit collapses to
// 0.00 outright, which reads downstream as a free ingredient (flour at
// $1.50/kg is $0.0015/g) — the exact silent zero entryPackFacts() refuses to
// produce elsewhere.
//
// The other two writers of this column already store full precision — the
// manual entry form in products.js and the unit-conversion cascade, which keeps
// 6dp — so rounding here also made the AI import path disagree with them for
// the same purchase. Rounding belongs in the display layer, where
// fmtUnitCost() already quotes per-g prices per kg for exactly this reason.
function unitCostFrom(cost: number, packQty: number, qtyOrdered: number): number {
  const totalUnits = packQty * qtyOrdered
  return totalUnits > 0 ? cost / totalUnits : cost
}

// The stocking unit to declare on a product created from an invoice line.
//
// Products created by import used to be inserted with base_unit unset, and blank
// is not neutral: /api/price-movers prices every purchase through the product's
// declared unit, and with none it falls back to whichever purchase sorts first
// (`stock_unit || packUnit`). So the lens was decided by row order and could
// change as new purchases arrived. A wine bought as a 4 L box and as 750 ml
// bottles was quoted per millilitre because the bottles were written four
// seconds later. Measured 2026-08-08: 18 of 30 products in one live account and
// 8 of 10 in another had no declared unit.
//
// Deliberately the same answer the Products page already infers for a blank
// base_unit (_inferStockUnit in products.js: the newest entry's pack unit), so
// this persists a guess the UI was already making rather than introducing a new
// policy — nothing on screen moves, the guess just stops being re-made, and
// re-made differently, in three places.
//
// normalizeUnit rather than the frontend's toLowerCase(): 'L' has to stay
// uppercase to match the units master list, and 'lt' has to become 'L' so a
// supplier's spelling never becomes a second volume unit that will not convert.
// A blank pack unit yields a blank stocking unit — never invent one, since a
// wrong declared unit is harder to notice than a missing one.
function stockUnitFor(packUnit: string): string {
  return normalizeUnit(packUnit || '')
}

// True when a pack-size string carries an explicit unit of measure — a real unit
// token ("kg", "L"…), a count word ("each"), or any alphabetic unit — as opposed
// to a bare number. A number-only pack size ("2") would otherwise be silently
// coerced to "each" by parsePackSize(), producing a wrong cost_per_unit and
// corrupting every downstream cost comparison. The approve path rejects those
// instead of guessing (see /api/bulk/upsert-products).
function packSizeHasUnit(raw: string): boolean {
  const s = (raw || '').trim()
  if (!s) return false
  // Drop any leading quantity ("2", "2 x 2", "1/5") and separators; a real unit
  // leaves alphabetic characters behind.
  const rest = s.replace(/^[\d.,\s×xX/]+/, '').trim()
  return /[a-zA-Z]/.test(rest)
}

// ─── The org's unit master list, as a lower-cased lookup set ───
// Mirrors isKnownUnit() in public/static/invoices.js: the review screen treats a
// unit as missing unless it appears in this list, and the API has to agree — see
// packSizeUnitIsKnown() below. Returns an empty set when the account has no
// `units` rows at all, which callers must treat as "cannot validate".
async function loadKnownUnits(db: D1Database, org: string | null): Promise<Set<string>> {
  const rows = await db
    .prepare(`SELECT name FROM units WHERE org_id IS ?`)
    .bind(org)
    .all<{ name: string }>()
  return new Set(
    (rows.results || [])
      .map(u => (u.name || '').trim().toLowerCase())
      .filter(Boolean)
  )
}

// True when the unit this pack size would actually be STORED as exists in the
// org's master list. packSizeHasUnit() only proves *some* letters are present,
// so "1 ct" or "12 lbs" sail past it and land in product_entries as a unit
// nothing else in the app recognises — no conversion, no cost comparison, and a
// cost_per_unit that looks legitimate. The review screen already rejects those
// (isKnownUnit); this closes the same hole for callers that skip it.
//
// Validates parsePackSize()'s output rather than re-deriving the token, so the
// guard can never disagree with what the write path stores.
//
// An org with an empty unit list falls through to the shape check: seeding gives
// every new account a list, so an empty one means something is wrong with the
// account, and failing every import is a worse answer than the old behaviour.
function packSizeUnitIsKnown(raw: string, known: Set<string>): boolean {
  if (!packSizeHasUnit(raw)) return false
  if (!known.size) return true
  return known.has(parsePackSize(raw).packUnit.trim().toLowerCase())
}

// ─── Helper: infer product category from name via keyword matching ─
// Best-effort classification for invoice auto-import. Keep the returned labels
// in sync with DEFAULT_CATEGORIES in public/static/utils.js (the frontend list).
// Rules are ordered most-specific first — the first keyword hit wins — so more
// distinctive food groups (seafood, meat, dairy) are matched before broad ones
// (produce, dry goods). Unmatched items fall to 'Other' rather than being
// silently dumped into a food bucket.
// Keywords match on WORD BOUNDARIES, never as raw substrings. Substring
// matching silently filed food under operating supplies, and the damage was not
// cosmetic: "Extra Virgin White Truffle Oil" matched 'gin' → Alcohol, and
// "Asparagus" matched 'rag' → Linen & Uniforms. Those categories are typed
// 'beverage' and 'supplies', so both products left food COGS entirely in the
// P&L. "Extra Virgin Olive Oil" escaped the same fate only because the Oils
// rule happens to be checked before Alcohol — luck, not design.
//
// The optional (e?s) tail keeps plurals working, which a bare \b would break:
// 'tomato' still has to match "Tomatoes with Basil", 'olive' still has to match
// "Olives Mixed Mediterranean Pitted".
const _KW_RE = new Map<string, RegExp>()
function keywordHit(haystack: string, keyword: string): boolean {
  let re = _KW_RE.get(keyword)
  if (!re) {
    const esc = keyword.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    re = new RegExp(`\\b${esc}(?:e?s)?\\b`, 'i')
    _KW_RE.set(keyword, re)
  }
  return re.test(haystack)
}

// The keyword list is the FALLBACK, not the primary path — aiCategorizeProducts()
// below is what actually categorises a new product. This runs when there is no
// API key, when the call fails, or when the model answers with something that
// isn't one of the org's categories. It is deliberately English and generic; no
// hand-maintained word list will ever cover a specialty supplier (none of
// 'guanciale', 'pecorino', 'arugula', 'broccolini' were here, which is why 8 of
// 22 products in one Italian restaurant landed in Other). Adding keywords here
// is safe and touches nothing else — adding a CATEGORY needs all four sync
// points listed at the top of this section.
function inferCategory(name: string): string {
  const n = name.toLowerCase()
  const rules: [string, string[]][] = [
    // ── Food (COGS) ──
    ['Seafood',                    ['fish','salmon','tuna','shrimp','prawn','crab','lobster','oyster','mussel','clam','scallop','squid','calamari','cod','halibut','tilapia','anchovy','sardine','branzino','octopus','shellfish','seafood']],
    ['Meat & Poultry',             ['beef','pork','chicken','turkey','lamb','veal','bacon','sausage','prosciutto','salami','pepperoni','ham','duck','steak','brisket','ribs','poultry','meat','guanciale','pancetta','mortadella','bresaola','speck','capicola','coppa','soppressata','nduja','chorizo','tenderloin']],
    ['Dairy & Eggs',               ['milk','cream','butter','cheese','yogurt','yoghurt','egg','mozzarella','parmesan','parmigiano','cheddar','ricotta','mascarpone','buttermilk','dairy','pecorino','grana padano','grana','gorgonzola','provolone','fontina','taleggio','burrata','stracciatella','asiago','feta','brie','gruyere','halloumi']],
    ['Bakery',                     ['bread','bun','bagel','baguette','brioche','croissant','pastry','tortilla','dough','crust','bakery','focaccia','ciabatta','panettone','breadcrumb']],
    ['Frozen',                     ['frozen','ice cream','gelato','sorbet']],
    ['Oils, Sauces & Condiments',  ['olive oil','canola','vinegar','sauce','ketchup','mustard','mayo','mayonnaise','dressing','condiment','pesto','aioli','tahini','harissa']],
    ['Spices & Seasonings',        ['spice','seasoning','cinnamon','cumin','paprika','oregano','nutmeg','turmeric','pepper corn','peppercorn','sea salt','kosher salt']],
    // Fruit names that double as juice flavours ('orange', 'cranberry') are
    // deliberately NOT here: Produce is checked before Non-Alcoholic Beverages,
    // so adding them would file "Orange Juice" as Produce.
    ['Produce',                    ['lettuce','tomato','onion','potato','carrot','garlic','mushroom','spinach','kale','cucumber','celery','avocado','apple','lemon','lime','berry','banana','herb','produce','vegetable','fruit','arugula','rocket','broccolini','broccoli','basil','parsley','cilantro','coriander','thyme','rosemary','sage','mint','chard','radicchio','endive','fennel','zucchini','eggplant','aubergine','artichoke','asparagus','olive','shallot','leek','cabbage','beet','radish','scallion','squash','pumpkin']],
    ['Dry Goods & Pantry',        ['flour','sugar','rice','pasta','noodle','bean','lentil','chickpea','grain','oat','quinoa','cereal','cornstarch','baking','yeast','canned','pantry','polenta','semolina','farro','couscous','arborio','risotto']],
    // ── Beverage ──
    ['Alcohol',                    ['wine','beer','spirit','liquor','vodka','whiskey','whisky','rum','gin','tequila','alcohol','prosecco','chianti','vermouth','amaro','grappa','liqueur','champagne']],
    ['Non-Alcoholic Beverages',    ['juice','water','soda','pop','coffee','tea','syrup','cordial','soft drink','beverage','cola','lemonade','kombucha','espresso']],
    // ── Operating supplies ──
    ['Cleaning & Sanitation',      ['cleaner','sanitizer','sanitiser','soap','detergent','bleach','disinfectant','degreaser','cleaning']],
    ['Disposables',                ['glove','napkin','tissue','straw','cutlery','disposable','paper towel','food wrap','deli container','foil','parchment','skewer','toothpick']],
    ['Packaging',                  ['box','bag','wrap','film','pail','jar','bottle','carton','clamshell','packaging','label']],
    ['Linen & Uniforms',           ['towel','apron','uniform','tablecloth','rag','linen']],
    ['Smallwares & Equipment',     ['pan','pot','knife','sheet tray','whisk','spatula','tong','utensil','smallware','equipment']],
    ['Office & Admin',             ['printer','ink','toner','stationery','pen','envelope','office']],
  ]
  for (const [category, keywords] of rules) {
    if (keywords.some(k => keywordHit(n, k))) return category
  }
  return 'Other'
}

// ─── AI category assignment — new products only ───────────────
// Called from POST /api/bulk/upsert-products for products being created for the
// FIRST time. A repeat purchase matches an existing generic_product and keeps
// the category it already has, so this never runs twice for the same item: a
// hand correction is permanent, and the model never gets a second vote. That is
// also why it is affordable — the cost is once per product ever, not once per
// invoice forever.
//
// The model may answer ONLY with one of the org's own categories. A category
// that is not in the `categories` table has no `type` ('food' | 'beverage' |
// 'supplies'), which is exactly what the P&L buckets money by, and no
// `.cat-<slug>` badge style — an invented one would land money nowhere and look
// broken doing it. The prompt says so and the answer is checked against the list
// again on the way back, because a prompt is a request and a whitelist is a
// guarantee.
//
// Fails soft in every direction — no key, HTTP error, truncation, malformed
// JSON, unknown category name — leaving the inferCategory() keyword guess in
// place. Categorising is never worth failing a save over.
async function aiCategorizeProducts(
  env: Bindings, orgId: string | null, names: string[],
): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const apiKey = env.ANTHROPIC_API_KEY
  if (!apiKey || !names.length) return out

  const cats = await env.DB.prepare(
    `SELECT name FROM categories WHERE org_id IS ? ORDER BY sort_order, name`,
  ).bind(orgId).all<{ name: string }>()
  const allowed = (cats.results || []).map(r => (r.name || '').trim()).filter(Boolean)
  // No master list means nothing to choose from, and inventing one here would
  // create the untyped category this whole function exists to avoid.
  if (!allowed.length) return out
  const byLower = new Map(allowed.map(n => [n.toLowerCase(), n]))

  const prompt = `You assign each product to exactly one category.

CATEGORIES — you may ONLY use one of these exact strings:
${allowed.map(a => `- ${a}`).join('\n')}

Rules:
- Copy the category string exactly as written above. Do not invent new ones, do
  not reword, do not change capitalisation or punctuation.
- If you are unsure, or nothing fits well, answer "Other".
- These are products a restaurant or food business buys from suppliers. Names
  come from invoices, so they may be abbreviated, include a brand, or be in
  Italian, Spanish or French.

PRODUCTS:
${names.map((n, i) => `${i + 1}. ${n}`).join('\n')}

Reply with JSON only, no prose:
{"categories":[{"n":1,"category":"..."},{"n":2,"category":"..."}]}`

  try {
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: 'claude-opus-4-8',
        // No `thinking` block, unlike parse-invoice/parse-recipe: this is a
        // short classification against a fixed list, not a document to read,
        // and thinking tokens bill at the output rate. 64 tokens per product
        // plus slack covers the JSON with room for a long category list.
        max_tokens: Math.min(4000, 200 + names.length * 64),
        messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      }),
    })
    if (!response.ok) return out

    const data = await response.json() as {
      content?: Array<{ type: string; text?: string }>
      stop_reason?: string
      usage?: { input_tokens?: number; output_tokens?: number }
    }

    // Log the spend before reading the answer — Anthropic has billed for the
    // call whether or not its JSON parses. kind='category' keeps it OUT of the
    // monthly invoice cap (monthlyInvoiceParses filters kind='invoice') while
    // still showing up in the admin cost totals, which sum every row.
    const inputTokens  = data.usage?.input_tokens  || 0
    const outputTokens = data.usage?.output_tokens || 0
    const cost = Math.round(((inputTokens / 1_000_000) * 5 + (outputTokens / 1_000_000) * 25) * 1_000_000) / 1_000_000
    await env.DB.prepare(
      `INSERT INTO ai_parse_log (id, org_id, kind, input_tokens, output_tokens, cost)
       VALUES (?, ?, 'category', ?, ?, ?)`,
    ).bind(uid(), orgId, inputTokens, outputTokens, cost).run()

    if (data.stop_reason === 'max_tokens') return out

    const text = (data.content || []).filter(b => b.type === 'text').map(b => b.text || '').join('')
    const json = text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)
    if (!json) return out
    const parsed = JSON.parse(json) as { categories?: Array<{ n?: number; category?: string }> }

    for (const row of parsed.categories || []) {
      const idx = Number(row?.n)
      const name = names[idx - 1]
      if (!name) continue
      // The whitelist check. Anything the model made up is dropped here and the
      // keyword guess stands, which is the whole point of doing it server-side.
      const canonical = byLower.get(String(row?.category || '').trim().toLowerCase())
      if (canonical) out.set(name.toLowerCase(), canonical)
    }
  } catch {
    return out
  }
  return out
}

// ─── Storage layout (sections + item placement) ───────────────
// Lets the user describe their physical storage so the stock take can be
// walked place by place. See migration 0030. Declared before the generic
// /api/tables/* routes — Hono matches in registration order.

// GET /api/storage-layout
// Returns every section in walk order with the items placed in it, plus an
// "unassigned" list. Items come from the inventory rows, so this is exactly
// the set a stock take would cover.
app.get('/api/storage-layout', async (c) => {
  const org = orgOf(c)
  const [sections, placements, inv] = await Promise.all([
    c.env.DB.prepare(`SELECT * FROM storage_sections WHERE org_id IS ? ORDER BY sort_order, name`).bind(org).all<{
      id: string; name: string; sort_order: number
    }>(),
    c.env.DB.prepare(`SELECT * FROM item_placements WHERE org_id IS ?`).bind(org).all<{
      item_id: string; item_type: string; section_id: string; sort_order: number
    }>(),
    c.env.DB.prepare(
      `SELECT item_id, item_type, item_name, category, unit FROM inventory WHERE org_id IS ? ORDER BY item_name`
    ).bind(org).all<{ item_id: string; item_type: string; item_name: string; category: string; unit: string }>(),
  ])

  const placedBy = new Map(
    (placements.results || []).map(p => [`${p.item_type}:${p.item_id}`, p])
  )
  const sectionRows = sections.results || []
  const byId = new Map(sectionRows.map(s => [s.id, { ...s, items: [] as unknown[] }]))
  const unassigned: unknown[] = []

  for (const it of (inv.results || [])) {
    const p = placedBy.get(`${it.item_type}:${it.item_id}`)
    const target = p ? byId.get(p.section_id) : null
    // A placement pointing at a deleted section falls back to unassigned.
    if (target) target.items.push({ ...it, sort_order: p!.sort_order })
    else unassigned.push({ ...it, sort_order: 0 })
  }

  for (const s of byId.values()) {
    (s.items as Array<{ sort_order: number }>).sort((a, b) => a.sort_order - b.sort_order)
  }

  return c.json({
    sections: [...byId.values()],
    unassigned,
  })
})

// POST /api/storage-layout/sections   Body: { name }
app.post('/api/storage-layout/sections', async (c) => {
  const { name } = await c.req.json() as { name?: string }
  const clean = (name || '').trim()
  if (!clean) return c.json({ error: 'Section name is required' }, 400)

  const org = orgOf(c)
  // Uniqueness is per business — two restaurants may both have a "Walk-in".
  const dupe = await c.env.DB.prepare(
    `SELECT id FROM storage_sections WHERE LOWER(name) = LOWER(?) AND org_id IS ?`
  ).bind(clean, org).first()
  if (dupe) return c.json({ error: 'A section with that name already exists' }, 409)

  const max = await c.env.DB.prepare(
    `SELECT COALESCE(MAX(sort_order), -1) AS m FROM storage_sections WHERE org_id IS ?`
  ).bind(org).first<{ m: number }>()

  const id = uid()
  await c.env.DB.prepare(
    `INSERT INTO storage_sections (id, name, sort_order, org_id) VALUES (?, ?, ?, ?)`
  ).bind(id, clean, (max?.m ?? -1) + 1, org).run()

  return c.json({ id, name: clean, sort_order: (max?.m ?? -1) + 1 }, 201)
})

// PATCH /api/storage-layout/sections/:id   Body: { name }
app.patch('/api/storage-layout/sections/:id', async (c) => {
  const id = c.req.param('id')
  const { name } = await c.req.json() as { name?: string }
  const clean = (name || '').trim()
  if (!clean) return c.json({ error: 'Section name is required' }, 400)

  const org = orgOf(c)
  const dupe = await c.env.DB.prepare(
    `SELECT id FROM storage_sections WHERE LOWER(name) = LOWER(?) AND id != ? AND org_id IS ?`
  ).bind(clean, id, org).first()
  if (dupe) return c.json({ error: 'A section with that name already exists' }, 409)

  await c.env.DB.prepare(`UPDATE storage_sections SET name = ? WHERE id = ? AND org_id IS ?`).bind(clean, id, org).run()
  return c.json({ ok: true })
})

// DELETE /api/storage-layout/sections/:id
// Deletes the section and its placements only — the products themselves are
// untouched and simply fall back to "Unassigned".
app.delete('/api/storage-layout/sections/:id', async (c) => {
  const id = c.req.param('id')
  const org = orgOf(c)
  await c.env.DB.batch([
    c.env.DB.prepare(`DELETE FROM item_placements WHERE section_id = ? AND org_id IS ?`).bind(id, org),
    c.env.DB.prepare(`DELETE FROM storage_sections WHERE id = ? AND org_id IS ?`).bind(id, org),
  ])
  return c.json({ ok: true })
})

// PUT /api/storage-layout/order
// Body: { sections: [id, …], placements: [{ item_id, item_type, section_id, sort_order }] }
//
// Saves the whole arrangement in one batch: section walk order plus every
// item's section and position. Sending the full picture (rather than diffing)
// keeps drag-and-drop simple and makes the write atomic — a half-applied
// reorder would leave the counting screen in a nonsense order.
app.put('/api/storage-layout/order', async (c) => {
  const body = await c.req.json() as {
    sections?: string[]
    placements?: Array<{ item_id: string; item_type: string; section_id: string; sort_order: number }>
  }

  const org = orgOf(c)
  const statements: D1PreparedStatement[] = []

  for (const [i, sectionId] of (body.sections || []).entries()) {
    statements.push(
      c.env.DB.prepare(`UPDATE storage_sections SET sort_order = ? WHERE id = ? AND org_id IS ?`).bind(i, sectionId, org)
    )
  }

  if (body.placements) {
    // Replace wholesale: anything not in the payload is unassigned by omission.
    // Scoped: wiping every business's placements here would be catastrophic.
    statements.push(c.env.DB.prepare(`DELETE FROM item_placements WHERE org_id IS ?`).bind(org))
    for (const p of body.placements) {
      if (!p.item_id || !p.item_type || !p.section_id) continue
      statements.push(
        c.env.DB.prepare(
          `INSERT INTO item_placements (id, item_id, item_type, section_id, sort_order, org_id)
           VALUES (?, ?, ?, ?, ?, ?)`
        ).bind(uid(), p.item_id, p.item_type, p.section_id, Number(p.sort_order) || 0, org)
      )
    }
  }

  if (statements.length) await c.env.DB.batch(statements)
  return c.json({ ok: true })
})

// ─── Manual stock adjustment ──────────────────────────────────
// POST /api/inventory/:id/adjust
// Body: { new_quantity, change, reason_code, reason, note? }
//
// Applies the quantity change AND writes the stock_log line in one batch, so a
// movement can never land without its audit trail (the two used to be separate
// client-side calls). Declared before the generic /api/tables/* routes — Hono
// matches in registration order.
app.post('/api/inventory/:id/adjust', async (c) => {
  const invId = c.req.param('id')
  const body = await c.req.json() as {
    new_quantity: number; change: number
    reason_code?: string; reason?: string; note?: string
  }

  const newQty = Number(body.new_quantity)
  const change = Number(body.change)
  if (!isFinite(newQty) || !isFinite(change)) {
    return c.json({ error: 'new_quantity and change must be numbers' }, 400)
  }

  const org = orgOf(c)
  // The scoped lookup doubles as the authorisation check: another business's
  // row simply isn't found, so the adjustment can't be applied to it.
  const row = await c.env.DB.prepare(
    `SELECT id, item_id, item_type, item_name FROM inventory WHERE id = ? AND org_id IS ?`
  ).bind(invId, org).first<{ id: string; item_id: string; item_type: string; item_name: string }>()
  if (!row) return c.json({ error: 'Inventory row not found' }, 404)

  const now = new Date().toISOString()
  const statements = [
    c.env.DB.prepare(`UPDATE inventory SET quantity = ? WHERE id = ? AND org_id IS ?`).bind(newQty, invId, org),
  ]

  // A zero-change adjustment is a no-op worth recording nothing for.
  if (change !== 0) {
    statements.push(
      c.env.DB.prepare(
        `INSERT INTO stock_log
           (id, inventory_id, item_id, item_type, item_name, change, reason, reason_code, note, lot_number, moved_at, org_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?)`
      ).bind(
        uid(), invId, row.item_id, row.item_type, row.item_name,
        change, (body.reason || '').trim() || 'Manual adjustment',
        (body.reason_code || '').trim(), (body.note || '').trim(), now, org
      )
    )
  }

  await c.env.DB.batch(statements)
  return c.json({ ok: true, quantity: newQty, change })
})

// ── Record waste / Recount (restaurant accounts; replaces Adjust Stock) ──
// Adjust Stock did three jobs in one window. Two were harmful: adding stock by
// hand (a "delivery" with no invoice raises the shelf and never reaches the
// P&L, so food cost reads low) and "Kitchen usage" (already taken off by a
// sales import, so it came off twice). The third, typing the exact amount, was
// a count that left no record. These two routes are what remains, each doing
// one thing. /adjust above stays for commissary accounts, by decision.

// What can be recorded as waste: stock that left the shelf with no sale behind
// it. The server owns the list and the wording, so a hand-made request cannot
// file a "delivery" through this route.
const WASTE_REASONS: Record<string, string> = {
  spillage:     'Spillage / waste',
  breakage:     'Breakage',
  staff_meal:   'Staff meal',
  sample:       'Sample / comp',
  menu_testing: 'Menu testing',
  theft:        'Theft / loss',
  other:        'Other',
}

// POST /api/inventory/:id/waste   Body: { qty, reason_code, note? }
// Takes `qty` (in the bin's unit) off the shelf. Remove only, and RELATIVE —
// the server subtracts from whatever is there now, so a sales import landing at
// the same moment cannot be overwritten by it.
app.post('/api/inventory/:id/waste', async (c) => {
  const org = orgOf(c)
  const body = await c.req.json().catch(() => ({})) as Record<string, unknown>
  const qty = Math.round(Number(body.qty) * 1e6) / 1e6
  if (!isFinite(qty) || !(qty > 0)) return c.json({ error: 'Enter how much was lost.' }, 400)
  const reasonCode = String(body.reason_code || '')
  const reason = WASTE_REASONS[reasonCode]
  if (!reason) return c.json({ error: 'Choose a reason.' }, 400)

  const row = await c.env.DB.prepare(
    `SELECT id, item_id, item_type, item_name FROM inventory WHERE id = ? AND org_id IS ?`,
  ).bind(c.req.param('id'), org).first<{ id: string; item_id: string; item_type: string; item_name: string }>()
  if (!row) return c.json({ error: 'Inventory row not found' }, 404)

  await c.env.DB.batch([
    c.env.DB.prepare(`UPDATE inventory SET quantity = ROUND(quantity - ?, 6) WHERE id = ? AND org_id IS ?`)
      .bind(qty, row.id, org),
    c.env.DB.prepare(
      `INSERT INTO stock_log
         (id, inventory_id, item_id, item_type, item_name, change, reason, reason_code, note, lot_number, moved_at, org_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?)`,
    ).bind(uid(), row.id, row.item_id, row.item_type, row.item_name, -qty, reason, reasonCode,
           cleanLabel(body.note, 300), new Date().toISOString(), org),
  ])
  const after = await c.env.DB.prepare(`SELECT quantity FROM inventory WHERE id = ? AND org_id IS ?`)
    .bind(row.id, org).first<{ quantity: number }>()
  return c.json({ ok: true, quantity: after?.quantity ?? null, change: -qty })
})

// POST /api/inventory/:id/recount   Body: { counted_qty, reason_code?, note?, count_date? }
// One shelf number is wrong and the next full count is weeks away. Sets the bin
// to what was counted and saves it as a count of one item (stock_takes.kind =
// 'recount', 0063), so Past Counts shows what was expected and what was found.
// A reason is optional, as on a full count; when given it must be one of the
// waste reasons — a recount is not a way to book a delivery either.
app.post('/api/inventory/:id/recount', async (c) => {
  const org = orgOf(c)
  const body = await c.req.json().catch(() => ({})) as Record<string, unknown>
  const counted = Math.round(Number(body.counted_qty) * 1e6) / 1e6
  if (body.counted_qty === null || body.counted_qty === undefined || body.counted_qty === ''
      || !isFinite(counted) || counted < 0) {
    return c.json({ error: 'Enter how much is really there.' }, 400)
  }
  const reasonCode = String(body.reason_code || '')
  if (reasonCode && !WASTE_REASONS[reasonCode]) return c.json({ error: 'Choose a reason from the list.' }, 400)
  const reason = reasonCode ? WASTE_REASONS[reasonCode] : ''

  const row = await c.env.DB.prepare(
    `SELECT id, item_id, item_type, item_name, category, unit, quantity FROM inventory WHERE id = ? AND org_id IS ?`,
  ).bind(c.req.param('id'), org).first<{
    id: string; item_id: string; item_type: string; item_name: string; category: string | null; unit: string | null; quantity: number
  }>()
  if (!row) return c.json({ error: 'Inventory row not found' }, 404)

  const expected = Number(row.quantity) || 0
  const variance = Math.round((counted - expected) * 1e6) / 1e6
  const now = new Date().toISOString()
  const takeId = uid()
  const statements = [
    c.env.DB.prepare(
      `INSERT INTO stock_takes (id, status, kind, submitted_at, count_date, total_items, counted_items, note, org_id)
       VALUES (?, 'submitted', 'recount', ?, ?, 1, 1, ?, ?)`,
    ).bind(takeId, now, localCountDate(body.count_date, now), cleanLabel(body.note, 1000), org),
    c.env.DB.prepare(
      `INSERT INTO stock_take_items
         (id, stock_take_id, inventory_id, item_id, item_type, item_name, category, unit,
          expected_qty, counted_qty, variance, reason, reason_code, counted_at, org_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(uid(), takeId, row.id, row.item_id, row.item_type, row.item_name, row.category || '', row.unit || '',
           expected, counted, variance, reason, reasonCode, now, org),
    c.env.DB.prepare(`UPDATE inventory SET quantity = ? WHERE id = ? AND org_id IS ?`).bind(counted, row.id, org),
  ]
  // The same log line a full count writes for a line that differed.
  if (variance !== 0) {
    statements.push(c.env.DB.prepare(
      `INSERT INTO stock_log
         (id, inventory_id, item_id, item_type, item_name, change, reason, reason_code, note, lot_number, moved_at, stock_take_id, org_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?)`,
    ).bind(uid(), row.id, row.item_id, row.item_type, row.item_name, variance,
           reason || 'Stock take', reasonCode || 'stock_take',
           `Recount: expected ${expected}, counted ${counted}`, now, takeId, org))
  }
  await c.env.DB.batch(statements)
  return c.json({ ok: true, stock_take_id: takeId, quantity: counted, expected, change: variance })
})

// ── Stock movement log ────────────────────────────────────────
// The log is history: lines are added, never changed or removed. The waste
// totals on the P&L, undoing a sales import, and "Stock after" below are all
// read back from it, so a deleted line quietly falsifies each of them. The
// page used to offer "Clear All Log" and deleted an item's lines along with
// the item; both are gone, and the generic table routes refuse the rest.
function stockLogIsHistory(c: any) {
  return c.json({ error: "Stock history can't be changed or deleted." }, 409)
}

// What kind of movement a line is, for the log's filter. Order matters: a count
// line given a waste reason is waste (so the Waste filter matches the P&L's
// waste block); it keeps its stock_take_id, so the page can still link the count.
const STOCK_LOG_KIND_SQL = `CASE
  WHEN COALESCE(l.pos_import_id, '') != '' OR l.reason LIKE 'Sales import%' THEN 'sales'
  WHEN l.reason_code IN (${Object.keys(WASTE_REASONS).map(k => `'${k}'`).join(', ')}) THEN 'waste'
  WHEN COALESCE(l.stock_take_id, '') != '' THEN 'count'
  WHEN l.reason_code = 'production' OR l.reason LIKE 'Batch production%' OR l.reason LIKE 'Pack run%' THEN 'production'
  WHEN l.change > 0 AND (l.reason_code = 'received' OR l.reason LIKE 'Invoice stock-in%' OR l.reason LIKE 'Stock-in%') THEN 'delivery'
  ELSE 'other' END`
const STOCK_LOG_KINDS = new Set(['sales', 'waste', 'count', 'production', 'delivery', 'other'])
const STOCK_LOG_PAGE = 200

// GET /api/stock-log?from=<ISO>&to=<ISO>&inventory_id=&q=&kind=&offset=
// Newest first, filtered HERE: the page used to load the latest 500 lines and
// filter those in the browser, so an older date range answered "No movements
// found" for movements that existed.
//
// stock_after is what the app had on the shelf once a line had been RECORDED.
// It is not stored: it is the bin's quantity now, less every change recorded
// after that line. "Recorded after" means a later rowid, NOT a later moved_at:
// a sales import is dated by the day of the sale but takes its stock off on the
// day it is uploaded, often after that week's deliveries and counts. Walking
// back by date put Tuesday's sales before Thursday's count that had already
// absorbed them, and showed a shelf of −1.4 kg (seen on production, 2026-10-06).
// For the same reason the list itself is in recording order, so the column
// reads as one unbroken story down the page; the Date column says which day a
// line is about. NULL when the bin no longer exists. It is only as true as the
// log is complete — a quantity changed without a log line shifts every figure
// before it.
app.get('/api/stock-log', async (c) => {
  const org = orgOf(c)
  const iso = (v: string | undefined) => {
    const t = Date.parse(String(v || ''))
    return Number.isNaN(t) ? null : new Date(t).toISOString()
  }
  const to = iso(c.req.query('to')) || new Date().toISOString()
  // Default window: the 30 days up to `to`.
  const from = iso(c.req.query('from')) || new Date(Date.parse(to) - 30 * 86400000).toISOString()
  const offset = Math.max(0, Math.floor(Number(c.req.query('offset')) || 0))
  const kind = String(c.req.query('kind') || '')
  const inventoryId = String(c.req.query('inventory_id') || '')
  const q = String(c.req.query('q') || '').trim().slice(0, 80)

  const where: string[] = ['datetime(moved_at) >= datetime(?2)', 'datetime(moved_at) <= datetime(?3)']
  const binds: unknown[] = [org, from, to]
  if (inventoryId) { binds.push(inventoryId); where.push(`inventory_id = ?${binds.length}`) }
  if (q) { binds.push(`%${q.replace(/[\\%_]/g, ch => '\\' + ch)}%`); where.push(`item_name LIKE ?${binds.length} ESCAPE '\\'`) }
  if (STOCK_LOG_KINDS.has(kind)) { binds.push(kind); where.push(`kind = ?${binds.length}`) }
  binds.push(STOCK_LOG_PAGE + 1, offset)

  const rows = await c.env.DB.prepare(
    `SELECT * FROM (
       SELECT l.id, l.rowid AS rid, l.moved_at, l.inventory_id, l.item_type, l.item_name, l.change,
              l.reason, l.reason_code, l.note, l.stock_take_id, l.pos_import_id,
              inv.unit AS unit, st.kind AS take_kind,
              CASE WHEN inv.id IS NULL THEN NULL ELSE ROUND(inv.quantity - COALESCE(SUM(l.change) OVER (
                PARTITION BY l.inventory_id ORDER BY l.rowid DESC
                ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0), 6) END AS stock_after,
              ${STOCK_LOG_KIND_SQL} AS kind
         FROM stock_log l
         LEFT JOIN inventory inv ON inv.id = l.inventory_id AND inv.org_id IS ?1
         LEFT JOIN stock_takes st ON st.id = l.stock_take_id AND st.org_id IS ?1
        -- Everything recorded since the oldest line the dates can show: that is
        -- all the running figure needs, whatever day each line is about.
        WHERE l.org_id IS ?1 AND l.rowid >= COALESCE((
          SELECT MIN(o.rowid) FROM stock_log o WHERE o.org_id IS ?1 AND datetime(o.moved_at) >= datetime(?2)), 0)
     ) WHERE ${where.join(' AND ')}
     ORDER BY rid DESC LIMIT ?${binds.length - 1} OFFSET ?${binds.length}`,
  ).bind(...binds).all<Record<string, any>>()

  const all = rows.results ?? []
  const page = all.slice(0, STOCK_LOG_PAGE)

  // A delivery line names its invoice only by number ("Invoice stock-in: FV-1").
  // Resolve it to an id so the page can link it — but only when the number is
  // one invoice's alone: two suppliers both using #1001 must not be guessed between.
  const numbers = [...new Set(page.map(r => (/^Invoice stock-in: (.+)$/.exec(String(r.reason || '')) || [])[1]).filter(Boolean))].slice(0, 80)
  const invoiceByNumber = new Map<string, string | null>()
  if (numbers.length) {
    const inv = await c.env.DB.prepare(
      `SELECT id, invoice_number FROM invoices WHERE org_id IS ?1 AND invoice_number IN (${numbers.map((_, i) => `?${i + 2}`).join(',')})`,
    ).bind(org, ...numbers).all<{ id: string; invoice_number: string }>()
    for (const r of (inv.results ?? [])) {
      invoiceByNumber.set(r.invoice_number, invoiceByNumber.has(r.invoice_number) ? null : r.id)
    }
  }

  return c.json({
    has_more: all.length > STOCK_LOG_PAGE, from, to,
    data: page.map(r => {
      const number = (/^Invoice stock-in: (.+)$/.exec(String(r.reason || '')) || [])[1] || ''
      return {
        id: r.id, moved_at: r.moved_at, inventory_id: r.inventory_id, item_type: r.item_type, item_name: r.item_name,
        change: Number(r.change) || 0, unit: r.unit || '', stock_after: r.stock_after,
        kind: r.kind, reason: r.reason || '', reason_code: r.reason_code || '', note: r.note || '',
        stock_take_id: r.stock_take_id || '', take_kind: r.take_kind || '', pos_import_id: r.pos_import_id || '',
        invoice_number: number, invoice_id: (number && invoiceByNumber.get(number)) || '',
      }
    }),
  })
})

// ══════════════════════════════════════════════════════════════
// AUTH ROUTES  (declared before the generic CRUD — Hono matches in order)
// ══════════════════════════════════════════════════════════════
// There is deliberately NO open signup endpoint. Accounts are created by the
// super-admin on /api/admin/organizations after an actual conversation with
// the customer — see the accounts plan. That removes verification mail and bot
// defence entirely.
//
// The one exception is invite acceptance (below, near /api/team): the endpoint
// that creates a user is reachable only via an unguessable single-use token —
// one an owner copied out of their own Settings page, or one the super-admin's
// "Add a restaurant" emailed to the new owner (sendOwnerInviteEmail). Email is
// used for that message and for the forgotten-password link (see "Forgotten
// password" below); there is still no verification mail.

const MIN_PASSWORD_LEN = 8

function normalizeEmail(s: unknown): string {
  return String(s || '').trim().toLowerCase()
}

// ─── Account start date (migration 0058) ──────────────────────
// Stamps the moment an account's owner first signs in, once. From it:
//   invoice_start_date = 7 days earlier — /api/ai/parse-invoice refuses
//   invoices dated before that line (a fixed line, not a rolling window), so a
//   new account starts from recent invoices rather than a months-deep backlog.
// COALESCE keeps a date the operator already set from the admin screen before
// the owner arrived. `started_at IS NULL` makes every later call a no-op —
// existing accounts were backfilled by the migration, so they are never
// stamped and never get a limit.
//
// Fail-soft: a missing column (code deployed ahead of 0058) must never break
// signing in.
async function markOrgStarted(db: D1Database, orgId: string): Promise<void> {
  try {
    await db.prepare(
      `UPDATE organizations
          SET started_at = datetime('now'),
              invoice_start_date = COALESCE(invoice_start_date, date('now', '-7 days'))
        WHERE id = ? AND started_at IS NULL`,
    ).bind(orgId).run()
  } catch (e) {
    console.warn('markOrgStarted failed:', e instanceof Error ? e.message : String(e))
  }
}

// The org's "accept invoices from" date, or null for no limit. Fail-soft for
// the same reason: before 0058 is applied this must read as "no limit", not
// break invoice reading for every customer.
async function invoiceStartDate(db: D1Database, orgId: string | null): Promise<string | null> {
  if (!orgId) return null
  try {
    const row = await db.prepare('SELECT invoice_start_date FROM organizations WHERE id = ?')
      .bind(orgId).first<{ invoice_start_date: string | null }>()
    const d = row?.invoice_start_date || ''
    return /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : null
  } catch (_) {
    return null
  }
}

// The version of the Terms a person is recorded as agreeing to: the "Last
// updated" date on public/terms.html, as YYYY-MM-DD. Change the two together
// (tests/terms-acceptance.test.mjs fails if they drift). Bumping it does NOT
// ask anyone again — Terms §17 covers changes by notice — it only means later
// sign-ups are recorded against the new date.
const TERMS_VERSION = '2026-10-18'
const TERMS_REQUIRED = 'Please tick the box to agree to the Terms of Service and Privacy Policy.'

// Has this person still to agree (migration 0061)? Asked by /api/auth/me only,
// in its own query rather than in SESSION_USER_COLUMNS, so a database without
// the columns can never break sign-in: unreadable = don't ask. Super-admins are
// the operator, not a customer.
async function termsDue(db: D1Database, u: SessionUser): Promise<boolean> {
  if (u.role === 'super_admin') return false
  try {
    const row = await db.prepare('SELECT terms_accepted_at FROM users WHERE id = ?')
      .bind(u.id).first<{ terms_accepted_at: string | null }>()
    return !!row && !row.terms_accepted_at
  } catch (_) {
    return false
  }
}

function publicUser(u: SessionUser) {
  return {
    id: u.id, email: u.email, name: u.name, role: u.role,
    org_id: u.org_id, org_name: u.org_name, account_type: u.account_type,
    is_super_admin: u.role === 'super_admin',
    // Drives the read-only banner. Never true for a super-admin, who is exempt
    // from their customers' billing state.
    suspended: u.role !== 'super_admin' && !!u.org_suspended_at,
    suspend_reason: u.role !== 'super_admin' ? (u.org_suspend_reason || '') : '',
    // Drives nav hiding and the upgrade panels. A super-admin sees everything,
    // matching their exemption from gating in the /api/* middleware.
    plan: (u.org_plan || 'essential').toLowerCase(),
    features: u.role === 'super_admin'
      ? [...PRO_FEATURES]
      : [...planFeatures(u.org_plan)],
    // Team roles (0067): what the screens may offer this person. The server
    // checks every request itself; this only hides what would be refused.
    team_role: teamRoleOf(u.role),
    permissions: [...permissionsOf(u)],
  }
}

// ─── Which environment is this? ───────────────────────────────
// GET /api/env  →  { environment: 'production' | 'staging' }
//
// Drives the staging banner (public/static/env-banner.js) and nothing else.
// Public, and safe to be: it discloses nothing the address bar doesn't already,
// and it is needed BEFORE sign-in — the login screen is exactly where mistaking
// one site for the other begins.
//
// Anything other than the literal 'staging' answers 'production'. The banner
// promises a screen is safe to break, so the default must be the careful one: a
// missing or misspelt APP_ENV hides the banner on staging rather than painting
// one over live customer data.
app.get('/api/env', (c) => c.json({
  environment: c.env.APP_ENV === 'staging' ? 'staging' : 'production',
}))

// One-time bootstrap: creates the very first super-admin. Because there is no
// signup page, without this there would be no way to get the first account in.
// It refuses once ANY user exists, so it cannot be used to add a second
// back-door admin later.
app.post('/api/auth/bootstrap', async (c) => {
  if (!c.env.SESSION_SECRET) return c.json({ error: 'SESSION_SECRET is not configured on the server.' }, 500)

  const existing = await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM users`).first<{ n: number }>()
  if ((existing?.n || 0) > 0) {
    return c.json({ error: 'Already set up. Bootstrap is only available before the first account exists.' }, 409)
  }

  const body = await c.req.json().catch(() => ({})) as Record<string, unknown>
  const email = normalizeEmail(body.email)
  const password = String(body.password || '')
  if (!email.includes('@')) return c.json({ error: 'A valid email is required.' }, 400)
  if (password.length < MIN_PASSWORD_LEN) {
    return c.json({ error: `Password must be at least ${MIN_PASSWORD_LEN} characters.` }, 400)
  }

  const id = uid()
  const salt = randomHex(16)
  const hash = await hashPassword(password, salt)
  await c.env.DB.prepare(
    `INSERT INTO users (id, org_id, email, password_hash, password_salt, password_iter, role, name)
     VALUES (?, NULL, ?, ?, ?, ?, 'super_admin', ?)`,
  ).bind(id, email, hash, salt, PBKDF2_ITERATIONS, String(body.name || '')).run()

  return c.json({ ok: true, id, email, role: 'super_admin' })
})

app.post('/api/auth/login', async (c) => {
  if (!c.env.SESSION_SECRET) return c.json({ error: 'SESSION_SECRET is not configured on the server.' }, 500)

  const body = await c.req.json().catch(() => ({})) as Record<string, unknown>
  const email = normalizeEmail(body.email)
  const password = String(body.password || '')

  const row = await c.env.DB.prepare(
    `SELECT u.id, u.email, u.name, u.password_hash, u.password_salt, u.password_iter, u.role,
            u.org_id, o.archived_at AS org_archived_at
       FROM users u
       LEFT JOIN organizations o ON o.id = u.org_id
      WHERE u.email = ? AND u.archived_at IS NULL`,
  ).bind(email).first<any>()

  // Same message and roughly the same work whether the address is unknown or
  // the password is wrong — otherwise this endpoint becomes a way to discover
  // which emails have accounts.
  if (!row) {
    await hashPassword(password, 'no-such-user-dummy-salt')
    return c.json({ error: 'Email or password is incorrect.' }, 401)
  }
  const ok = await verifyPassword(password, row.password_salt, row.password_hash, row.password_iter)
  if (!ok) {
    await noteFailedLogin(c, row)
    // Word-for-word the unknown-address answer above, so a fifth failure
    // (which quietly emails the owner) is indistinguishable from any other.
    return c.json({ error: 'Email or password is incorrect.' }, 401)
  }

  // Closed account: say so. Checked only AFTER the password is verified, so
  // this can't be used to probe which addresses belong to closed accounts.
  // Telling the truth here matters — "Email or password is incorrect" would
  // send them hunting for a password problem that doesn't exist, and then to
  // us. A suspended account is deliberately NOT blocked: they need to get in
  // to read the banner explaining why they can't save anything.
  if (row.org_archived_at) {
    return c.json({ error: 'This account has been closed. Contact us if this is unexpected.' }, 403)
  }

  const expiresAt = Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS
  const token = await signSession(c.env.SESSION_SECRET, row.id, expiresAt)

  // A good password ends the streak: "5 wrong in a row" must mean in a row.
  await c.env.DB.prepare(`UPDATE users SET last_login_at = datetime('now'), failed_logins = 0 WHERE id = ?`).bind(row.id).run()
  // Legacy accounts are created with a ready-made password, so their first
  // login is the first sign-in. A no-op for every account already started.
  if (row.org_id) await markOrgStarted(c.env.DB, row.org_id)

  c.header('Set-Cookie', sessionCookieHeader(token, c.req.url, SESSION_TTL_SECONDS))

  // Load the user by id rather than calling currentUser(): the cookie was just
  // written to the RESPONSE, so the incoming request still has none and
  // currentUser() would read null. The frontend needs this to know where to
  // send the person after signing in (admin screen vs the app).
  const me = await c.env.DB.prepare(
    `SELECT ${SESSION_USER_COLUMNS}
       FROM users u
       LEFT JOIN organizations o ON o.id = u.org_id
      WHERE u.id = ?`,
  ).bind(row.id).first<SessionUser>()

  // login.html sends someone with no card yet to /start-trial.html.
  return c.json({ ok: true, user: me ? { ...publicUser(me), card_needed: await cardNeeded(c.env, me) } : null })
})

// ── Forgotten password ────────────────────────────────────────
// Two ways in, one mechanism: the customer clicks "Forgot password?" on the
// sign-in page, or the fifth consecutive wrong password emails the account's
// owner a link automatically. Both mint a single-use token, mail it, and let
// /api/auth/reset-password consume it.
//
// The rules that keep this from becoming a weapon:
//  · Every answer is identical whether or not the address has an account
//    (login and forgot-password alike), so neither reveals who is a customer.
//  · Emails are capped per user per hour — 3 in all, and an automatic
//    lockout mail only when NO link went out in the last hour. Typing wrong
//    passwords against someone else's address can therefore cost them at most
//    one email an hour, and it never locks them out: a wrong password is
//    refused, the right one still works.
//  · The email is sent AFTER the response (waitUntil), so a known address
//    doesn't answer measurably slower than an unknown one.
//  · Only the token's SHA-256 is stored, and the link is never returned by the
//    API — unlike invites there is no operator to hand it to.
const RESET_MINUTES = 60
const RESET_MAX_PER_HOUR = 3        // links per user per hour, however they were triggered
const LOCKOUT_AFTER_FAILURES = 5    // consecutive wrong passwords → automatic link

async function issuePasswordReset(
  c: any,
  user: { id: string; email: string; name?: string },
  reason: 'requested' | 'lockout',
): Promise<void> {
  const recent = await c.env.DB.prepare(
    `SELECT COUNT(*) AS n FROM password_resets
      WHERE user_id = ? AND created_at > datetime('now', '-1 hour')`,
  ).bind(user.id).first() as { n: number } | null
  const sentLastHour = recent?.n || 0
  if (sentLastHour >= (reason === 'lockout' ? 1 : RESET_MAX_PER_HOUR)) return

  const token = randomHex(32)
  const tokenHash = await sha256Hex(token)
  await c.env.DB.batch([
    // Only the newest link works: mark any earlier unused ones spent. Rows stay —
    // they are the rate-limit ledger above.
    c.env.DB.prepare(
      `UPDATE password_resets SET used_at = datetime('now') WHERE user_id = ? AND used_at IS NULL`,
    ).bind(user.id),
    c.env.DB.prepare(
      `INSERT INTO password_resets (id, user_id, token_hash, reason, expires_at)
       VALUES (?, ?, ?, ?, datetime('now', '+${RESET_MINUTES} minutes'))`,
    ).bind(uid(), user.id, tokenHash, reason),
  ])

  const base = String(c.env.PUBLIC_URL || new URL(c.req.url).origin).replace(/\/+$/, '')
  const url = `${base}/reset-password?token=${token}`
  const delivery = sendPasswordResetEmail(c.env, user.email, user.name || '', url, reason)
  try { c.executionCtx.waitUntil(delivery) } catch (_) { await delivery }
}

// Counts a wrong password against the account and, on the fifth in a row,
// emails a reset link. Fail-soft: this is a courtesy layered on the sign-in
// path, and it must never turn a wrong password into a 500 — or, if the
// migration hasn't reached a database yet, break signing in.
async function noteFailedLogin(c: any, user: { id: string; email: string; name?: string }) {
  try {
    const r = await c.env.DB.prepare(
      `UPDATE users SET failed_logins = failed_logins + 1 WHERE id = ? RETURNING failed_logins`,
    ).bind(user.id).first() as { failed_logins: number } | null
    if (!r || r.failed_logins < LOCKOUT_AFTER_FAILURES) return
    await c.env.DB.prepare(`UPDATE users SET failed_logins = 0 WHERE id = ?`).bind(user.id).run()
    await issuePasswordReset(c, user, 'lockout')
  } catch (e) {
    console.error('noteFailedLogin failed', e)
  }
}

// POST /api/auth/forgot-password  { email } — PUBLIC.
app.post('/api/auth/forgot-password', async (c) => {
  const body = await c.req.json().catch(() => ({})) as Record<string, unknown>
  const email = normalizeEmail(body.email)
  // Shape only. Anything that looks like an address gets the same answer.
  if (!email.includes('@')) return c.json({ error: 'Enter the email address you sign in with.' }, 400)

  // A closed account gets no link: it could not sign in afterwards anyway.
  const user = await c.env.DB.prepare(
    `SELECT u.id, u.email, u.name
       FROM users u
       LEFT JOIN organizations o ON o.id = u.org_id
      WHERE u.email = ? AND u.archived_at IS NULL AND o.archived_at IS NULL`,
  ).bind(email).first() as { id: string; email: string; name: string } | null
  if (user) {
    try { await issuePasswordReset(c, user, 'requested') }
    catch (e) { console.error('forgot-password failed', e) }   // still answer generically
  }
  return c.json({ ok: true })
})

// Shared by lookup and reset: the row for a still-usable token, or null.
async function findUsableReset(c: any, token: string) {
  if (!token) return null
  return await c.env.DB.prepare(
    `SELECT r.id, r.user_id
       FROM password_resets r
       JOIN users u ON u.id = r.user_id
       LEFT JOIN organizations o ON o.id = u.org_id
      WHERE r.token_hash = ? AND r.used_at IS NULL AND r.expires_at > datetime('now')
        AND u.archived_at IS NULL AND o.archived_at IS NULL`,
  ).bind(await sha256Hex(token)).first() as { id: string; user_id: string } | null
}

// POST /api/auth/reset-lookup  { token } — PUBLIC. Lets the reset page say "this
// link has expired" up front instead of after they've typed a password.
app.post('/api/auth/reset-lookup', async (c) => {
  const body = await c.req.json().catch(() => ({})) as Record<string, unknown>
  const found = await findUsableReset(c, String(body.token || ''))
  if (!found) return c.json({ error: 'This reset link is no longer valid.' }, 404)
  return c.json({ ok: true })
})

// POST /api/auth/reset-password  { token, password } — PUBLIC, token-gated.
// Consumes the link, sets the password, and signs the caller straight in.
app.post('/api/auth/reset-password', async (c) => {
  if (!c.env.SESSION_SECRET) return c.json({ error: 'SESSION_SECRET is not configured on the server.' }, 500)

  const body = await c.req.json().catch(() => ({})) as Record<string, unknown>
  const password = String(body.password || '')
  // Re-validated here for real; the lookup above only shaped the page.
  const found = await findUsableReset(c, String(body.token || ''))
  if (!found) return c.json({ error: 'This reset link is no longer valid. Request a new one from the sign-in page.' }, 404)
  if (password.length < MIN_PASSWORD_LEN) {
    return c.json({ error: `Password must be at least ${MIN_PASSWORD_LEN} characters.` }, 400)
  }

  const salt = randomHex(16)
  const hash = await hashPassword(password, salt)
  await c.env.DB.batch([
    c.env.DB.prepare(
      `UPDATE users SET password_hash = ?, password_salt = ?, password_iter = ?, failed_logins = 0 WHERE id = ?`,
    ).bind(hash, salt, PBKDF2_ITERATIONS, found.user_id),
    // Spends this link and any sibling: one reset, one password.
    c.env.DB.prepare(
      `UPDATE password_resets SET used_at = datetime('now') WHERE user_id = ? AND used_at IS NULL`,
    ).bind(found.user_id),
  ])

  const expiresAt = Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS
  const sessionToken = await signSession(c.env.SESSION_SECRET, found.user_id, expiresAt)
  c.header('Set-Cookie', sessionCookieHeader(sessionToken, c.req.url, SESSION_TTL_SECONDS))

  const me = await c.env.DB.prepare(
    `SELECT ${SESSION_USER_COLUMNS}
       FROM users u
       LEFT JOIN organizations o ON o.id = u.org_id
      WHERE u.id = ?`,
  ).bind(found.user_id).first<SessionUser>()
  return c.json({ ok: true, user: me ? publicUser(me) : null })
})

app.post('/api/auth/logout', async (c) => {
  // Max-Age=0 expires the cookie immediately.
  c.header('Set-Cookie', sessionCookieHeader('', c.req.url, 0))
  return c.json({ ok: true })
})

// The frontend's "am I signed in?" check. 200 with the user, or 401.
app.get('/api/auth/me', async (c) => {
  const me = await currentUser(c)
  if (!me) return c.json({ error: 'Not signed in.' }, 401)

  // When a super-admin is viewing a customer's data, say so — the app uses this
  // to show the warning bar, and it's how the operator knows whose numbers
  // they're looking at.
  let viewing_as = null
  if (me.role === 'super_admin') {
    const viewOrg = readCookie(c.req.header('cookie'), VIEW_ORG_COOKIE)
    if (viewOrg) {
      const o = await c.env.DB.prepare('SELECT id, name FROM organizations WHERE id = ?')
        .bind(viewOrg).first<{ id: string; name: string }>()
      if (o) viewing_as = o
    }
  }
  // Drives the one-time "please agree to our Terms" panel (utils.js).
  const terms_due = await termsDue(c.env.DB, me)
  // Sends the app to /start-trial.html (utils.js), so no page opens without a card.
  const card_needed = await cardNeeded(c.env, me)
  // Which tax names the screens show (GST/HST, PST/RST). The org being viewed,
  // so an operator viewing as a customer sees that customer's names.
  const province = await orgProvince(c.env.DB,
    me.role === 'super_admin' ? (viewing_as?.id ?? null) : me.org_id)
  return c.json({ user: { ...publicUser(me), terms_due, card_needed, province }, viewing_as })
})

// ── Super-admin: view a customer's data without their password ──
// POST /api/admin/view-as   Body: { org_id }  — omit/null to stop viewing.
//
// Sets a cookie that orgOf() reads. The operator stays signed in AS THEMSELVES
// throughout — they are not becoming the customer. That distinction is what
// keeps the audit trail honest ("Simone viewed Bella's Pizzeria", not "Maria
// did something at 2am"), and it means the customer's password stays entirely
// their own business: they can change it whenever they like without ever
// locking the operator out.
app.post('/api/admin/view-as', async (c) => {
  if (!await requireSuperAdmin(c)) return c.json({ error: 'Not authorized.' }, 403)

  const body = await c.req.json().catch(() => ({})) as { org_id?: string | null }
  const orgId = (body.org_id || '').trim()

  if (!orgId) {
    c.header('Set-Cookie', `${VIEW_ORG_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`)
    return c.json({ ok: true, viewing_as: null })
  }

  const org = await c.env.DB.prepare('SELECT id, name FROM organizations WHERE id = ?')
    .bind(orgId).first<{ id: string; name: string }>()
  if (!org) return c.json({ error: 'Restaurant not found.' }, 404)

  const secure = new URL(c.req.url).protocol === 'https:' ? ' Secure;' : ''
  c.header('Set-Cookie',
    `${VIEW_ORG_COOKIE}=${encodeURIComponent(org.id)}; Path=/; HttpOnly;${secure} SameSite=Lax; Max-Age=${60 * 60 * 8}`)
  return c.json({ ok: true, viewing_as: org })
})

// ── Change your own password ──────────────────────────────────
// Requires the current one, so a borrowed unlocked laptop can't be used to
// lock the real owner out. No email involved: there is no reset link to send.
// POST /api/auth/accept-terms  { agree: true } — the one-time panel shown to
// someone whose account predates the acceptance record. Keeps the FIRST
// record: pressing it again never moves the date.
app.post('/api/auth/accept-terms', async (c) => {
  const me = await currentUser(c)
  if (!me) return c.json({ error: 'Not signed in.' }, 401)
  const body = await c.req.json().catch(() => ({})) as Record<string, unknown>
  if (body.agree !== true) return c.json({ error: TERMS_REQUIRED }, 400)

  await c.env.DB.prepare(
    `UPDATE users SET terms_version = ?, terms_accepted_at = datetime('now')
      WHERE id = ? AND terms_accepted_at IS NULL`,
  ).bind(TERMS_VERSION, me.id).run()
  return c.json({ ok: true })
})

app.post('/api/auth/change-password', async (c) => {
  const me = await currentUser(c)
  if (!me) return c.json({ error: 'Not signed in.' }, 401)

  const body = await c.req.json().catch(() => ({})) as Record<string, unknown>
  const currentPassword = String(body.current_password || '')
  const newPassword = String(body.new_password || '')
  if (newPassword.length < MIN_PASSWORD_LEN) {
    return c.json({ error: `New password must be at least ${MIN_PASSWORD_LEN} characters.` }, 400)
  }

  const row = await c.env.DB.prepare(
    'SELECT password_hash, password_salt, password_iter FROM users WHERE id = ?',
  ).bind(me.id).first<any>()
  if (!row) return c.json({ error: 'Not signed in.' }, 401)

  const ok = await verifyPassword(currentPassword, row.password_salt, row.password_hash, row.password_iter)
  if (!ok) return c.json({ error: 'Current password is incorrect.' }, 403)

  const salt = randomHex(16)
  const hash = await hashPassword(newPassword, salt)
  await c.env.DB.prepare(
    'UPDATE users SET password_hash = ?, password_salt = ?, password_iter = ? WHERE id = ?',
  ).bind(hash, salt, PBKDF2_ITERATIONS, me.id).run()

  return c.json({ ok: true })
})

// ══════════════════════════════════════════════════════════════
// TEAM — an owner invites teammates into their own organization.
//
// Each invite carries the role the person will have (team roles, 0067): Manager
// or Kitchen staff, never above the inviter's own. What each role may do is in
// ROLE_DEFAULTS / roleSettings() and is checked in the /api/* middleware.
//
// Copy-link, not email: the owner generates a link and shares it however
// they like (text, WhatsApp, in person). Matches migrations/0034's own
// comment on the invites table and the same no-email-infrastructure
// decision already made for password reset.
// ══════════════════════════════════════════════════════════════

// GET /api/account/plan — what this business is on and how much of it they have
// used. Feeds the Plan & usage card in Settings. Read-only, org-scoped by hand, and
// deliberately NOT plan-gated (an Essential customer is exactly who needs to see it).
// `invoice_reads.cap` is 0 for "no monthly limit", the same convention as
// effectiveInvoiceCap. `used` counts ai_parse_log rows — the same figure the cap
// itself enforces — so the card can never disagree with the block.
app.get('/api/account/plan', async (c) => {
  const org = orgOf(c)
  if (!org) return c.json({ error: 'No organization.' }, 400)

  const row = await c.env.DB.prepare(
    'SELECT plan, account_type, invoice_cap, created_at FROM organizations WHERE id = ?',
  ).bind(org).first() as { plan: string | null; account_type: string | null; invoice_cap: number | null; created_at: string | null } | null
  if (!row) return c.json({ error: 'No organization.' }, 404)

  const plan = (row.plan || 'essential').toLowerCase()
  const now = new Date()
  const resets = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1))
  return c.json({
    plan,
    label: planLabel(row.plan, row.account_type),
    invoice_reads: {
      used: await monthlyInvoiceParses(c.env.DB, org),
      cap: effectiveInvoiceCap(row),
      resets_on: resets.toISOString().slice(0, 10),
    },
    // What upgrading would add. Empty on Pro, so the card has nothing to sell.
    pro_features: plan === 'pro' ? [] : [...PRO_FEATURES],
    // Earliest invoice date AI reading accepts (migration 0058), or null for
    // no limit. The upload page shows it so nobody pays a read to find out.
    invoice_start_date: await invoiceStartDate(c.env.DB, org),
  })
})

// GET /api/team — this org's active users and pending (unaccepted) invites.
app.get('/api/team', async (c) => {
  const org = orgOf(c)
  if (!org) return c.json({ error: 'No organization to manage.' }, 400)

  const users = await c.env.DB.prepare(
    `SELECT id, email, name, role, created_at, last_login_at
       FROM users WHERE org_id = ? AND archived_at IS NULL ORDER BY created_at`,
  ).bind(org).all()

  const invites = await c.env.DB.prepare(
    `SELECT id, email, name, role, token, created_at, expires_at
       FROM invites WHERE org_id = ? AND accepted_at IS NULL ORDER BY created_at DESC`,
  ).bind(org).all()

  // The switches (team roles, 0067) and which of them this person may change.
  const orgRow = await c.env.DB.prepare('SELECT role_permissions FROM organizations WHERE id = ?')
    .bind(org).first<{ role_permissions: string | null }>()
  const settings = roleSettings(orgRow?.role_permissions)
  const me = c.get('user') as SessionUser
  const myRole = teamRoleOf(me.role)
  const isOwner = myRole === 'owner' || myRole === 'super_admin'
  const roleOf = (r: Record<string, unknown>) => ({ ...r, role: teamRoleOf(String(r.role || '')) })

  return c.json({
    users: (users.results || []).map(roleOf),
    invites: (invites.results || []).map(roleOf),
    roles: {
      my_role: myRole,
      switches: ROLE_PERMISSIONS,
      defaults: ROLE_DEFAULTS,
      settings,
      can_edit: { manager: isOwner, kitchen: isOwner || (myRole === 'manager' && settings.managers_edit_kitchen) },
      can_change_roles: isOwner,
      invitable: invitableRoles(myRole),
    },
  })
})

// The roles this person may give someone they invite: never above their own.
function invitableRoles(myRole: TeamRole | 'super_admin'): TeamRole[] {
  if (myRole === 'owner' || myRole === 'super_admin' || myRole === 'manager') return ['manager', 'kitchen']
  return ['kitchen']
}

// POST /api/team/:id/role  { role: 'manager' | 'kitchen' } — owner only. The
// owner's own role never changes here (handing the account over is not built).
app.post('/api/team/:id/role', async (c) => {
  const org = orgOf(c)
  if (!org) return c.json({ error: 'No organization to manage.' }, 400)
  const me = c.get('user') as SessionUser
  const myRole = teamRoleOf(me.role)
  if (myRole !== 'owner' && myRole !== 'super_admin') return permissionRefused(c, null)
  const body = await c.req.json().catch(() => ({})) as Record<string, unknown>
  const role = String(body.role || '')
  if (role !== 'manager' && role !== 'kitchen') return c.json({ error: 'Choose Manager or Kitchen staff.' }, 400)
  const { id } = c.req.param()
  const target = await c.env.DB.prepare(
    'SELECT id, role FROM users WHERE id = ? AND org_id = ? AND archived_at IS NULL',
  ).bind(id, org).first<{ id: string; role: string }>()
  if (!target) return c.json({ error: 'Teammate not found.' }, 404)
  if (teamRoleOf(target.role) === 'owner') return c.json({ error: "The owner's role can't be changed." }, 400)
  await c.env.DB.prepare('UPDATE users SET role = ? WHERE id = ? AND org_id = ?').bind(role, id, org).run()
  return c.json({ ok: true, role })
})

// POST /api/team/permissions
//   { role: 'manager' | 'kitchen', permissions: { pnl: true, ... }, managers_edit_kitchen?: bool }
// The owner changes either role; a manager only Kitchen staff, and only while
// the owner allows it. managers_edit_kitchen is the owner's alone.
app.post('/api/team/permissions', async (c) => {
  const org = orgOf(c)
  if (!org) return c.json({ error: 'No organization to manage.' }, 400)
  const me = c.get('user') as SessionUser
  const myRole = teamRoleOf(me.role)
  const isOwner = myRole === 'owner' || myRole === 'super_admin'
  const body = await c.req.json().catch(() => ({})) as Record<string, any>
  const role = String(body.role || '')
  if (role !== 'manager' && role !== 'kitchen') return c.json({ error: 'Unknown role.' }, 400)

  const row = await c.env.DB.prepare('SELECT role_permissions FROM organizations WHERE id = ?')
    .bind(org).first<{ role_permissions: string | null }>()
  const settings = roleSettings(row?.role_permissions)
  const allowed = isOwner || (myRole === 'manager' && role === 'kitchen' && settings.managers_edit_kitchen)
  if (!allowed) return permissionRefused(c, null)
  if ('managers_edit_kitchen' in body && !isOwner) return permissionRefused(c, null)

  const incoming = body.permissions && typeof body.permissions === 'object' ? body.permissions : {}
  for (const p of ROLE_PERMISSIONS) if (typeof incoming[p] === 'boolean') settings[role][p] = incoming[p]
  if (typeof body.managers_edit_kitchen === 'boolean') settings.managers_edit_kitchen = body.managers_edit_kitchen

  await c.env.DB.prepare('UPDATE organizations SET role_permissions = ? WHERE id = ?')
    .bind(JSON.stringify(settings), org).run()
  return c.json({ ok: true, settings })
})

// POST /api/team/invite  { email, name } — invite a teammate BY EMAIL (see
// emailTeamInvite for the caps). Name and email are both required: the link is
// bound to that address at acceptance (see accept-invite). The invite row is
// created BEFORE the send and kept if the send fails; `emailed` says whether the
// mail went out and `email_error` says why not, so the page can offer the link as
// a fallback instead of losing the invite.
app.post('/api/team/invite', async (c) => {
  const org = orgOf(c)
  if (!org) return c.json({ error: 'No organization to manage.' }, 400)

  const body = await c.req.json().catch(() => ({})) as Record<string, unknown>
  const email = normalizeEmail(body.email)
  const name = String(body.name || '').trim()
  const me = c.get('user') as SessionUser
  // Team roles (0067): the role they'll have, never above the inviter's own.
  const role = String(body.role || 'kitchen') as TeamRole
  if (!invitableRoles(teamRoleOf(me.role)).includes(role)) {
    return c.json({ error: "You can't invite someone with that role." }, 403)
  }
  if (!name) return c.json({ error: 'A name is required.' }, 400)
  if (!email.includes('@')) return c.json({ error: 'A valid email is required.' }, 400)

  // Duplicates — checked against THIS organization only, before anything is
  // created or emailed (so a refusal costs no email allowance). Deliberately
  // never "does this address have an account anywhere": answering that would tell
  // one customer whether a person is another customer's user. An address that
  // belongs to a different business goes through as normal and simply cannot be
  // accepted (accept-invite refuses it), exactly as it did before this check.
  const onTeam = await c.env.DB.prepare(
    `SELECT archived_at FROM users WHERE org_id = ? AND lower(email) = ? LIMIT 1`,
  ).bind(org, email).first() as { archived_at: string | null } | null
  if (onTeam) {
    return c.json({
      error: onTeam.archived_at
        ? `${email} was deactivated on your team, so they can't be invited again. Contact us to bring them back.`
        : `${email} is already on your team.`,
    }, 409)
  }
  const pendingInvite = await c.env.DB.prepare(
    `SELECT id FROM invites WHERE org_id = ? AND lower(email) = ? AND accepted_at IS NULL LIMIT 1`,
  ).bind(org, email).first()
  if (pendingInvite) {
    return c.json({ error: `${email} already has a pending invite. Use Resend on it instead.` }, 409)
  }

  const id = uid()
  const token = randomHex(32)
  await c.env.DB.prepare(
    `INSERT INTO invites (id, org_id, email, name, role, token, created_by, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now', '+7 days'))`,
  ).bind(id, org, email, name, role, token, me.id).run()

  const sent = await emailTeamInvite(c, org, token, name, email)
  return c.json({ id, token, emailed: sent.ok, ...(sent.ok ? {} : { email_error: sent.error }) }, 201)
})

// POST /api/team/invites/:id/resend — email a pending invite again. Counts against
// the same caps. It also restarts the 7 days, since the usual reason to resend is
// that the first email went unread until it was too late.
app.post('/api/team/invites/:id/resend', async (c) => {
  const org = orgOf(c)
  if (!org) return c.json({ error: 'No organization to manage.' }, 400)
  const { id } = c.req.param()

  const invite = await c.env.DB.prepare(
    `SELECT id, email, name, token FROM invites WHERE id = ? AND org_id = ? AND accepted_at IS NULL`,
  ).bind(id, org).first() as { id: string; email: string; name: string; token: string } | null
  if (!invite) return c.json({ error: 'Invite not found.' }, 404)
  if (!invite.email.includes('@')) {
    return c.json({ error: 'This invite has no email address. Copy the link and send it yourself.' }, 400)
  }

  const sent = await emailTeamInvite(c, org, invite.token, invite.name, invite.email)
  if (sent.ok) {
    await c.env.DB.prepare(
      `UPDATE invites SET expires_at = datetime('now', '+${INVITE_DAYS} days') WHERE id = ? AND org_id = ?`,
    ).bind(id, org).run()
  }
  return c.json({ ok: sent.ok, ...(sent.ok ? {} : { error: sent.error }) }, sent.ok ? 200 : 429)
})

// POST /api/team/invites/:id/revoke — cancel a not-yet-accepted invite.
// Hard delete: an unaccepted invite carries no financial or stock history, so
// the usual soft-delete invariant doesn't apply here.
app.post('/api/team/invites/:id/revoke', async (c) => {
  const org = orgOf(c)
  if (!org) return c.json({ error: 'No organization to manage.' }, 400)
  const { id } = c.req.param()

  const result = await c.env.DB.prepare(
    `DELETE FROM invites WHERE id = ? AND org_id = ? AND accepted_at IS NULL`,
  ).bind(id, org).run()
  if (!result.meta.changes) return c.json({ error: 'Invite not found.' }, 404)

  return c.json({ ok: true })
})

// POST /api/team/:id/archive — deactivate a teammate.
app.post('/api/team/:id/archive', async (c) => {
  const org = orgOf(c)
  if (!org) return c.json({ error: 'No organization to manage.' }, 400)
  const { id } = c.req.param()
  const me = c.get('user') as SessionUser

  // Confirm the target is actually in the caller's org BEFORE either safety
  // check runs. Getting this order wrong doesn't open a security hole — the
  // UPDATE below is scoped by org_id regardless — but it did produce a
  // confusing failure the first time this was tested cross-org: an org of
  // one refusing to archive a stranger from a different account, with an
  // error message ("last active person") that was true of the CALLER's own
  // org and had nothing to do with why the request actually failed.
  const target = await c.env.DB.prepare(
    `SELECT id, role FROM users WHERE id = ? AND org_id = ? AND archived_at IS NULL`,
  ).bind(id, org).first<{ id: string; role: string }>()
  if (!target) return c.json({ error: 'Teammate not found.' }, 404)
  // Team roles (0067): the owner can't be removed, and nobody removes someone
  // with a role above their own.
  const targetRole = teamRoleOf(target.role)
  const myRole = teamRoleOf(me.role)
  if (targetRole === 'owner') return c.json({ error: "The owner of the account can't be deactivated." }, 400)
  if (myRole === 'kitchen' && targetRole !== 'kitchen') return permissionRefused(c, null)

  if (id === me.id) return c.json({ error: "You can't deactivate your own account." }, 400)

  const activeCount = await c.env.DB.prepare(
    `SELECT COUNT(*) AS n FROM users WHERE org_id = ? AND archived_at IS NULL`,
  ).bind(org).first<{ n: number }>()
  if ((activeCount?.n || 0) <= 1) {
    return c.json({ error: 'This is the last active person on the account — nothing to deactivate down to.' }, 400)
  }

  await c.env.DB.prepare(
    `UPDATE users SET archived_at = datetime('now') WHERE id = ? AND org_id = ? AND archived_at IS NULL`,
  ).bind(id, org).run()

  return c.json({ ok: true })
})

// POST /api/invites/lookup  { token } — PUBLIC. Lets the accept-invite page
// show who's inviting before asking for a password. One error message for
// unknown/expired/already-used, so the response shape can't be used to probe
// which tokens are real.
app.post('/api/invites/lookup', async (c) => {
  const body = await c.req.json().catch(() => ({})) as Record<string, unknown>
  const token = String(body.token || '')
  const invalid = () => c.json({ error: 'This invite link is no longer valid.' }, 404)
  if (!token) return invalid()

  const invite = await c.env.DB.prepare(
    `SELECT i.email, i.name, i.role, o.name AS org_name
       FROM invites i JOIN organizations o ON o.id = i.org_id
      WHERE i.token = ? AND i.accepted_at IS NULL
        AND (i.expires_at IS NULL OR i.expires_at > datetime('now'))`,
  ).bind(token).first<{ email: string; name: string; role: string; org_name: string }>()
  if (!invite) return invalid()

  // Only the owner is asked for the business's name and address.
  return c.json({ email: invite.email, name: invite.name, org_name: invite.org_name, owner: invite.role === 'owner' })
})

// POST /api/auth/accept-invite  { token, name, email, password, agree } — PUBLIC.
// The owner's invite also needs { business_name, street_address, city, province,
// postal_code } (0069); a teammate's ignores them, so nobody but the owner can
// rename or move the business.
// Creates the user, consumes the invite, and signs the caller straight in —
// see the note above /api/auth/login for why this is the one exception to
// "no signup endpoint".
app.post('/api/auth/accept-invite', async (c) => {
  if (!c.env.SESSION_SECRET) return c.json({ error: 'SESSION_SECRET is not configured on the server.' }, 500)

  const body = await c.req.json().catch(() => ({})) as Record<string, unknown>
  const token = String(body.token || '')
  const name = String(body.name || '').trim()
  const email = normalizeEmail(body.email)
  const password = String(body.password || '')

  const invalid = () => c.json({ error: 'This invite link is no longer valid.' }, 404)
  if (!token) return invalid()

  // Re-validate for real — the client's earlier /api/invites/lookup call is
  // not trusted, it only shaped the form.
  const invite = await c.env.DB.prepare(
    `SELECT id, org_id, email, role FROM invites WHERE token = ? AND accepted_at IS NULL
       AND (expires_at IS NULL OR expires_at > datetime('now'))`,
  ).bind(token).first<{ id: string; org_id: string; email: string; role: string }>()
  if (!invite) return invalid()

  // A link that was emailed to someone is for that address. Without this, whoever
  // gets hold of the link (forwarded mail, a shared inbox) could register any
  // other address as the account's owner.
  if (invite.email && email !== normalizeEmail(invite.email)) {
    return c.json({ error: 'Please use the email address this invite was sent to.' }, 400)
  }

  if (!name) return c.json({ error: 'Please enter your name.' }, 400)
  if (!email.includes('@')) return c.json({ error: 'A valid email is required.' }, 400)
  if (password.length < MIN_PASSWORD_LEN) {
    return c.json({ error: `Password must be at least ${MIN_PASSWORD_LEN} characters.` }, 400)
  }
  // No account without the agreement: the tick box is checked here, not only
  // in the page, so the record below can't be skipped.
  if (body.agree !== true) return c.json({ error: TERMS_REQUIRED }, 400)
  const business = invite.role === 'owner' ? signupBusiness(body) : null
  if (business && 'error' in business) return c.json({ error: business.error }, 400)
  // Global unique index on users.email — must be re-checked at redemption
  // time, not just when the invite was created, since two people could
  // accept different invites with the same email in the meantime.
  const clash = await c.env.DB.prepare(`SELECT id FROM users WHERE email = ?`).bind(email).first()
  if (clash) return c.json({ error: 'That email already has an account.' }, 409)

  const userId = uid()
  const salt = randomHex(16)
  const hash = await hashPassword(password, salt)

  await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO users (id, org_id, email, password_hash, password_salt, password_iter, role, name,
                          terms_version, terms_accepted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`,
    ).bind(userId, invite.org_id, email, hash, salt, PBKDF2_ITERATIONS,
           // The role the invite was sent with (0067); an operator's invite is the owner's.
           TEAM_ROLES.includes(invite.role as TeamRole) ? invite.role : 'kitchen', name, TERMS_VERSION),
    c.env.DB.prepare(`UPDATE invites SET accepted_at = datetime('now') WHERE id = ?`).bind(invite.id),
    ...(business ? [c.env.DB.prepare(
      `UPDATE organizations SET name = ?, street_address = ?, city = ?, province = ?, postal_code = ? WHERE id = ?`,
    ).bind(business.name, business.street, business.city, business.province, business.postal, invite.org_id)] : []),
  ])
  // Accepting the owner invite signs them straight in (below), so this is the
  // account's first sign-in. A teammate joining later is a no-op.
  await markOrgStarted(c.env.DB, invite.org_id)

  // Sign the caller in immediately — same shape as /api/auth/login — so a new
  // teammate lands in the app rather than at a login screen right after
  // setting the password they just typed.
  const expiresAt = Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS
  const sessionToken = await signSession(c.env.SESSION_SECRET, userId, expiresAt)
  c.header('Set-Cookie', sessionCookieHeader(sessionToken, c.req.url, SESSION_TTL_SECONDS))

  const me = await c.env.DB.prepare(
    `SELECT ${SESSION_USER_COLUMNS}
       FROM users u
       LEFT JOIN organizations o ON o.id = u.org_id
      WHERE u.id = ?`,
  ).bind(userId).first<SessionUser>()

  return c.json({ ok: true, user: me ? publicUser(me) : null })
})

// ── Super-admin: reset someone's forgotten password ───────────
// The manual-onboarding counterpart to a reset email: the operator sets a new
// temporary password and tells the customer, exactly as at signup. Deliberately
// does NOT reveal the old one — it is not recoverable, only replaceable.
app.post('/api/admin/users/reset-password', async (c) => {
  if (!await requireSuperAdmin(c)) return c.json({ error: 'Not authorized.' }, 403)

  const body = await c.req.json().catch(() => ({})) as Record<string, unknown>
  const email = normalizeEmail(body.email)
  const newPassword = String(body.new_password || '')
  if (newPassword.length < MIN_PASSWORD_LEN) {
    return c.json({ error: `Password must be at least ${MIN_PASSWORD_LEN} characters.` }, 400)
  }

  const user = await c.env.DB.prepare(
    'SELECT id, email FROM users WHERE email = ? AND archived_at IS NULL',
  ).bind(email).first<{ id: string; email: string }>()
  if (!user) return c.json({ error: 'No account with that email.' }, 404)

  const salt = randomHex(16)
  const hash = await hashPassword(newPassword, salt)
  await c.env.DB.prepare(
    'UPDATE users SET password_hash = ?, password_salt = ?, password_iter = ? WHERE id = ?',
  ).bind(hash, salt, PBKDF2_ITERATIONS, user.id).run()

  return c.json({ ok: true, email: user.email })
})

// ── Super-admin: create a customer account ────────────────────
// This is the manual-onboarding path that replaces a signup page. Creates the
// organization and its owner user together, since one is useless without the
// other.
async function requireSuperAdmin(c: any): Promise<SessionUser | null> {
  const me = await currentUser(c)
  if (!me || me.role !== 'super_admin') return null
  return me
}

// GET /api/admin/organizations?from=YYYY-MM-DD&to=YYYY-MM-DD
//
// `from`/`to` scope the AI usage columns only — the account list itself is
// always complete, so filtering to a date range never makes a restaurant vanish
// from the screen. `to` is inclusive of the whole day.
app.get('/api/admin/organizations', async (c) => {
  if (!await requireSuperAdmin(c)) return c.json({ error: 'Not authorized.' }, 403)
  // The 48-hour release, for every account, before counting what's waiting.
  await releaseOverdueInvoices(c, undefined)

  // Blank/absent = all time. Anything not shaped like a date is ignored rather
  // than rejected: a half-typed date in the picker shouldn't error the page.
  const dateOnly = (v: string | undefined) => (/^\d{4}-\d{2}-\d{2}$/.test(v || '') ? v! : '')
  const from = dateOnly(c.req.query('from'))
  const to   = dateOnly(c.req.query('to'))
  const fromTs = from ? `${from} 00:00:00` : '0000-01-01 00:00:00'
  const toTs   = to   ? `${to} 23:59:59`   : '9999-12-31 23:59:59'

  const { results } = await c.env.DB.prepare(
    `SELECT o.id, o.name, o.account_type, o.created_at, o.archived_at,
            o.suspended_at, o.suspend_reason, o.plan, o.invoice_cap,
            o.started_at, o.invoice_start_date, o.review_mode,
            o.billing_status, o.billing_next_at, o.billing_change, o.billing_change_at, o.billing_exempt,
            o.billing_price_id,
            (SELECT COUNT(*) FROM users u WHERE u.org_id = o.id AND u.archived_at IS NULL) AS user_count,
            (SELECT email FROM users u WHERE u.org_id = o.id AND u.role = 'owner'
              ORDER BY u.created_at LIMIT 1) AS owner_email,
            -- When that owner agreed to the Terms (0061); NULL = not yet.
            (SELECT terms_accepted_at FROM users u WHERE u.org_id = o.id AND u.role = 'owner'
              ORDER BY u.created_at LIMIT 1) AS owner_terms_accepted_at,
            -- An owner who was emailed a link but hasn't chosen a password yet has
            -- no users row, so without these the account would show no owner at
            -- all. Latest unaccepted invite; "expired" so the row can offer Resend.
            (SELECT i.email FROM invites i WHERE i.org_id = o.id AND i.accepted_at IS NULL
              ORDER BY i.created_at DESC LIMIT 1) AS pending_invite_email,
            (SELECT (i.expires_at IS NOT NULL AND i.expires_at <= datetime('now'))
               FROM invites i WHERE i.org_id = o.id AND i.accepted_at IS NULL
              ORDER BY i.created_at DESC LIMIT 1) AS pending_invite_expired,
            -- Anthropic spend, from the per-call log rather than from invoices:
            -- a parse the customer abandoned still cost money, and a multi-page
            -- invoice is several calls. Voided invoices are likewise still
            -- counted — the parse was billed whichever way the invoice went.
            -- Only invoice parsing appears here; parse-recipe discards its usage.
            (SELECT COALESCE(SUM(l.cost), 0) FROM ai_parse_log l
              WHERE l.org_id = o.id AND l.kind = 'invoice'
                AND l.created_at >= ?1 AND l.created_at <= ?2) AS ai_cost_total,
            (SELECT COUNT(*) FROM ai_parse_log l
              WHERE l.org_id = o.id AND l.kind = 'invoice'
                AND l.created_at >= ?1 AND l.created_at <= ?2) AS ai_parse_count,
            -- Always the CURRENT month regardless of the filter: the cap is a
            -- monthly allowance, so "used this month" is the only reading of it
            -- that means anything. Shown alongside, never in place of, the
            -- filtered figures.
            (SELECT COUNT(*) FROM ai_parse_log l
              WHERE l.org_id = o.id AND l.kind = 'invoice'
                AND l.created_at >= ?3) AS parses_this_month,
            -- Times this account was refused a parse for being over its cap,
            -- within the filtered range. The demand a hard block hides.
            (SELECT COUNT(*) FROM ai_cap_blocks b
              WHERE b.org_id = o.id
                AND b.created_at >= ?1 AND b.created_at <= ?2) AS cap_blocks,
            -- Self-serve spot-check queue. Deliberately NOT scoped by the
            -- from/to range above — a backlog must never vanish because of a
            -- date picker. 'Action Required' is a real AI-parsed draft
            -- awaiting review; 'Manual Entry' is a separate, orphaned stub
            -- state (see ensure-invoice) that no code ever advances, so it is
            -- counted apart rather than inflating a number Simone is meant to
            -- be able to clear to zero. Archived organizations are excluded
            -- entirely — a closed relationship is out of his hands the same
            -- way a Closed invoice is.
            (SELECT COUNT(*) FROM invoices i
              WHERE i.org_id = o.id AND o.archived_at IS NULL
                AND i.status = 'Action Required'
                AND i.voided_at IS NULL AND i.reviewed_at IS NULL) AS waiting_unchecked,
            (SELECT COUNT(*) FROM invoices i
              WHERE i.org_id = o.id AND o.archived_at IS NULL
                AND i.status = 'Action Required'
                AND i.voided_at IS NULL AND i.reviewed_at IS NOT NULL) AS waiting_checked,
            (SELECT COUNT(*) FROM invoices i
              WHERE i.org_id = o.id AND o.archived_at IS NULL
                AND i.status = 'Manual Entry'
                AND i.voided_at IS NULL) AS waiting_stub,
            (SELECT MIN(i.created_at) FROM invoices i
              WHERE i.org_id = o.id AND o.archived_at IS NULL
                AND i.status = 'Action Required'
                AND i.voided_at IS NULL AND i.reviewed_at IS NULL) AS waiting_oldest,
            -- The invoice id behind waiting_oldest, so the admin queue can
            -- deep-link straight to it (invoices.js already handles ?open=)
            -- instead of landing on the list and making him find it himself.
            (SELECT i.id FROM invoices i
              WHERE i.org_id = o.id AND o.archived_at IS NULL
                AND i.status = 'Action Required'
                AND i.voided_at IS NULL AND i.reviewed_at IS NULL
              ORDER BY i.created_at LIMIT 1) AS waiting_oldest_id,
            -- Operator check (migration 0060): invoices the customer can't act
            -- on until Simone releases them. This is HIS queue — the one that
            -- holds a customer up — so it is counted first and on its own.
            (SELECT COUNT(*) FROM invoices i
              WHERE i.org_id = o.id AND o.archived_at IS NULL
                AND i.status = 'Processing' AND i.voided_at IS NULL) AS processing_count,
            (SELECT MIN(i.created_at) FROM invoices i
              WHERE i.org_id = o.id AND o.archived_at IS NULL
                AND i.status = 'Processing' AND i.voided_at IS NULL) AS processing_oldest,
            (SELECT i.id FROM invoices i
              WHERE i.org_id = o.id AND o.archived_at IS NULL
                AND i.status = 'Processing' AND i.voided_at IS NULL
              ORDER BY i.created_at LIMIT 1) AS processing_oldest_id
       FROM organizations o
      ORDER BY o.created_at DESC`,
  ).bind(fromTs, toTs, monthStart()).all()

  // plan_label is resolved here, not in admin.html, so the name a commissary is
  // sold under has exactly one definition. The raw `plan` still goes out beside
  // it — the picker needs the entitlement to decide what it may offer.
  // reviewing_now: whether a new upload would go to Processing today — the
  // same function the upload uses, so the admin screen can't disagree with it.
  // Province (0068) read on its own, so the list still loads without the column.
  const provinces = new Map<string, string>()
  try {
    const pr = await c.env.DB.prepare('SELECT id, province FROM organizations').all<{ id: string; province: string | null }>()
    for (const r of pr.results ?? []) provinces.set(r.id, String(r.province || 'BC').toUpperCase())
  } catch (_) { /* before 0068: everyone reads BC */ }
  // The address the owner gave at sign-up (0069), same fail-soft reason.
  const addresses = new Map<string, string>()
  try {
    const ar = await c.env.DB.prepare('SELECT id, street_address, city, postal_code FROM organizations WHERE street_address IS NOT NULL')
      .all<{ id: string; street_address: string; city: string | null; postal_code: string | null }>()
    for (const r of ar.results ?? []) addresses.set(r.id, [r.street_address, r.city, r.postal_code].filter(Boolean).join(', '))
  } catch (_) { /* before 0069: no addresses */ }
  const rows = (results || []).map((o: any) => ({
    ...o, province: provinces.get(o.id) || 'BC', address: addresses.get(o.id) || '',
    plan_label: planLabel(o.plan, o.account_type), reviewing_now: reviewsInvoices(o),
    // The plan's own limit for THIS account (old accounts keep the old one).
    plan_cap: planInvoiceCap(o),
    // Which plan Paddle is charging for, so the screen can flag an account on
    // one plan and paying for the other (the plan was changed after the card).
    billing_plan: paddlePlanOf(c.env, o.billing_price_id),
  }))

  return c.json({
    data: rows,
    range: { from, to },
    plan_caps: PLAN_INVOICE_CAPS,
    billing_on: billingConfigured(c.env),
  })
})

// POST /api/admin/invoices/:id/reviewed   { checked: boolean }
//
// Marks that the operator has LOOKED at an invoice, so it drops off the admin
// queue. Not an approval and not a gate — the customer could have approved it
// a second later, and nothing downstream reads these columns.
//
// Super-admin only, and the actor is taken from the session, never the
// request body: the whole value of the column is that it says who actually
// looked. Deliberately not the generic PATCH /api/tables/invoices/:id, which
// records no actor and would let any signed-in user in the org set
// reviewed_by to anything.
app.post('/api/admin/invoices/:id/reviewed', async (c) => {
  const me = await requireSuperAdmin(c)
  if (!me) return c.json({ error: 'Not authorized.' }, 403)

  const id = c.req.param('id')
  const { checked } = await c.req.json() as { checked?: boolean }

  // A super-admin acts across organizations, so orgOf(c) is the wrong scope
  // here — read the row's own org first, then scope the UPDATE by it. An
  // unscoped UPDATE is exactly what tests/org-scoping.test.mjs exists to
  // catch, and opening its allowlist for this one route isn't worth it.
  const row = await c.env.DB.prepare(
    'SELECT id, org_id, status, voided_at FROM invoices WHERE id = ?',
  ).bind(id).first<{ id: string; org_id: string | null; status: string; voided_at: string | null }>()
  if (!row) return c.json({ error: 'Not found.' }, 404)

  // Once it's Closed (or voided) it's out of his hands — there is no
  // after-the-fact amendment in this design, so a check here could not lead
  // to any action.
  if (checked && (row.status === 'Closed' || row.voided_at)) {
    return c.json({ error: 'Already closed — nothing to check.' }, 409)
  }

  const reviewedBy = checked ? me.email : null
  const reviewedAt = checked ? new Date().toISOString().slice(0, 19).replace('T', ' ') : null

  await c.env.DB.prepare(
    `UPDATE invoices SET reviewed_by = ?, reviewed_at = ?
      WHERE id = ? AND org_id IS ?`,
  ).bind(reviewedBy, reviewedAt, id, row.org_id).run()

  return c.json({ id, checked: !!checked, reviewed_by: reviewedBy, reviewed_at: reviewedAt })
})

// ── Outbound email ────────────────────────────────────────────
// One HTTP call to Resend (Workers can't open SMTP sockets). Never throws: the
// callers have already written their rows, and a mail outage must not undo an
// account or hide it from the operator — they get {ok:false} and fall back to
// handing over the link.
async function sendEmail(
  env: Bindings,
  msg: { to: string; subject: string; html: string; text: string },
): Promise<{ ok: boolean; error?: string }> {
  if (!env.RESEND_API_KEY) return { ok: false, error: 'Email is not set up yet (no RESEND_API_KEY).' }
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${env.RESEND_API_KEY}` },
      body: JSON.stringify({
        from: env.MAIL_FROM || 'Foodnance <hello@foodnance.com>',
        to: [msg.to],
        subject: msg.subject,
        html: msg.html,
        text: msg.text,
        ...(env.MAIL_REPLY_TO ? { reply_to: env.MAIL_REPLY_TO } : {}),
      }),
      signal: AbortSignal.timeout(8000),
    })
    if (r.ok) return { ok: true }
    const detail = await r.json().catch(() => ({})) as { message?: string }
    console.error('sendEmail: provider refused', r.status, detail.message)
    return { ok: false, error: detail.message || `Email provider answered ${r.status}.` }
  } catch (e) {
    console.error('sendEmail: could not reach provider', e)
    return { ok: false, error: 'Could not reach the email provider.' }
  }
}

function escHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

const INVITE_DAYS = 7

function inviteUrl(c: any, token: string): string {
  const base = String(c.env.PUBLIC_URL || new URL(c.req.url).origin).replace(/\/+$/, '')
  return `${base}/accept-invite?token=${token}`
}

// The customer's first contact with the product, so it says plainly who it is
// from, what the link does, and that nobody else ever sees the password.
function sendOwnerInviteEmail(env: Bindings, to: string, ownerName: string, orgName: string, url: string) {
  const hello = ownerName ? `Hi ${ownerName},` : 'Hi,'
  const text =
`${hello}

Your Foodnance account for ${orgName} is ready.

Choose your password here:
${url}

The link works once and expires in ${INVITE_DAYS} days. You pick the password yourself, so nobody at Foodnance ever sees it.

If you weren't expecting this, you can ignore this email.

Foodnance`
  const html =
`<div style="font-family:system-ui,-apple-system,Segoe UI,sans-serif;max-width:480px;margin:0 auto;color:#1e293b;line-height:1.55">
  <p>${escHtml(hello)}</p>
  <p>Your Foodnance account for <strong>${escHtml(orgName)}</strong> is ready.</p>
  <p style="margin:1.6rem 0"><a href="${escHtml(url)}" style="background:#4f46e5;color:#fff;text-decoration:none;font-weight:600;padding:.8rem 1.4rem;border-radius:8px;display:inline-block">Choose your password</a></p>
  <p style="font-size:.9rem;color:#64748b">The link works once and expires in ${INVITE_DAYS} days. You pick the password yourself, so nobody at Foodnance ever sees it.</p>
  <p style="font-size:.9rem;color:#64748b">Button not working? Paste this into your browser:<br><span style="word-break:break-all">${escHtml(url)}</span></p>
  <p style="font-size:.9rem;color:#64748b">If you weren't expecting this, you can ignore this email.</p>
</div>`
  return sendEmail(env, { to, subject: `Set up your Foodnance account for ${orgName}`, html, text })
}

// A colleague's invitation from Settings → Team. The names in it are typed by
// customers, and the mail goes out from OUR domain — so the body is fixed text
// (no free-form message to smuggle a phishing pitch through), the typed names are
// cleaned and length-capped, and the inviter's *verified* email address is shown
// beside their typed name.
function cleanLabel(s: unknown, max: number): string {
  return String(s || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
}

function sendTeamInviteEmail(
  env: Bindings, to: string, inviteeName: string,
  inviter: { name: string; email: string }, orgName: string, url: string,
) {
  const hello = inviteeName ? `Hi ${cleanLabel(inviteeName, 60)},` : 'Hi,'
  const who = cleanLabel(inviter.name, 60) || 'A colleague'
  const org = cleanLabel(orgName, 80) || 'their business'
  const from = `${who} (${inviter.email})`
  const text =
`${hello}

${from} invited you to join ${org} on Foodnance, food cost software for restaurants and bakeries.

Choose your password here:
${url}

The link works once and expires in ${INVITE_DAYS} days. You pick the password yourself, so nobody at Foodnance ever sees it.

If you weren't expecting this, you can ignore this email.

Foodnance`
  const html =
`<div style="font-family:system-ui,-apple-system,Segoe UI,sans-serif;max-width:480px;margin:0 auto;color:#1e293b;line-height:1.55">
  <p>${escHtml(hello)}</p>
  <p><strong>${escHtml(who)}</strong> (${escHtml(inviter.email)}) invited you to join <strong>${escHtml(org)}</strong> on Foodnance, food cost software for restaurants and bakeries.</p>
  <p style="margin:1.6rem 0"><a href="${escHtml(url)}" style="background:#4f46e5;color:#fff;text-decoration:none;font-weight:600;padding:.8rem 1.4rem;border-radius:8px;display:inline-block">Choose your password</a></p>
  <p style="font-size:.9rem;color:#64748b">The link works once and expires in ${INVITE_DAYS} days. You pick the password yourself, so nobody at Foodnance ever sees it.</p>
  <p style="font-size:.9rem;color:#64748b">Button not working? Paste this into your browser:<br><span style="word-break:break-all">${escHtml(url)}</span></p>
  <p style="font-size:.9rem;color:#64748b">If you weren't expecting this, you can ignore this email.</p>
</div>`
  return sendEmail(env, { to, subject: `${who} invited you to ${org} on Foodnance`, html, text })
}

// Caps on invitation emails. Every refusal leaves the invite itself intact — the
// customer just falls back to copying the link — so a limit can slow a spammer
// but never blocks someone from onboarding a colleague.
const INVITE_EMAILS_PER_ORG_PER_HOUR = 10
const INVITE_EMAILS_PER_ADDRESS_PER_DAY = 3   // across ALL organizations: one stranger's inbox

// Reserves a slot in the ledger and sends. The reservation is ONE statement
// (INSERT ... SELECT ... WHERE both counts are under their limit), so two
// simultaneous requests cannot both squeeze under the cap. A failed send still
// uses its slot, which stops a broken address being retried in a loop. Fails
// CLOSED: if the ledger is unreadable (migration not applied) nothing is sent.
async function emailTeamInvite(
  c: any, orgId: string, token: string, inviteeName: string, to: string,
): Promise<{ ok: boolean; error?: string }> {
  const me = c.get('user') as SessionUser
  try {
    const slot = await c.env.DB.prepare(
      `INSERT INTO invite_emails (id, org_id, to_email)
       SELECT ?, ?, ?
        WHERE (SELECT COUNT(*) FROM invite_emails
                WHERE org_id = ? AND created_at > datetime('now', '-1 hour')) < ?
          AND (SELECT COUNT(*) FROM invite_emails
                WHERE to_email = ? AND created_at > datetime('now', '-1 day')) < ?`,
    ).bind(uid(), orgId, to, orgId, INVITE_EMAILS_PER_ORG_PER_HOUR, to, INVITE_EMAILS_PER_ADDRESS_PER_DAY).run()
    if (!slot.meta.changes) {
      return { ok: false, error: 'Too many invitation emails have been sent recently. Copy the link and send it yourself.' }
    }
  } catch (e) {
    console.error('emailTeamInvite: ledger unavailable, not sending', e)
    return { ok: false, error: 'Email invitations are not available right now. Copy the link and send it yourself.' }
  }
  const org = await c.env.DB.prepare('SELECT name FROM organizations WHERE id = ?')
    .bind(orgId).first() as { name: string } | null
  return sendTeamInviteEmail(c.env, to, inviteeName, { name: me.name, email: me.email },
    org?.name || me.org_name || '', inviteUrl(c, token))
}

// Sent to a person who may be locked out, so it stays short and says what
// triggered it. The lockout variant explains itself: an unexpected reset mail
// is alarming unless it says why it arrived.
function sendPasswordResetEmail(env: Bindings, to: string, name: string, url: string, reason: 'requested' | 'lockout') {
  const hello = name ? `Hi ${name},` : 'Hi,'
  const why = reason === 'lockout'
    ? 'The wrong password was entered several times in a row on your account, so we are sending this in case you have forgotten it.'
    : 'We received a request to reset your password.'
  const text =
`${hello}

${why}

Choose a new password here:
${url}

The link works once and expires in ${RESET_MINUTES} minutes. Your current password keeps working until you use it.

If this wasn't you, you can ignore this email — nobody can get in without your password.

Foodnance`
  const html =
`<div style="font-family:system-ui,-apple-system,Segoe UI,sans-serif;max-width:480px;margin:0 auto;color:#1e293b;line-height:1.55">
  <p>${escHtml(hello)}</p>
  <p>${escHtml(why)}</p>
  <p style="margin:1.6rem 0"><a href="${escHtml(url)}" style="background:#4f46e5;color:#fff;text-decoration:none;font-weight:600;padding:.8rem 1.4rem;border-radius:8px;display:inline-block">Choose a new password</a></p>
  <p style="font-size:.9rem;color:#64748b">The link works once and expires in ${RESET_MINUTES} minutes. Your current password keeps working until you use it.</p>
  <p style="font-size:.9rem;color:#64748b">Button not working? Paste this into your browser:<br><span style="word-break:break-all">${escHtml(url)}</span></p>
  <p style="font-size:.9rem;color:#64748b">If this wasn't you, you can ignore this email — nobody can get in without your password.</p>
  <p style="font-size:.9rem;color:#64748b">Foodnance</p>
</div>`
  return sendEmail(env, { to, subject: 'Reset your Foodnance password', html, text })
}

// ── Marketing "Request access" leads ────────────────────────────
// The landing/pricing/calculator pages' CTA opens a small form (see
// public/static/request-access.js) that posts here instead of relying only on
// a mailto: link — a mailto silently does nothing on a device with no mail
// client configured. See migrations/0053_access_requests.sql. Public: there is
// no session yet, by definition. Guarded by a honeypot field plus a dual rate
// limit shaped like INVITE_EMAILS_* above — a global per-hour cap (this is a
// low-traffic pre-launch site) and a per-email per-day cap — reserved in one
// INSERT ... SELECT ... WHERE so two simultaneous submissions can't both slip
// under either limit. A refusal here still leaves the page's own mailto
// fallback text working.
const ACCESS_REQUESTS_PER_HOUR = 20
const ACCESS_REQUESTS_PER_EMAIL_PER_DAY = 3
const ACCESS_REQUEST_PLAN_LABELS: Record<string, string> = { essential: 'Essentials', pro: 'Pro', unsure: 'Not sure yet' }

function sendAccessRequestNotification(env: Bindings, r: {
  name: string; email: string; businessName: string; businessType: string; invoicesPerWeek: string; sourcePage: string; message: string; plan: string
}) {
  const planLabel = ACCESS_REQUEST_PLAN_LABELS[r.plan] || 'Not given'
  const lines = [
    `Plan: ${planLabel}`,
    `Name: ${r.name}`,
    `Email: ${r.email}`,
    `Business: ${r.businessName}`,
    r.businessType ? `Type: ${r.businessType}` : '',
    r.invoicesPerWeek ? `Invoices/week: ${r.invoicesPerWeek}` : '',
    `From: ${r.sourcePage || '(unknown page)'}`,
  ].filter(Boolean)
  const note = r.message ? `\n\nMessage:\n${r.message}` : ''
  const text = `New access request from the website.\n\n${lines.join('\n')}${note}`
  const html =
`<div style="font-family:system-ui,-apple-system,Segoe UI,sans-serif;max-width:480px;margin:0 auto;color:#1e293b;line-height:1.55">
  <p>New access request from the website.</p>
  <ul>${lines.map(l => `<li>${escHtml(l)}</li>`).join('')}</ul>${r.message ? `
  <p><strong>Message:</strong></p>
  <p style="white-space:pre-wrap">${escHtml(r.message)}</p>` : ''}
</div>`
  return sendEmail(env, { to: 'hello@foodnance.com', subject: `Access request (${planLabel}) — ${r.businessName}`, html, text })
}

// POST /api/interest
//   { name, email, business_name, business_type?, invoices_per_week?, message?, plan?, source_page?, website? } — PUBLIC.
// `plan` is 'essential' | 'pro' | 'unsure'. The form requires one, but the route
// doesn't: a missing or unknown value is stored as '' ("Not given") rather than
// refused, so a visitor on a cached older form still gets through.
// `website` is a honeypot: real visitors never see that field (it's visually
// hidden in the form), so a filled one gets the same {ok:true} a real
// submission gets — never saved, never emailed, never tipped off.
app.post('/api/interest', async (c) => {
  const body = await c.req.json().catch(() => ({})) as Record<string, unknown>
  if (String(body.website || '').trim()) return c.json({ ok: true })

  const name = String(body.name || '').trim().slice(0, 200)
  const email = normalizeEmail(body.email)
  const businessName = String(body.business_name || '').trim().slice(0, 200)
  const businessType = String(body.business_type || '').trim().slice(0, 60)
  const invoicesPerWeek = String(body.invoices_per_week || '').trim().slice(0, 60)
  const sourcePage = String(body.source_page || '').trim().slice(0, 120)
  const message = String(body.message || '').trim().slice(0, 2000)
  const planRaw = String(body.plan || '').trim().toLowerCase()
  const plan = planRaw in ACCESS_REQUEST_PLAN_LABELS ? planRaw : ''

  if (!name) return c.json({ error: 'Your name is required.' }, 400)
  if (!email.includes('@')) return c.json({ error: 'A valid email is required.' }, 400)
  if (!businessName) return c.json({ error: 'Business name is required.' }, 400)

  const id = uid()
  // Both limits are checked inside the INSERT itself. `message` needs 0056 and
  // `plan` needs 0057; if either column is missing the lead is saved without it
  // rather than lost (it still reaches us in the notification email).
  const optional: Record<string, string> = { message, plan }
  const reserve = (cols: string[]) => c.env.DB.prepare(
    `INSERT INTO access_requests (id, name, email, business_name, business_type, invoices_per_week, source_page${cols.map(k => ', ' + k).join('')})
     SELECT ?, ?, ?, ?, ?, ?, ?${cols.map(() => ', ?').join('')}
      WHERE (SELECT COUNT(*) FROM access_requests
              WHERE created_at > datetime('now', '-1 hour')) < ?
        AND (SELECT COUNT(*) FROM access_requests
              WHERE email = ? AND created_at > datetime('now', '-1 day')) < ?`,
  ).bind(id, name, email, businessName, businessType, invoicesPerWeek, sourcePage,
    ...cols.map(k => optional[k]),
    ACCESS_REQUESTS_PER_HOUR, email, ACCESS_REQUESTS_PER_EMAIL_PER_DAY).run()
  let slot
  let cols = Object.keys(optional)
  try {
    for (;;) {
      try {
        slot = await reserve(cols)
        break
      } catch (e) {
        const missing = cols.find(k => new RegExp(`no column named ${k}\\b`, 'i').test(String(e)))
        if (!missing) throw e
        console.error(`POST /api/interest: access_requests.${missing} missing — apply ${missing === 'plan' ? '0057' : '0056'}`, e)
        cols = cols.filter(k => k !== missing)
      }
    }
  } catch (e) {
    console.error('POST /api/interest: insert failed', e)
    return c.json({ error: 'Could not save your request right now. Email hello@foodnance.com directly.' }, 500)
  }
  if (!slot.meta.changes) {
    return c.json({ error: 'Too many requests right now. Email hello@foodnance.com directly.' }, 429)
  }

  const delivery = sendAccessRequestNotification(c.env, { name, email, businessName, businessType, invoicesPerWeek, sourcePage, message, plan })
    .then(res => {
      if (!res.ok) {
        return c.env.DB.prepare('UPDATE access_requests SET notify_error = ? WHERE id = ?').bind(res.error || 'unknown', id).run()
      }
    })
    .catch(e => console.error('POST /api/interest: notification failed', e))
  try { c.executionCtx.waitUntil(delivery) } catch (_) { await delivery }

  return c.json({ ok: true })
})

// ══════════════════════════════════════════════════════════════
// BILLING — Paddle webhooks (migration 0064)
// ══════════════════════════════════════════════════════════════
// Paddle is the Merchant of Record: it takes the card, charges it, retries it
// and sends the receipts. We only keep a copy of what it tells us, in the
// organizations.billing_* columns, so the app can decide who gets in.
//
// POST /api/paddle/webhook is PUBLIC (Paddle has no session) and trusts nothing
// until the Paddle-Signature header checks out against PADDLE_WEBHOOK_SECRET —
// the secret of THIS environment's notification destination (sandbox on
// staging, live on production; never shared). Unsigned, badly signed, stale or
// secret-less → 401/500 and nothing is written. Paddle retries any non-2xx
// (sandbox 3 times, live for 3 days), so a secret set late or a deploy missed
// recovers on its own once fixed.
//
// Paddle delivers at least once and not in order. So: every event is logged
// once in billing_events (INSERT OR IGNORE on event_id), and the account's
// columns are written only from an event at least as new as the one they came
// from (billing_event_at) — a late subscription.created can't undo a later
// cancellation.

// Paddle signs `${ts}:${rawBody}` with HMAC-SHA256. The header is
// "ts=1671552777;h1=<hex>", with several h1 while a secret is being rotated.
// Five minutes either way is enough for a clock skew and short enough that an
// old captured request can't be replayed later (a replay would be harmless
// anyway: same event_id, same or older state).
const PADDLE_SIGNATURE_TOLERANCE_S = 300

async function paddleSignatureValid(secret: string, header: string, rawBody: string, nowS = Math.floor(Date.now() / 1000)): Promise<boolean> {
  let ts = ''
  const sigs: string[] = []
  for (const part of header.split(';')) {
    const [k, v] = part.split('=', 2).map(s => (s || '').trim())
    if (k === 'ts') ts = v
    else if (k === 'h1' && v) sigs.push(v.toLowerCase())
  }
  if (!/^\d+$/.test(ts) || !sigs.length) return false
  if (Math.abs(nowS - Number(ts)) > PADDLE_SIGNATURE_TOLERANCE_S) return false
  const expected = await hmac(secret, `${ts}:${rawBody}`)
  return sigs.some(s => timingSafeEqual(s, expected))
}

// The checkout carries custom_data { org_id, org_sig }. Paddle.js runs in the
// browser, so the browser could put any org_id there — paying for someone
// else's account would be harmless, but then cancelling would pause THEM. So the
// id is only believed with the signature GET /api/billing/checkout handed out
// for it (keyed on SESSION_SECRET, which differs per environment).
async function paddleOrgSig(env: Bindings, orgId: string): Promise<string> {
  return (await hmac(env.SESSION_SECRET || '', `paddle-checkout:${orgId}`)).slice(0, 32)
}

// Which account an event is about. custom_data.org_id is put on the checkout by
// us and Paddle copies it onto the subscription; the ids we already stored are
// the fallback for anything that arrives without it (or with a bad signature).
async function paddleEventOrg(env: Bindings, data: Record<string, any>, kind: string): Promise<string | null> {
  const db = env.DB
  const fromCustom = typeof data?.custom_data?.org_id === 'string' ? data.custom_data.org_id : ''
  const sig = typeof data?.custom_data?.org_sig === 'string' ? data.custom_data.org_sig : ''
  if (fromCustom && sig && env.SESSION_SECRET && timingSafeEqual(sig, await paddleOrgSig(env, fromCustom))) {
    const row = await db.prepare('SELECT id FROM organizations WHERE id = ?').bind(fromCustom).first<{ id: string }>()
    if (row) return row.id
  }
  const subId = kind === 'subscription' ? data?.id : data?.subscription_id
  if (typeof subId === 'string' && subId) {
    const row = await db.prepare('SELECT id FROM organizations WHERE paddle_subscription_id = ?').bind(subId).first<{ id: string }>()
    if (row) return row.id
  }
  if (typeof data?.customer_id === 'string' && data.customer_id) {
    const row = await db.prepare('SELECT id FROM organizations WHERE paddle_customer_id = ?').bind(data.customer_id).first<{ id: string }>()
    if (row) return row.id
  }
  return null
}

const paddleText = (v: unknown): string | null => (typeof v === 'string' && v ? v : null)

// Tells the operator a business has added its card (subscription.created), so a
// new customer is never noticed only by chance on the admin screen. Sign-ups
// only, by decision: renewals, failed cards and cancellations send nothing.
// Never throws, and runs after the webhook has answered: a mail outage must not
// make Paddle retry an event that was recorded.
const SIGNUP_NOTICE_TO = 'billing@foodnance.com'

async function sendSignupNotice(env: Bindings, orgId: string, data: Record<string, any>): Promise<void> {
  try {
    const org = await env.DB.prepare(
      `SELECT o.name, o.plan, o.account_type,
              (SELECT u.name FROM users u WHERE u.org_id = o.id AND u.role = 'owner' ORDER BY u.created_at LIMIT 1) AS owner_name,
              (SELECT u.email FROM users u WHERE u.org_id = o.id AND u.role = 'owner' ORDER BY u.created_at LIMIT 1) AS owner_email
         FROM organizations o WHERE o.id = ?`,
    ).bind(orgId).first<{ name: string; plan: string | null; account_type: string | null; owner_name: string | null; owner_email: string | null }>()
    if (!org) return
    const priceId = Array.isArray(data.items) ? paddleText(data.items[0]?.price?.id) : null
    const paying = paddlePlanOf(env, priceId)
    const plan = paying ? planLabel(paying, org.account_type) : planLabel(org.plan, org.account_type)
    const firstCharge = paddleText(data.next_billed_at)
    const firstChargeText = firstCharge
      ? new Date(firstCharge).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })
      : 'not given by Paddle'
    const stage = env.APP_ENV === 'staging' ? '[STAGING] ' : ''
    const owner = [org.owner_name, org.owner_email].filter(Boolean).join(', ') || 'unknown'
    const lines = [
      `${org.name} has added a card and started a ${data.status === 'trialing' ? 'free trial' : 'subscription'}.`,
      '',
      `Plan: ${plan}`,
      `First charge: ${firstChargeText}`,
      `Owner: ${owner}`,
      '',
      'Details are on the admin screen, in the Payment column.',
    ]
    const text = lines.join('\n')
    const html = lines.map(l => (l ? `<p style="margin:0 0 4px">${escHtml(l)}</p>` : '<br>')).join('')
    const sent = await sendEmail(env, { to: SIGNUP_NOTICE_TO, subject: `${stage}New customer: ${org.name} (${plan})`, html, text })
    if (!sent.ok) console.error('sendSignupNotice: not sent', orgId, sent.error)
  } catch (e) {
    console.error('sendSignupNotice: failed', orgId, e)
  }
}

app.post('/api/paddle/webhook', async (c) => {
  const secret = c.env.PADDLE_WEBHOOK_SECRET
  if (!secret) {
    // Not "bad request": Paddle must keep retrying until the secret is set and
    // a new deployment picks it up (secrets bind at deploy time).
    console.error('POST /api/paddle/webhook: PADDLE_WEBHOOK_SECRET is not set on this deployment')
    return c.json({ error: 'Not configured.' }, 500)
  }
  // The raw text, never c.req.json(): the signature is over the exact bytes.
  const rawBody = await c.req.text()
  const header = c.req.header('paddle-signature') || ''
  if (!header || !rawBody || !await paddleSignatureValid(secret, header, rawBody)) {
    return c.json({ error: 'Invalid signature.' }, 401)
  }

  let event: Record<string, any>
  try { event = JSON.parse(rawBody) } catch (_) { return c.json({ error: 'Bad JSON.' }, 400) }
  const eventId = paddleText(event?.event_id)
  const eventType = paddleText(event?.event_type)
  const occurredAt = paddleText(event?.occurred_at)
  const data = (event?.data && typeof event.data === 'object') ? event.data as Record<string, any> : {}
  if (!eventId || !eventType) return c.json({ error: 'Not a Paddle event.' }, 400)

  const kind = eventType.split('.')[0]
  try {
    const orgId = await paddleEventOrg(c.env, data, kind)
    const stmts: D1PreparedStatement[] = [
      c.env.DB.prepare(
        `INSERT OR IGNORE INTO billing_events (event_id, event_type, occurred_at, org_id, entity_id, status)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).bind(eventId, eventType, occurredAt, orgId, paddleText(data.id), paddleText(data.status)),
    ]

    // Every subscription.* event carries the whole subscription, so they are
    // all handled the same way: copy its current state.
    if (orgId && kind === 'subscription' && paddleText(data.id)) {
      const change = data.scheduled_change && typeof data.scheduled_change === 'object' ? data.scheduled_change : null
      const priceId = Array.isArray(data.items) ? paddleText(data.items[0]?.price?.id) : null
      stmts.push(c.env.DB.prepare(
        `UPDATE organizations SET
           paddle_subscription_id = ?, paddle_customer_id = COALESCE(?, paddle_customer_id),
           billing_status = ?, billing_price_id = COALESCE(?, billing_price_id),
           billing_next_at = ?, billing_change = ?, billing_change_at = ?,
           billing_event_at = ?, billing_updated_at = datetime('now')
         WHERE id = ? AND (billing_event_at IS NULL OR ? IS NULL OR billing_event_at <= ?)`,
      ).bind(
        data.id, paddleText(data.customer_id),
        paddleText(data.status), priceId,
        paddleText(data.next_billed_at), paddleText(change?.action), paddleText(change?.effective_at),
        occurredAt, orgId, occurredAt, occurredAt,
      ))
    } else if (orgId && paddleText(data.customer_id)) {
      // A transaction (the checkout itself, a renewal, a failed charge) only
      // teaches us the customer id; the subscription events carry the state.
      stmts.push(c.env.DB.prepare(
        `UPDATE organizations SET paddle_customer_id = ? WHERE id = ? AND paddle_customer_id IS NULL`,
      ).bind(data.customer_id, orgId))
    }
    const results = await c.env.DB.batch(stmts)
    // First delivery of this event only (a retry inserts no log row).
    if (orgId && eventType === 'subscription.created' && results[0]?.meta?.changes === 1) {
      const notice = sendSignupNotice(c.env, orgId, data)
      try { c.executionCtx.waitUntil(notice) } catch (_) { await notice }
    }
    if (!orgId) console.warn(`POST /api/paddle/webhook: ${eventType} ${eventId} matches no account (logged in billing_events)`)
  } catch (e) {
    // 500, so Paddle tries again; nothing half-written (one batch).
    console.error('POST /api/paddle/webhook: failed', eventType, eventId, e)
    return c.json({ error: 'Could not record the event.' }, 500)
  }
  return c.json({ received: true })
})

// ── The card step (billing plan step 2) ───────────────────────
// After an owner sets their password, /start-trial.html opens Paddle's checkout
// (14-day trial, card required). These two routes feed it. Nothing here grants
// access: the account counts as having a card only once Paddle's signed webhook
// says so (billing_status), never because the browser reported a checkout.
//
// A card is on file while Paddle says trialing / active / past_due — past_due
// still has a card, Paddle is retrying it, and pausing on day 14 is the
// operator's call (admin screen).
const BILLING_HAS_CARD = new Set(['trialing', 'active', 'past_due'])

// The plan a Paddle price id is for, in this environment. NULL = no price, or
// one this deployment doesn't know (an old or hand-made price in Paddle).
function paddlePlanOf(env: Bindings, priceId: string | null | undefined): 'essential' | 'pro' | null {
  if (!priceId) return null
  if (priceId === env.PADDLE_PRICE_PRO) return 'pro'
  if (priceId === env.PADDLE_PRICE_ESSENTIAL) return 'essential'
  return null
}

function billingConfigured(env: Bindings): boolean {
  return !!(env.PADDLE_CLIENT_TOKEN && env.PADDLE_PRICE_ESSENTIAL && env.PADDLE_PRICE_PRO)
}

// Does this account still have to add a card before using the app? Never where
// payments are off (production until go-live), never for a super-admin (who
// has no account, and "viewing as" is staff looking in), never for an account
// marked "No payment needed" (billing_exempt, migration 0065 — every account
// that existed before cards were asked for). Fail-open: a database without
// 0064/0065 answers false, so a missed migration can't lock anyone out.
async function cardNeeded(env: Bindings, me: SessionUser): Promise<boolean> {
  if (!billingConfigured(env) || me.role === 'super_admin' || !me.org_id) return false
  try {
    const org = await env.DB.prepare('SELECT billing_status, billing_exempt FROM organizations WHERE id = ?')
      .bind(me.org_id).first<{ billing_status: string | null; billing_exempt: number | null }>()
    if (!org || org.billing_exempt) return false
    return !BILLING_HAS_CARD.has(org.billing_status || '')
  } catch (e) {
    console.error('cardNeeded: could not read billing state, letting the request through', e)
    return false
  }
}

// GET /api/billing/status → { configured, card_needed, status, is_owner }
// Polled by /start-trial.html while it waits for Paddle's webhook.
app.get('/api/billing/status', async (c) => {
  const me = c.get('user') as SessionUser
  const configured = billingConfigured(c.env)
  if (me.role === 'super_admin' || !me.org_id) {
    return c.json({ configured, card_needed: false, status: null, is_owner: false })
  }
  const org = await c.env.DB.prepare('SELECT billing_status FROM organizations WHERE id = ?')
    .bind(me.org_id).first<{ billing_status: string | null }>()
  return c.json({
    configured,
    card_needed: await cardNeeded(c.env, me),
    status: org?.billing_status || null,
    is_owner: me.role === 'owner',
  })
})

// GET /api/billing/checkout → what Paddle.js needs to open the checkout.
// Owner only: the owner is the one agreeing to pay.
app.get('/api/billing/checkout', async (c) => {
  const me = c.get('user') as SessionUser
  if (me.role !== 'owner' || !me.org_id) {
    return c.json({ error: 'Only the account owner can start the trial.' }, 403)
  }
  if (!billingConfigured(c.env)) return c.json({ error: 'Payments are not set up here.' }, 404)
  const pro = (me.org_plan || 'essential').toLowerCase() === 'pro'
  return c.json({
    environment: c.env.PADDLE_ENV === 'production' ? 'production' : 'sandbox',
    client_token: c.env.PADDLE_CLIENT_TOKEN,
    price_id: pro ? c.env.PADDLE_PRICE_PRO : c.env.PADDLE_PRICE_ESSENTIAL,
    plan_label: planLabel(me.org_plan, me.account_type),
    email: me.email,
    org_name: me.org_name,
    custom_data: { org_id: me.org_id, org_sig: await paddleOrgSig(c.env, me.org_id) },
  })
})

// ── Settings → Billing (owner only) ───────────────────────────
// What the owner sees about their subscription, the card it is charged to, and
// two ways to change things: Paddle's "update card" window, and Paddle's own
// customer page (receipts, invoices, cancelling). These are the only routes that
// call Paddle's API, with PADDLE_API_KEY (Subscriptions, Customers, Payment
// methods read; Transactions read + write; Customer portal sessions write).
// The subscription itself is still only ever written by the signed webhook.
//
// A Paddle failure answers 503 with plain words, never 502 (on foodnance.com
// Cloudflare would swap a 502 for its own error page).
function paddleApiBase(env: Bindings): string {
  return env.PADDLE_ENV === 'production' ? 'https://api.paddle.com' : 'https://sandbox-api.paddle.com'
}

async function paddleApi(env: Bindings, path: string, init: { method?: string; body?: unknown } = {}): Promise<any> {
  const r = await fetch(paddleApiBase(env) + path, {
    method: init.method || 'GET',
    headers: {
      authorization: `Bearer ${env.PADDLE_API_KEY}`,
      'content-type': 'application/json',
      'paddle-version': '1',
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    signal: AbortSignal.timeout(10000),
  })
  const data = await r.json().catch(() => null) as any
  if (!r.ok) {
    console.error('paddleApi:', init.method || 'GET', path, r.status, data?.error?.code, data?.error?.detail)
    throw new Error(`Paddle answered ${r.status}`)
  }
  return data?.data
}

const BILLING_UNAVAILABLE = "We couldn't reach our payment provider just now. Please try again in a few minutes."

type BillingOrg = {
  name: string; plan: string | null; account_type: string | null; billing_exempt: number | null
  billing_status: string | null; billing_next_at: string | null; billing_change: string | null
  billing_change_at: string | null; billing_price_id: string | null
  paddle_customer_id: string | null; paddle_subscription_id: string | null
}

// The owner of the signed-in person's business, or a refusal.
async function billingOwnerOrg(c: any): Promise<{ account: BillingOrg; orgId: string } | Response> {
  const me = c.get('user') as SessionUser
  if (me.role !== 'owner' || !me.org_id) {
    return c.json({ error: 'Only the owner of the account can see or change billing.' }, 403)
  }
  const account = await c.env.DB.prepare(
    `SELECT name, plan, account_type, billing_exempt, billing_status, billing_next_at, billing_change,
            billing_change_at, billing_price_id, paddle_customer_id, paddle_subscription_id
       FROM organizations WHERE id = ?`,
  ).bind(me.org_id).first<BillingOrg>()
  if (!account) return c.json({ error: 'Account not found.' }, 404)
  return { account, orgId: me.org_id }
}

// The card the subscription is charged to: read from its latest transaction that
// was paid by a method, because Paddle's "saved payment methods" list leaves out
// cards given at checkout (checked on the sandbox 2026-10-21). After an update,
// the update's own transaction is the latest, so the new card shows.
async function billingCard(env: Bindings, subscriptionId: string): Promise<Record<string, unknown> | null> {
  const txns = await paddleApi(env, `/transactions?subscription_id=${encodeURIComponent(subscriptionId)}&order_by=id[DESC]&per_page=10`)
  for (const t of Array.isArray(txns) ? txns : []) {
    for (const p of Array.isArray(t?.payments) ? t.payments : []) {
      const m = p?.method_details
      if (!m || !['captured', 'authorized'].includes(p?.status)) continue
      if (m.type === 'card' && m.card) {
        return { type: 'card', brand: String(m.card.type || ''), last4: String(m.card.last4 || ''),
                 expiry_month: m.card.expiry_month ?? null, expiry_year: m.card.expiry_year ?? null }
      }
      if (m.type) return { type: String(m.type) }
    }
  }
  return null
}

// GET /api/billing/summary → the Settings Billing box.
app.get('/api/billing/summary', async (c) => {
  const got = await billingOwnerOrg(c)
  if (got instanceof Response) return got
  const { account } = got
  const paying = paddlePlanOf(c.env, account.billing_price_id)
  const out: Record<string, unknown> = {
    configured: billingConfigured(c.env),
    exempt: !!account.billing_exempt,
    plan_label: planLabel(paying || account.plan, account.account_type),
    status: account.billing_status,
    next_at: account.billing_next_at,
    change: account.billing_change,
    change_at: account.billing_change_at,
    has_subscription: !!account.paddle_subscription_id,
    can_update_card: !!(c.env.PADDLE_API_KEY && account.paddle_subscription_id && BILLING_HAS_CARD.has(account.billing_status || '')),
    can_open_portal: !!(c.env.PADDLE_API_KEY && account.paddle_customer_id),
    card: null,
  }
  if (c.env.PADDLE_API_KEY && account.paddle_subscription_id) {
    // The box still shows everything else if Paddle can't be reached.
    try { out.card = await billingCard(c.env, account.paddle_subscription_id) } catch (_) { out.card_unavailable = true }
  }
  return c.json(out)
})

// POST /api/billing/update-card → a Paddle transaction id for Paddle.js to open.
// Paddle makes it: a CA$0 one while trialing or paid up, or the failed charge
// itself while past due, so a new card also settles what is owed.
app.post('/api/billing/update-card', async (c) => {
  const got = await billingOwnerOrg(c)
  if (got instanceof Response) return got
  const { account } = got
  if (!c.env.PADDLE_API_KEY || !account.paddle_subscription_id || !BILLING_HAS_CARD.has(account.billing_status || '')) {
    return c.json({ error: 'There is no subscription to update the card on.' }, 409)
  }
  try {
    const txn = await paddleApi(c.env, `/subscriptions/${encodeURIComponent(account.paddle_subscription_id)}/update-payment-method-transaction`)
    if (!txn?.id) throw new Error('no transaction id')
    return c.json({
      transaction_id: txn.id,
      environment: c.env.PADDLE_ENV === 'production' ? 'production' : 'sandbox',
      client_token: c.env.PADDLE_CLIENT_TOKEN,
    })
  } catch (_) {
    return c.json({ error: BILLING_UNAVAILABLE }, 503)
  }
})

// POST /api/billing/portal → a signed-in link to Paddle's customer page
// (receipts, invoices, cancelling). Temporary, so it is made on each click.
app.post('/api/billing/portal', async (c) => {
  const got = await billingOwnerOrg(c)
  if (got instanceof Response) return got
  const { account } = got
  if (!c.env.PADDLE_API_KEY || !account.paddle_customer_id) {
    return c.json({ error: 'There is no billing record for this account yet.' }, 409)
  }
  try {
    const session = await paddleApi(c.env, `/customers/${encodeURIComponent(account.paddle_customer_id)}/portal-sessions`, {
      method: 'POST',
      body: account.paddle_subscription_id ? { subscription_ids: [account.paddle_subscription_id] } : {},
    })
    const url = session?.urls?.general?.overview
    if (typeof url !== 'string' || !/^https:\/\//.test(url)) throw new Error('no portal url')
    return c.json({ url })
  } catch (_) {
    return c.json({ error: BILLING_UNAVAILABLE }, 503)
  }
})

// POST /api/admin/organizations
//   { name, owner_email, owner_name?, account_type? }        → emails the owner an invite
//   { ..., owner_password }                                  → legacy: sets the password for them
//
// Without a password the owner is EMAILED a single-use link and chooses their
// own, so the operator never knows or transmits it. The organization row exists
// immediately — it shows in the admin list and can be opened with View at once —
// but the owner's `users` row is created only when they accept, so an unopened
// invite leaves no half-usable login behind (users.password_hash is NOT NULL).
app.post('/api/admin/organizations', async (c) => {
  const me = await requireSuperAdmin(c)
  if (!me) return c.json({ error: 'Not authorized.' }, 403)

  const body = await c.req.json().catch(() => ({})) as Record<string, unknown>
  const name = String(body.name || '').trim()
  const ownerName = String(body.owner_name || '').trim()
  const email = normalizeEmail(body.owner_email)
  const password = String(body.owner_password || '')
  const inviting = password === ''
  const accountType = String(body.account_type || 'restaurant')
  const askedPlan = String(body.plan || 'essential').toLowerCase()
  const province = String(body.province || 'BC').trim().toUpperCase()

  if (!name) return c.json({ error: 'Restaurant name is required.' }, 400)
  if (!email.includes('@')) return c.json({ error: 'A valid owner email is required.' }, 400)
  if (!inviting && password.length < MIN_PASSWORD_LEN) {
    return c.json({ error: `Password must be at least ${MIN_PASSWORD_LEN} characters.` }, 400)
  }
  if (!['restaurant', 'commissary'].includes(accountType)) {
    return c.json({ error: 'Account type must be restaurant or commissary.' }, 400)
  }
  if (!['essential', 'pro'].includes(askedPlan)) {
    return c.json({ error: 'Plan must be essential or pro.' }, 400)
  }
  if (!PROVINCES.includes(province)) {
    return c.json({ error: `Province must be one of: ${PROVINCES.join(', ')}.` }, 400)
  }

  const clash = await c.env.DB.prepare(`SELECT id FROM users WHERE email = ?`).bind(email).first()
  if (clash) return c.json({ error: 'That email already has an account.' }, 409)

  const orgId = uid()
  const userId = uid()
  const inviteId = uid()
  const token = randomHex(32)

  // A commissary is sold one tier — Production — which is the Pro feature set.
  // Set it here rather than leaving the column default: an Essential commissary
  // is a broken account, not a cheaper one. Its whole workflow is Produce Batch
  // and Pack Run drawing bins down, and those write inventory that only Pro can
  // then count, adjust or reconcile. See planLabel().
  // A restaurant gets the plan picked on the form (the one they asked for), set
  // before the invite goes out, because the card step charges for whatever plan
  // the account is on when the owner gets there.
  const plan = accountType === 'commissary' ? 'pro' : askedPlan

  // The owner's way in: either a ready-made login (legacy) or an invite.
  let ownerStatement: D1PreparedStatement
  if (inviting) {
    ownerStatement = c.env.DB.prepare(
      `INSERT INTO invites (id, org_id, email, name, role, token, created_by, expires_at)
       VALUES (?, ?, ?, ?, 'owner', ?, ?, datetime('now', '+${INVITE_DAYS} days'))`,
    ).bind(inviteId, orgId, email, ownerName, token, me.id)
  } else {
    const salt = randomHex(16)
    const hash = await hashPassword(password, salt)
    ownerStatement = c.env.DB.prepare(
      `INSERT INTO users (id, org_id, email, password_hash, password_salt, password_iter, role, name)
       VALUES (?, ?, ?, ?, ?, ?, 'owner', ?)`,
    ).bind(userId, orgId, email, hash, salt, PBKDF2_ITERATIONS, ownerName)
  }

  // All inserts in one batch so a failure can't leave an organization with
  // no owner or invite (D1 runs a batch as a transaction).
  await c.env.DB.batch([
    c.env.DB.prepare(`INSERT INTO organizations (id, name, account_type, plan) VALUES (?, ?, ?, ?)`)
      .bind(orgId, name, accountType, plan),
    ownerStatement,
    // Seed the unit master list. /api/tables/units is strictly org-scoped with
    // no fallback to the NULL-org rows, so without this a brand-new account has
    // an empty unit picker — which first bites during invoice import, exactly
    // when the customer least wants to stop and define "kg".
    ...DEFAULT_UNITS.map((u, i) =>
      c.env.DB.prepare(`INSERT INTO units (name, sort_order, org_id) VALUES (?, ?, ?)`)
        .bind(u, i + 1, orgId)),
    // Same reasoning for categories. Requires migration 0038 — before it,
    // categories.name carried a GLOBAL unique constraint and these inserts
    // would collide with the first organization's copy of the taxonomy.
    ...DEFAULT_CATEGORIES.map((cat, i) =>
      c.env.DB.prepare(`INSERT INTO categories (name, sort_order, type, org_id) VALUES (?, ?, ?, ?)`)
        .bind(cat.name, i + 1, cat.type, orgId)),
  ])
  // The province (0068) on its own, after the batch: a database without the
  // column still creates the account (its screens then read BC).
  try {
    await c.env.DB.prepare('UPDATE organizations SET province = ? WHERE id = ?').bind(province, orgId).run()
  } catch (e) { console.error('province not saved (apply 0068):', e) }

  const organization = { id: orgId, name, account_type: accountType, plan, province,
                         plan_label: planLabel(plan, accountType) }

  if (!inviting) return c.json({ ok: true, organization, owner: { id: userId, email } })

  // The account exists whatever happens next. Only when the email did NOT go
  // out is the link returned, so the operator can send it by hand; when it did,
  // the link stays in the customer's inbox and nowhere else.
  const url = inviteUrl(c, token)
  const sent = await sendOwnerInviteEmail(c.env, email, ownerName, name, url)
  return c.json({
    ok: true, organization, invited: { email },
    email_sent: sent.ok,
    ...(sent.ok ? {} : { email_error: sent.error, invite_url: url }),
  }, 201)
})

// POST /api/admin/organizations/:id/resend-invite   { email? }
//
// For an account whose owner hasn't accepted yet: the link expired, the mail
// landed in spam, or the address had a typo (pass a corrected `email`). Any
// older link is revoked first so only the newest one works. Refused once
// somebody has signed up — from then on the recovery path is Reset.
app.post('/api/admin/organizations/:id/resend-invite', async (c) => {
  const me = await requireSuperAdmin(c)
  if (!me) return c.json({ error: 'Not authorized.' }, 403)
  const id = c.req.param('id')

  const org = await c.env.DB.prepare(`SELECT id, name, archived_at FROM organizations WHERE id = ?`)
    .bind(id).first<{ id: string; name: string; archived_at: string | null }>()
  if (!org) return c.json({ error: 'Restaurant not found.' }, 404)
  if (org.archived_at) return c.json({ error: 'This account is closed.' }, 409)

  const active = await c.env.DB.prepare(
    `SELECT COUNT(*) AS n FROM users WHERE org_id = ? AND archived_at IS NULL`,
  ).bind(id).first<{ n: number }>()
  if (active && active.n > 0) {
    return c.json({ error: 'This restaurant already has a login. Use Reset if they are locked out.' }, 409)
  }

  const body = await c.req.json().catch(() => ({})) as Record<string, unknown>
  const previous = await c.env.DB.prepare(
    `SELECT email, name FROM invites WHERE org_id = ? AND accepted_at IS NULL ORDER BY created_at DESC LIMIT 1`,
  ).bind(id).first<{ email: string; name: string }>()

  const email = normalizeEmail(body.email || previous?.email)
  if (!email.includes('@')) return c.json({ error: 'A valid owner email is required.' }, 400)
  const clash = await c.env.DB.prepare(`SELECT id FROM users WHERE email = ?`).bind(email).first()
  if (clash) return c.json({ error: 'That email already has an account.' }, 409)

  const ownerName = previous?.name || ''
  const token = randomHex(32)
  await c.env.DB.batch([
    c.env.DB.prepare(`DELETE FROM invites WHERE org_id = ? AND accepted_at IS NULL`).bind(id),
    c.env.DB.prepare(
      `INSERT INTO invites (id, org_id, email, name, role, token, created_by, expires_at)
       VALUES (?, ?, ?, ?, 'owner', ?, ?, datetime('now', '+${INVITE_DAYS} days'))`,
    ).bind(uid(), id, email, ownerName, token, me.id),
  ])

  const url = inviteUrl(c, token)
  const sent = await sendOwnerInviteEmail(c.env, email, ownerName, org.name, url)
  return c.json({
    ok: true, invited: { email }, email_sent: sent.ok,
    ...(sent.ok ? {} : { email_error: sent.error, invite_url: url }),
  })
})

// ── Account lifecycle: suspend / restore / archive / purge ────
// Three severities, deliberately separate buttons rather than one destructive
// "delete". See migration 0037 for the state definitions.

// Behind on payment. Read-only from their side; instantly reversible.
// ── Set an organization's plan tier ──
// POST /api/admin/organizations/:id/plan   Body: { plan: 'essential' | 'pro' }
//
// Records what the customer was sold, and it IS the gate — planFeatures() below
// reads this column on every /api/* request.
const PLANS = ['essential', 'pro']

// ─── Plan NAME vs plan ENTITLEMENT ────────────────────────────
// A commissary is sold a single tier called "Production". It is the Pro feature
// set exactly — what makes it a different product is account_type, which is
// what shows Produce Batch, Pack Run and the "How is this made?" dropdown (see
// applyBatchWorkflowGating in public/static/utils.js).
//
// So it is deliberately NOT a third value in `plan`. Every plan comparison in
// this file and in utils.js is binary against 'pro' or 'essential', and a third
// value would fail differently in each: planFeatures() would hand back an EMPTY
// feature set (loud — they lose every Pro page), while PLAN_INVOICE_CAPS[...] ??
// 0 resolves an unknown plan to 0 = UNCAPPED (silent, and it costs us money per
// parse). Naming is a naming problem; keep it out of the entitlement.
//
// The invariant that makes the label honest: a commissary is always on 'pro'.
// Enforced at creation and on the plan endpoint, and backfilled by 0044.
function planLabel(plan: string | null | undefined, accountType: string | null | undefined): string {
  const p = (plan || 'essential').toLowerCase()
  if ((accountType || '').toLowerCase() === 'commissary') return 'Production'
  return p === 'pro' ? 'Pro' : 'Essential'
}

// ─── Plan feature gating ──────────────────────────────────────
// Essential = know your costs (everything that runs off invoices). Pro = control
// them (everything that needs someone to physically count stock).
//
// The map lists ONLY what Pro adds. Anything unlisted is available on every
// plan, so a newly added endpoint is open until it is deliberately gated. That
// is the safer direction to fail: a missing gate costs a little revenue, a wrong
// gate breaks a customer's shift.
const PRO_FEATURES = ['inventory_tools', 'stock_takes', 'storage_layout', 'staff', 'true_cogs', 'pos_sales'] as const

function planFeatures(plan: string | null | undefined): Set<string> {
  return (plan || 'essential').toLowerCase() === 'pro'
    ? new Set<string>(PRO_FEATURES)
    : new Set<string>()
}

// Tables only a Pro feature touches.
//
// `inventory` and `stock_log` are deliberately ABSENT. Essential tracks stock
// silently — packing a Finished Product writes both — and recipes.js,
// finished-products.js and products.js all READ inventory to cost and convert.
// Gating those tables would break Essential features, and would also mean an
// upgrade needed a data backfill instead of a column flip.
const PRO_ONLY_TABLES: Record<string, string> = {
  staff:               'staff',
  staff_certifications:'staff',
  certification_types: 'staff',
  stock_takes:         'stock_takes',
  stock_take_items:    'stock_takes',
  // The pos_* tables are absent because they are not in ALLOWED_TABLES at all —
  // they never reach the generic table routes. Their gate is the /api/pos-
  // prefix in featureForPath below.
}

// The Pro feature a request belongs to, or null when it is available to all.
function featureForPath(path: string): string | null {
  if (path.startsWith('/api/stock-take'))    return 'stock_takes'
  if (path.startsWith('/api/storage-layout')) return 'storage_layout'
  // Covers /api/pos-imports and /api/pos-mappings alike.
  if (path.startsWith('/api/pos-'))           return 'pos_sales'
  // Adjust Stock only. Reading inventory stays open — see PRO_ONLY_TABLES.
  if (/^\/api\/inventory\/[^/]+\/(adjust|waste|recount)$/.test(path)) return 'inventory_tools'
  if (path === '/api/stock-log') return 'inventory_tools'
  const table = path.match(/^\/api\/tables\/([^/?]+)/)
  if (table) return PRO_ONLY_TABLES[table[1]] || null
  return null
}

// ─── Team roles (migration 0067) ──────────────────────────────
// Owner / Manager / Kitchen staff. The owner can do everything; what a manager
// or kitchen staff can do is a set of switches, with these defaults, that each
// business may change (organizations.role_permissions). Owner-only, never a
// switch: billing and the card, roles and switches, closing the account.
//
// Unlike plan gating this IS checked for reads where the switch is about seeing
// something (the P&L, till sales, stock counts, price movers). "See prices and
// costs" is mostly screen-only: costs are worked out in the browser from the
// purchase records every page needs, so the server cannot withhold them yet.
const ROLE_PERMISSIONS = [
  'prices', 'invoice_upload', 'invoice_approve', 'invoice_void', 'pnl',
  'catalog', 'stock', 'pos', 'invite',
] as const
type RolePermission = typeof ROLE_PERMISSIONS[number]
type TeamRole = 'owner' | 'manager' | 'kitchen'
const TEAM_ROLES: TeamRole[] = ['owner', 'manager', 'kitchen']

const ROLE_DEFAULTS: Record<'manager' | 'kitchen', Record<RolePermission, boolean>> = {
  manager: { prices: true, invoice_upload: true, invoice_approve: true, invoice_void: true, pnl: true,
             catalog: true, stock: true, pos: true, invite: false },
  kitchen: { prices: false, invoice_upload: true, invoice_approve: false, invoice_void: false, pnl: false,
             catalog: false, stock: true, pos: false, invite: false },
}

type RoleSettings = {
  manager: Record<RolePermission, boolean>
  kitchen: Record<RolePermission, boolean>
  managers_edit_kitchen: boolean
}

// The business's switches: defaults with its own changes on top. Anything
// unreadable or unknown in the stored JSON is ignored, never trusted.
function roleSettings(json: string | null | undefined): RoleSettings {
  let saved: any = {}
  try { saved = json ? JSON.parse(json) : {} } catch (_) { saved = {} }
  const pick = (role: 'manager' | 'kitchen') => {
    const out = { ...ROLE_DEFAULTS[role] }
    const s = saved && typeof saved[role] === 'object' ? saved[role] : {}
    for (const p of ROLE_PERMISSIONS) if (typeof s?.[p] === 'boolean') out[p] = s[p]
    return out
  }
  return {
    manager: pick('manager'),
    kitchen: pick('kitchen'),
    managers_edit_kitchen: typeof saved?.managers_edit_kitchen === 'boolean' ? saved.managers_edit_kitchen : true,
  }
}

// A role stored before 0067 or by hand ('member', anything odd) reads as kitchen
// staff — the narrow side. The owner and the operator are never narrowed.
function teamRoleOf(role: string | null | undefined): TeamRole | 'super_admin' {
  if (role === 'super_admin' || role === 'owner' || role === 'manager') return role
  return 'kitchen'
}

function permissionsOf(u: { role: string; org_role_permissions?: string | null }): Set<RolePermission> {
  const role = teamRoleOf(u.role)
  if (role === 'super_admin' || role === 'owner') return new Set(ROLE_PERMISSIONS)
  const s = roleSettings(u.org_role_permissions)[role]
  return new Set(ROLE_PERMISSIONS.filter(p => s[p]))
}

// What a request needs. `any`: one of these switches. `managerOpen`: a manager
// passes regardless (kitchen staff still need one of `any`). An action no switch
// names is open to the owner and managers and closed to kitchen staff, so a
// route added later is never handed to kitchen staff by accident.
type RoleNeed = { any: RolePermission[]; managerOpen?: boolean } | 'not_kitchen' | null

const KITCHEN_OPEN_WRITES = new Set([
  '/api/auth/logout', '/api/auth/change-password', '/api/auth/accept-terms',
  '/api/suppliers/match', '/api/products/match', '/api/invoices/duplicate-check',
])

const PNL_TABLES = new Set(['sales_monthly', 'operating_expenses', 'recurring_expenses', 'spread_expenses', 'labor_periods'])
const CATALOG_TABLES = new Set([
  'suppliers', 'generic_products', 'product_entries', 'recipes', 'recipe_items',
  'finished_products', 'finished_product_items', 'units', 'categories', 'product_aliases', 'product_mappings',
])

async function roleNeedFor(c: any, path: string, method: string): Promise<RoleNeed> {
  const write = method !== 'GET' && method !== 'HEAD'
  // Seeing the numbers.
  if (path === '/api/pnl' || path.startsWith('/api/pnl/') || path === '/api/spending-breakdown') return { any: ['pnl'] }
  if (path === '/api/price-movers') return { any: ['prices'] }
  if (path.startsWith('/api/pos-')) return { any: ['pos'] }
  if (path.startsWith('/api/stock-take')) return { any: ['stock'] }
  if (/^\/api\/inventory\/[^/]+\/(adjust|waste|recount)$/.test(path)) return { any: ['stock'] }
  if (path.startsWith('/api/storage-layout')) return write ? { any: ['stock'] } : null

  const table = path.match(/^\/api\/tables\/([^/?]+)/)?.[1]
  if (table) {
    if (PNL_TABLES.has(table)) return { any: ['pnl'] }
    if (table === 'stock_takes' || table === 'stock_take_items') return { any: ['stock'] }
    if (!write) return null
    // The exact rule (approving, editing a saved invoice) is in guardInvoiceWrite.
    if (table === 'invoices') return { any: ['invoice_upload', 'invoice_approve', 'invoice_void'] }
    if (table === 'invoice_lines') return { any: ['invoice_upload', 'invoice_approve'] }
    // Stock moves come from Produce Batch, Pack Run and saving an invoice.
    if (table === 'inventory' || table === 'stock_log') return { any: ['stock', 'catalog', 'invoice_approve'] }
    // Saving an invoice remembers the supplier's wording.
    if (table === 'product_aliases' || table === 'product_mappings') return { any: ['catalog', 'invoice_approve'] }
    // Produce Batch marks the recipe as made ahead (production_mode only).
    if (table === 'recipes' && method === 'PATCH') {
      const body = await c.req.json().catch(() => null)
      const keys = body && typeof body === 'object' ? Object.keys(body) : []
      if (keys.length && keys.every(k => k === 'production_mode')) return { any: ['catalog', 'stock'] }
    }
    if (CATALOG_TABLES.has(table)) return { any: ['catalog'] }
    return 'not_kitchen'
  }

  if (!write) return null
  if (path === '/api/ai/parse-invoice') return { any: ['invoice_upload', 'invoice_approve'] }
  if (/^\/api\/invoices\/[^/]+\/(void|restore)$/.test(path)) return { any: ['invoice_void'] }
  // The exact rule (a saved invoice needs approving) is in the route.
  if (/^\/api\/invoice-lines\/[^/]+\/replace$/.test(path)) return { any: ['invoice_upload', 'invoice_approve'] }
  if (path === '/api/bulk/upsert-products') return { any: ['invoice_approve'] }
  if (path === '/api/vendor-fee-template' || path === '/api/product-mappings') return { any: ['invoice_approve', 'catalog'] }
  if (path === '/api/upload' || path === '/api/ensure-invoice') {
    return { any: ['invoice_upload', 'invoice_approve', 'catalog', 'pos'], managerOpen: true }
  }
  if (/^\/api\/(suppliers|generic_products)\/[^/]+$/.test(path) || path === '/api/products/merge'
      || path === '/api/products/group' || path === '/api/ai/parse-recipe'
      || /^\/api\/(units|categories)\/[^/]+$/.test(path)) return { any: ['catalog'] }
  if (path === '/api/team/invite' || /^\/api\/team\/invites\/[^/]+\/(resend|revoke)$/.test(path)
      || /^\/api\/team\/[^/]+\/archive$/.test(path)) return { any: ['invite'] }
  if (KITCHEN_OPEN_WRITES.has(path)) return null
  return 'not_kitchen'
}

// True when the signed-in person has none of these switches. The owner and the
// operator have them all.
function lacksPermission(c: any, ...perms: RolePermission[]): boolean {
  const me = c.get('user') as SessionUser | undefined
  if (!me) return true
  const mine = permissionsOf(me)
  return !perms.some(p => mine.has(p))
}

const ROLE_REFUSED = "Your role doesn't allow this. Ask the owner of the account if you need it."

function permissionRefused(c: any, permission: string | null): Response {
  return c.json({ error: ROLE_REFUSED, permission_required: permission }, 403)
}

// ─── Monthly AI invoice-parsing cap ───────────────────────────
// The one recurring per-customer cost. A recipe book is parsed once at
// onboarding (~$3 all-in) and never again; invoices arrive every week forever,
// so this is the only AI spend worth metering.
//
// 0 means uncapped. Since 2026-10-12 both plans are capped, and the pricing page
// says so: Essential 80 a month, Pro 200 (the user's decision).
const PLAN_INVOICE_CAPS: Record<string, number> = {
  essential: 80,
  pro: 200,
}

// ONLY NEW ACCOUNTS (the user's decision): an account created before the day
// the limits changed keeps what it was sold, Essential 150 and Pro with no
// limit. Decided from organizations.created_at, by PLAN, so an old account that
// moves between plans gets the old figure for its new plan. A row with no
// created_at is read as an old account: the mistake to avoid is tightening a
// customer who was promised more, not the other way round.
const PLAN_INVOICE_CAPS_BEFORE: Record<string, number> = {
  essential: 150,
  pro: 0,
}
// 11 Oct UTC is the day the limits changed (12 Oct in Japan, where it was
// decided); the newest account before it was created on 6 Oct.
const NEW_INVOICE_CAPS_FROM = '2026-10-11 00:00:00'      // organizations.created_at, UTC

// The plan's own monthly limit for THIS organization, before any override.
function planInvoiceCap(orgRow: { plan?: string | null; created_at?: string | null }): number {
  const created = String(orgRow.created_at || '').replace('T', ' ').slice(0, 19)
  const table = created && created >= NEW_INVOICE_CAPS_FROM ? PLAN_INVOICE_CAPS : PLAN_INVOICE_CAPS_BEFORE
  return table[(orgRow.plan || 'essential').toLowerCase()] ?? 0
}

// The cap actually in force for an organization.
//   invoice_cap NULL -> the plan's default
//   invoice_cap 0    -> explicitly uncapped (an override that lifts the cap)
//   invoice_cap N    -> explicitly capped at N
// Returns 0 for "no limit", which is what the caller checks.
// Takes the organization ROW (not an id — `org` means an id everywhere else in
// this file, via orgOf()).
function effectiveInvoiceCap(orgRow: { plan?: string | null; invoice_cap?: number | null; created_at?: string | null }): number {
  if (orgRow.invoice_cap !== null && orgRow.invoice_cap !== undefined) {
    return Number(orgRow.invoice_cap) || 0
  }
  return planInvoiceCap(orgRow)
}

// First instant of the current calendar month, as SQLite's datetime() format.
// Calendar month rather than a rolling 30 days: it matches how the plan is sold
// and how a customer thinks about "this month's invoices", and it makes the
// reset date predictable instead of per-account.
function monthStart(): string {
  return new Date().toISOString().slice(0, 7) + '-01 00:00:00'
}

// Invoice parses this organization has made in the current calendar month.
async function monthlyInvoiceParses(db: D1Database, orgId: string | null): Promise<number> {
  const row = await db.prepare(
    `SELECT COUNT(*) AS n FROM ai_parse_log
      WHERE org_id IS ? AND kind = 'invoice' AND created_at >= ?`,
  ).bind(orgId, monthStart()).first<{ n: number }>()
  return Number(row?.n) || 0
}

// ── Change a business's province ─────────────────────────────
// POST /api/admin/organizations/:id/province   Body: { province: 'ON' }
// Only the tax NAMES on its screens follow it (taxNames() in utils.js); no
// amount is recalculated, because none depends on it.
app.post('/api/admin/organizations/:id/province', async (c) => {
  if (!await requireSuperAdmin(c)) return c.json({ error: 'Not authorized.' }, 403)
  const id = c.req.param('id')
  const body = await c.req.json().catch(() => ({})) as Record<string, unknown>
  const province = String(body.province || '').trim().toUpperCase()
  if (!PROVINCES.includes(province)) {
    return c.json({ error: `Province must be one of: ${PROVINCES.join(', ')}.` }, 400)
  }
  const org = await c.env.DB.prepare('SELECT id, name FROM organizations WHERE id = ?')
    .bind(id).first<{ id: string; name: string }>()
  if (!org) return c.json({ error: 'Restaurant not found.' }, 404)
  await c.env.DB.prepare('UPDATE organizations SET province = ? WHERE id = ?').bind(province, id).run()
  return c.json({ ok: true, organization: { id: org.id, name: org.name }, province })
})

app.post('/api/admin/organizations/:id/plan', async (c) => {
  if (!await requireSuperAdmin(c)) return c.json({ error: 'Not authorized.' }, 403)
  const id = c.req.param('id')
  const body = await c.req.json().catch(() => ({})) as Record<string, unknown>
  const plan = String(body.plan || '').trim().toLowerCase()

  if (!PLANS.includes(plan)) {
    return c.json({ error: `Plan must be one of: ${PLANS.join(', ')}.` }, 400)
  }

  const org = await c.env.DB.prepare('SELECT id, name, account_type FROM organizations WHERE id = ?')
    .bind(id).first<{ id: string; name: string; account_type: string }>()
  if (!org) return c.json({ error: 'Restaurant not found.' }, 404)

  // The one plan move that is never valid. A commissary on Essential keeps its
  // Produce Batch and Pack Run buttons — they are gated on account_type, not on
  // plan — so it would go on writing inventory it can no longer count or adjust,
  // and nobody would see a refusal until the first stock take. Refuse it here
  // instead, where there is a person to read the reason.
  if (org.account_type === 'commissary' && plan !== 'pro') {
    return c.json({ error: 'A commissary is on Production, which is the full feature set. ' +
                           'Change the account type first if this is really a downgrade.' }, 400)
  }

  await c.env.DB.prepare(`UPDATE organizations SET plan = ? WHERE id = ?`).bind(plan, id).run()
  return c.json({ ok: true, organization: { id: org.id, name: org.name }, plan,
                  plan_label: planLabel(plan, org.account_type) })
})

// ── Override an organization's monthly invoice-parse cap ──────
// POST /api/admin/organizations/:id/invoice-cap   Body: { invoice_cap: number|null }
//
// This is the "lift the cap for one account" lever: a customer stuck at 150
// mid-month gets unblocked from this screen rather than from a deploy. It is
// also the seam a future pay-per-invoice overage plugs into — a cleared payment
// raises this number, and enforcement needs no change at all.
//   null -> follow the plan default again
//   0    -> uncapped
//   N    -> capped at N
app.post('/api/admin/organizations/:id/invoice-cap', async (c) => {
  if (!await requireSuperAdmin(c)) return c.json({ error: 'Not authorized.' }, 403)
  const id = c.req.param('id')
  const body = await c.req.json().catch(() => ({})) as Record<string, unknown>

  let cap: number | null = null
  if (body.invoice_cap !== null && body.invoice_cap !== undefined && String(body.invoice_cap).trim() !== '') {
    cap = Math.floor(Number(body.invoice_cap))
    if (!Number.isFinite(cap) || cap < 0) {
      return c.json({ error: 'Cap must be a whole number of invoices, or 0 for unlimited.' }, 400)
    }
  }

  const org = await c.env.DB.prepare('SELECT id, name, plan, created_at FROM organizations WHERE id = ?')
    .bind(id).first<{ id: string; name: string; plan: string; created_at: string | null }>()
  if (!org) return c.json({ error: 'Restaurant not found.' }, 404)

  await c.env.DB.prepare(`UPDATE organizations SET invoice_cap = ? WHERE id = ?`).bind(cap, id).run()
  return c.json({
    ok: true,
    organization: { id: org.id, name: org.name },
    invoice_cap: cap,
    effective_cap: effectiveInvoiceCap({ plan: org.plan, invoice_cap: cap, created_at: org.created_at }),
  })
})

// ── Change an organization's "accept invoices from" date ──────
// POST /api/admin/organizations/:id/invoice-start-date   Body: { date: 'YYYY-MM-DD' | null }
//
// Set automatically at the owner's first sign-in (markOrgStarted, 7 days back).
// This is the override: move it earlier for a customer who needs older invoices
// in, or clear it (null) for no limit at all. It does not touch started_at.
app.post('/api/admin/organizations/:id/invoice-start-date', async (c) => {
  if (!await requireSuperAdmin(c)) return c.json({ error: 'Not authorized.' }, 403)
  const id = c.req.param('id')
  const body = await c.req.json().catch(() => ({})) as Record<string, unknown>

  const raw = body.date === null || body.date === undefined ? '' : String(body.date).trim()
  let date: string | null = null
  if (raw !== '') {
    // Shape AND a real calendar day — '2026-02-31' passes the regex alone.
    const d = new Date(raw + 'T00:00:00Z')
    if (!/^\d{4}-\d{2}-\d{2}$/.test(raw) || isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== raw) {
      return c.json({ error: 'Use a date like 2026-09-24, or leave it blank for no limit.' }, 400)
    }
    date = raw
  }

  const org = await c.env.DB.prepare('SELECT id, name FROM organizations WHERE id = ?')
    .bind(id).first<{ id: string; name: string }>()
  if (!org) return c.json({ error: 'Restaurant not found.' }, 404)

  await c.env.DB.prepare('UPDATE organizations SET invoice_start_date = ? WHERE id = ?').bind(date, id).run()
  return c.json({ ok: true, organization: { id: org.id, name: org.name }, invoice_start_date: date })
})

// ── Choose whether an organization's invoices are checked first ──
// POST /api/admin/organizations/:id/review-mode   Body: { mode: 'auto'|'processing'|'direct' }
//   auto       → Processing for the first month after the owner's first sign-in
//   processing → always Processing (keep checking)
//   direct     → straight to Action Required
// Applies to invoices uploaded from now on; one already in Processing stays
// there until released (or the 48-hour release).
app.post('/api/admin/organizations/:id/review-mode', async (c) => {
  if (!await requireSuperAdmin(c)) return c.json({ error: 'Not authorized.' }, 403)
  const id = c.req.param('id')
  const body = await c.req.json().catch(() => ({})) as Record<string, unknown>
  const mode = String(body.mode || '')
  if (!REVIEW_MODES.includes(mode)) return c.json({ error: 'Mode must be auto, processing or direct.' }, 400)

  const org = await c.env.DB.prepare('SELECT id, name, started_at FROM organizations WHERE id = ?')
    .bind(id).first<{ id: string; name: string; started_at: string | null }>()
  if (!org) return c.json({ error: 'Restaurant not found.' }, 404)

  // 'auto' is stored as NULL, so "never touched" and "set back to auto" are the same.
  const stored = mode === 'auto' ? null : mode
  await c.env.DB.prepare('UPDATE organizations SET review_mode = ? WHERE id = ?').bind(stored, id).run()
  return c.json({
    ok: true, organization: { id: org.id, name: org.name }, review_mode: stored,
    reviewing_now: reviewsInvoices({ review_mode: stored, started_at: org.started_at }),
  })
})

// ── "No payment needed" (billing plan step 4, migration 0065) ──
// POST /api/admin/organizations/:id/billing-exempt   Body: { exempt: boolean }
// On: the account is never asked for a card (free pilots, demo accounts, and
// every account from before cards were required). Off: where payments are
// switched on, it must have a Paddle subscription with a card to use the app.
app.post('/api/admin/organizations/:id/billing-exempt', async (c) => {
  if (!await requireSuperAdmin(c)) return c.json({ error: 'Not authorized.' }, 403)
  const id = c.req.param('id')
  const body = await c.req.json().catch(() => ({})) as Record<string, unknown>
  if (typeof body.exempt !== 'boolean') return c.json({ error: 'exempt must be true or false.' }, 400)

  const org = await c.env.DB.prepare('SELECT id, name, billing_status FROM organizations WHERE id = ?')
    .bind(id).first<{ id: string; name: string; billing_status: string | null }>()
  if (!org) return c.json({ error: 'Restaurant not found.' }, 404)
  await c.env.DB.prepare('UPDATE organizations SET billing_exempt = ? WHERE id = ?').bind(body.exempt ? 1 : 0, id).run()
  return c.json({
    ok: true, organization: { id: org.id, name: org.name }, billing_exempt: body.exempt,
    card_on_file: BILLING_HAS_CARD.has(org.billing_status || ''),
  })
})

// ── Release a checked invoice to the customer ─────────────────
// POST /api/admin/invoices/:id/release   Body: { parsed_data?: string (JSON) }
// Processing → Action Required. Carries the operator's corrections (the review
// screen's working copy) into parsed_data, copies the headline fields onto the
// row so the list shows them, and marks it checked (reviewed_by/at — the same
// marker as a spot-check, so it leaves the "not checked" queue).
// Super-admin only; the actor comes from the session. Scoped by the row's own
// org, like the spot-check route — a super-admin acts across organizations.
app.post('/api/admin/invoices/:id/release', async (c) => {
  const me = await requireSuperAdmin(c)
  if (!me) return c.json({ error: 'Not authorized.' }, 403)
  const id = c.req.param('id')
  const body = await c.req.json().catch(() => ({})) as { parsed_data?: unknown }

  const row = await c.env.DB.prepare(
    'SELECT id, org_id, status, voided_at, parsed_data FROM invoices WHERE id = ?',
  ).bind(id).first<{ id: string; org_id: string | null; status: string; voided_at: string | null; parsed_data: string | null }>()
  if (!row) return c.json({ error: 'Not found.' }, 404)
  if (row.status !== 'Processing' || row.voided_at) {
    return c.json({ error: 'Only an invoice in Processing can be released.' }, 409)
  }

  let parsedText = row.parsed_data || ''
  if (body.parsed_data !== undefined && body.parsed_data !== null && body.parsed_data !== '') {
    if (typeof body.parsed_data !== 'string') return c.json({ error: 'parsed_data must be a JSON string.' }, 400)
    try { JSON.parse(body.parsed_data) } catch (_) { return c.json({ error: 'parsed_data is not valid JSON.' }, 400) }
    parsedText = body.parsed_data
  }
  let p: any = {}
  try { p = JSON.parse(parsedText || '{}') || {} } catch (_) { p = {} }

  const reviewedAt = new Date().toISOString().slice(0, 19).replace('T', ' ')
  await c.env.DB.prepare(
    `UPDATE invoices
        SET status = 'Action Required', parsed_data = ?, reviewed_by = ?, reviewed_at = ?,
            vendor = COALESCE(NULLIF(?, ''), vendor),
            invoice_number = COALESCE(NULLIF(?, ''), invoice_number),
            invoice_date = COALESCE(NULLIF(?, ''), invoice_date),
            total = CASE WHEN ? > 0 THEN ? ELSE total END
      WHERE id = ? AND org_id IS ? AND status = 'Processing'`,
  ).bind(
    parsedText, me.email, reviewedAt,
    String(p.vendor || ''), String(p.invoice_number || ''), String(p.invoice_date || ''),
    Number(p.total) || 0, Number(p.total) || 0,
    id, row.org_id,
  ).run()

  return c.json({ id, status: 'Action Required', reviewed_by: me.email, reviewed_at: reviewedAt })
})

app.post('/api/admin/organizations/:id/suspend', async (c) => {
  if (!await requireSuperAdmin(c)) return c.json({ error: 'Not authorized.' }, 403)
  const id = c.req.param('id')
  const body = await c.req.json().catch(() => ({})) as Record<string, unknown>
  const reason = String(body.reason || '').trim()

  const org = await c.env.DB.prepare('SELECT id, name, archived_at FROM organizations WHERE id = ?')
    .bind(id).first<{ id: string; name: string; archived_at: string | null }>()
  if (!org) return c.json({ error: 'Restaurant not found.' }, 404)
  if (org.archived_at) return c.json({ error: 'That account is closed — restore it before suspending.' }, 409)

  await c.env.DB.prepare(
    `UPDATE organizations SET suspended_at = datetime('now'), suspend_reason = ? WHERE id = ?`,
  ).bind(reason, id).run()
  return c.json({ ok: true, organization: { id: org.id, name: org.name }, suspended: true })
})

// Paid up, or closed in error. Clears both flags — the operator's intent when
// they click Restore is "make this work again", and leaving the other flag set
// would silently keep them locked out.
app.post('/api/admin/organizations/:id/restore', async (c) => {
  if (!await requireSuperAdmin(c)) return c.json({ error: 'Not authorized.' }, 403)
  const id = c.req.param('id')

  const org = await c.env.DB.prepare('SELECT id, name FROM organizations WHERE id = ?')
    .bind(id).first<{ id: string; name: string }>()
  if (!org) return c.json({ error: 'Restaurant not found.' }, 404)

  await c.env.DB.prepare(
    `UPDATE organizations SET suspended_at = NULL, suspend_reason = '', archived_at = NULL WHERE id = ?`,
  ).bind(id).run()
  return c.json({ ok: true, organization: { id: org.id, name: org.name }, suspended: false })
})

// Relationship over. Sign-in refused, data kept — so it can still be exported
// or restored. This is the step before a purge, never a substitute for it.
app.post('/api/admin/organizations/:id/archive', async (c) => {
  if (!await requireSuperAdmin(c)) return c.json({ error: 'Not authorized.' }, 403)
  const id = c.req.param('id')

  const org = await c.env.DB.prepare('SELECT id, name FROM organizations WHERE id = ?')
    .bind(id).first<{ id: string; name: string }>()
  if (!org) return c.json({ error: 'Restaurant not found.' }, 404)

  await c.env.DB.prepare(`UPDATE organizations SET archived_at = datetime('now') WHERE id = ?`)
    .bind(id).run()
  return c.json({ ok: true, organization: { id: org.id, name: org.name }, archived: true })
})

// Every tenant table, for the purge below.
//
// Two rules, both enforced by tests/purge-coverage.test.mjs so they cannot rot:
//   1. It contains every table in TENANT_TABLES (tests/org-scoping.test.mjs). A
//      table missing here is not merely "left behind" — it still carries the
//      deleted customer's data, and if it has a foreign key to the organization
//      it makes the final DELETE fail.
//   2. CHILD BEFORE PARENT wherever a foreign key does not cascade. SQLite
//      refuses to delete a row something still points at, and an alphabetical
//      list gets this wrong: certification_types sorts before the
//      staff_certifications that reference it, generic_products before
//      product_aliases. Either one made the purge 500 half-way through.
const PURGE_TABLES = [
  // Logs that point at the organization itself.
  'ai_cap_blocks', 'ai_parse_log',
  'pos_sale_lines', 'pos_imports', 'pos_item_map',
  'stock_take_items', 'stock_takes',
  'item_placements', 'storage_sections',
  'invoice_lines', 'invoices',
  'recipe_items', 'recipes',
  'finished_product_items', 'finished_products',
  'staff_certifications', 'staff', 'certification_types',
  'product_aliases', 'product_mappings', 'product_entries',
  'inventory', 'stock_log', 'generic_products',
  'suppliers', 'categories', 'units', 'vendor_fee_templates',
  'sales_monthly', 'operating_expenses', 'recurring_expenses', 'spread_expenses',
  'labor_periods',
  'billing_events', 'operator_notices',
]

// Irreversible. Guarded three ways, because the cost of doing this to the wrong
// row is a customer's entire business history:
//   1. the account must already be archived — you cannot purge a live customer
//   2. the caller must echo back the exact restaurant name
//   3. their uploaded files go too, or we keep paying to store documents
//      belonging to someone who is no longer a customer
app.delete('/api/admin/organizations/:id', async (c) => {
  if (!await requireSuperAdmin(c)) return c.json({ error: 'Not authorized.' }, 403)
  const id = c.req.param('id')
  const body = await c.req.json().catch(() => ({})) as Record<string, unknown>
  const typed = String(body.confirm_name || '').trim()

  const org = await c.env.DB.prepare('SELECT id, name, archived_at FROM organizations WHERE id = ?')
    .bind(id).first<{ id: string; name: string; archived_at: string | null }>()
  if (!org) return c.json({ error: 'Restaurant not found.' }, 404)
  if (!org.archived_at) {
    return c.json({ error: 'Close the account first. Only a closed account can be deleted.' }, 409)
  }
  if (typed !== org.name) {
    return c.json({ error: `Type the restaurant name exactly ("${org.name}") to confirm.` }, 400)
  }

  // Data first, org row last: if this fails part-way the account still exists
  // and is still archived, so it can be retried. Deleting the organization
  // first would strand every remaining row with no owner and no way to find it.
  //
  // One DB.batch(), which D1 runs as a single transaction: it either erases
  // everything or — if any statement throws — nothing, so a purge can never
  // leave an account half-deleted and unretryable. (Run row by row it did: a
  // foreign-key failure on statement N left statements 1..N-1 committed.)
  //
  // Users go last because password_resets and invites point at them; the reset
  // tokens are hashed, but they are still rows tied to a person.
  try {
    await c.env.DB.batch([
      ...PURGE_TABLES.map(table =>
        c.env.DB.prepare(`DELETE FROM ${table} WHERE org_id IS ?`).bind(id)),
      c.env.DB.prepare(
        'DELETE FROM password_resets WHERE user_id IN (SELECT id FROM users WHERE org_id = ?)').bind(id),
      c.env.DB.prepare('DELETE FROM invite_emails WHERE org_id = ?').bind(id),
      c.env.DB.prepare('DELETE FROM invites WHERE org_id = ?').bind(id),
      c.env.DB.prepare('DELETE FROM users WHERE org_id = ?').bind(id),
    ])
  } catch (e) {
    console.error('purge failed, nothing was deleted', id, e)
    return c.json({ error: 'Could not delete this account. Nothing was changed — it is still closed and can be retried.' }, 500)
  }

  // Their invoice photos and certificates. R2 lists 1000 keys at a time.
  let filesDeleted = 0
  try {
    let cursor: string | undefined
    do {
      const listed = await c.env.FILES.list({ prefix: `uploads/${id}/`, cursor })
      if (listed.objects.length) {
        await c.env.FILES.delete(listed.objects.map(o => o.key))
        filesDeleted += listed.objects.length
      }
      cursor = listed.truncated ? listed.cursor : undefined
    } while (cursor)
  } catch (_) {
    // Rows are already gone and the organization row is deliberately still here,
    // so running the purge again picks up the remaining files rather than 404ing.
    return c.json({ ok: true, deleted: org.name, files_deleted: filesDeleted,
                    warning: 'Data deleted, but some uploaded files could not be removed. Run the delete again to finish.' })
  }

  await c.env.DB.prepare('DELETE FROM organizations WHERE id = ?').bind(id).run()
  return c.json({ ok: true, deleted: org.name, files_deleted: filesDeleted })
})

// ══════════════════════════════════════════════════════════════
// ORG SCOPING — which business's data may this request touch?
// ══════════════════════════════════════════════════════════════
// Every tenant table carries org_id (migration 0035). Reads filter on it,
// writes stamp it. `tests/org-scoping.test.mjs` statically audits every SQL
// statement in this file and fails the build if one touches a tenant table
// without mentioning org_id — so a forgotten filter is caught mechanically
// rather than by review.
//
// Use `org_id IS ?` and NOT `org_id = ?`. SQLite's `=` never matches NULL, and
// NULL is a real value here: it means the super-admin's own pre-accounts data.
// `IS` is the NULL-safe comparison and binds parameters fine.
const VIEW_ORG_COOKIE = 'dm_view_org'

function orgOf(c: any): string | null {
  const user = c.get('user') as SessionUser | undefined
  if (!user) return null
  // A super-admin sees their own (NULL) data by default, or a customer's while
  // "viewing as" — they never need that customer's password to do it.
  if (user.role === 'super_admin') {
    return readCookie(c.req.header('cookie'), VIEW_ORG_COOKIE) || null
  }
  return user.org_id
}

// org_id is server-assigned, never client-supplied. Without this a customer
// could POST {"org_id": "<someone else's id>"} and write into their data.
// Columns the SERVER owns. The generic table routes below interpolate body
// keys straight into the SQL with no column allowlist, so this function is
// the only thing standing between a JSON key and a column.
//
// org_id: without it a client could POST/PATCH its way into another org's data.
//
// reviewed_by / reviewed_at (migration 0050): these say WHO spot-checked an
// invoice and WHEN, and the admin queue hides anything with reviewed_at set.
// Without this, a customer could PATCH their own invoice with
// {"reviewed_by": "...", "reviewed_at": "..."} — forging the operator's
// signature on an invoice he never opened, AND silently removing it from his
// queue, in one request. They are written only by
// POST /api/admin/invoices/:id/reviewed, which requires a super-admin session.
function stripServerOwned(body: Record<string, unknown>): Record<string, unknown> {
  const { org_id, reviewed_by, reviewed_at, ...rest } = body
  return rest
}

// ─── Generic table CRUD helper ────────────────────────────────
// GET /api/tables/:table  – list all rows (or filtered)
// GET /api/tables/:table/:id – get one
// POST /api/tables/:table – insert
// PUT /api/tables/:table/:id – replace
// PATCH /api/tables/:table/:id – partial update
// DELETE /api/tables/:table/:id – delete

const ALLOWED_TABLES = [
  'suppliers', 'generic_products', 'product_entries',
  'recipes', 'recipe_items', 'finished_products', 'finished_product_items',
  'inventory', 'stock_log', 'invoices', 'invoice_lines',
  'staff', 'certification_types', 'staff_certifications',
  'product_mappings', 'units', 'categories', 'product_aliases',
  'stock_takes', 'stock_take_items',
  'sales_monthly', 'operating_expenses', 'recurring_expenses', 'spread_expenses',
  'labor_periods',
  // No pos_* table is here, deliberately. Their rows carry money that feeds the
  // P&L and quantities that move stock, and every one of them is derived from an
  // uploaded file rather than typed. Generic POST/PATCH would let a client
  // fabricate an import's totals or rewrite a committed line, so they are served
  // only by the /api/pos-imports routes, which recompute from parsed_data.
]

// ── List / query
app.get('/api/tables/:table', async (c) => {
  const table = c.req.param('table')
  if (!ALLOWED_TABLES.includes(table)) return c.json({ error: 'Unknown table' }, 400)
  if (table === 'invoices') await releaseOverdueInvoices(c, orgOf(c))

  const { page, limit, ...filters } = c.req.query()
  const p = Math.max(1, parseInt(page || '1'))
  const l = Math.min(500, parseInt(limit || '500'))
  const offset = (p - 1) * l

  // Ownership filter first, so it can never be dropped by a later branch.
  // A client-supplied ?org_id= is ignored — ownership comes from the session.
  let where = 'WHERE org_id IS ?'
  const args: any[] = [orgOf(c)]

  const filterEntries = Object.entries(filters).filter(([k]) => k !== 'org_id')
  if (filterEntries.length) {
    where += ' AND ' + filterEntries.map(([k]) => `${k} = ?`).join(' AND ')
    filterEntries.forEach(([, v]) => args.push(v))
  }

  // Hide voided product entries by default — a voided invoice's purchases must
  // not count toward Latest Price / costing anywhere they're read. (Restore
  // clears the flag and they reappear.)
  if (table === 'product_entries') {
    where += ' AND voided_at IS NULL'
  }

  const rows = await c.env.DB.prepare(
    `SELECT * FROM ${table} ${where} ORDER BY rowid DESC LIMIT ? OFFSET ?`
  ).bind(...args, l, offset).all()

  return c.json({ data: rows.results, total: rows.results.length })
})

// ── Get one
app.get('/api/tables/:table/:id', async (c) => {
  const { table, id } = c.req.param()
  if (!ALLOWED_TABLES.includes(table)) return c.json({ error: 'Unknown table' }, 400)
  if (table === 'invoices') await releaseOverdueInvoices(c, orgOf(c))
  // Another org's row reports 404, not 403 — a different status would confirm
  // the id exists, which is itself a leak.
  const row = await c.env.DB.prepare(
    `SELECT * FROM ${table} WHERE id = ? AND org_id IS ?`,
  ).bind(id, orgOf(c)).first()
  if (!row) return c.json({ error: 'Not found' }, 404)
  return c.json(row)
})

// Tables that use INTEGER PRIMARY KEY AUTOINCREMENT — don't inject a UUID id
const INTEGER_PK_TABLES = ['units', 'categories']

// ─── Operator check: "Processing" (migration 0060) ─────────────
// A new account's invoices go to 'Processing' first: the customer can see the
// invoice but not change or approve it while the operator (super-admin) checks
// the AI's reading, then releases it to 'Action Required'. Per account,
// organizations.review_mode:
//   NULL / 'auto'  → Processing during the first FIRST_MONTH_DAYS after the
//                    owner's first sign-in (started_at, migration 0058), then
//                    straight to Action Required. Not signed in yet counts as
//                    the first month (only the operator can upload then).
//   'processing'   → always Processing (keep checking past the first month)
//   'direct'       → never — straight to Action Required
// A Processing invoice nobody released is released on its own after
// AUTO_RELEASE_HOURS (releaseOverdueInvoices), marked auto_released_at and
// left unchecked (reviewed_at NULL) so it stays in the operator's queue.
const FIRST_MONTH_DAYS = 30
const AUTO_RELEASE_HOURS = 48
const REVIEW_MODES = ['auto', 'processing', 'direct']

// Pure: does an org with this row send new invoices to Processing right now?
function reviewsInvoices(row: { review_mode?: string | null; started_at?: string | null }, now = Date.now()): boolean {
  const mode = row.review_mode || 'auto'
  if (mode === 'direct') return false
  if (mode === 'processing') return true
  if (!row.started_at) return true
  const started = Date.parse(String(row.started_at).replace(' ', 'T') + 'Z')
  if (isNaN(started)) return false
  return now < started + FIRST_MONTH_DAYS * 86400000
}

// The status a new invoice for this org starts in. Fail-soft: before 0060 is
// applied (or with no org — the super-admin's own data) it is today's
// behaviour, Action Required, so a missing column can never block uploads.
async function newInvoiceStatus(db: D1Database, orgId: string | null): Promise<string> {
  if (!orgId) return 'Action Required'
  try {
    const row = await db.prepare('SELECT review_mode, started_at FROM organizations WHERE id = ?')
      .bind(orgId).first<{ review_mode: string | null; started_at: string | null }>()
    return row && reviewsInvoices(row) ? 'Processing' : 'Action Required'
  } catch (_) {
    return 'Action Required'
  }
}

// The 48-hour safety net. Pages has no scheduled jobs, so this runs whenever
// someone could see the result: the customer's invoice list/detail (their org)
// and the operator's admin screen (every org). To anyone looking it is
// indistinguishable from a timer. Fail-soft — it must never break a page load.
async function releaseOverdueInvoices(c: any, orgId: string | null | undefined): Promise<void> {
  try {
    if (orgId === undefined) {
      await c.env.DB.prepare(
        `UPDATE invoices SET status = 'Action Required', auto_released_at = datetime('now')
          WHERE status = 'Processing' AND voided_at IS NULL
            AND created_at <= datetime('now', '-${AUTO_RELEASE_HOURS} hours') /* all orgs: operator screen */`,
      ).run()
    } else {
      await c.env.DB.prepare(
        `UPDATE invoices SET status = 'Action Required', auto_released_at = datetime('now')
          WHERE status = 'Processing' AND voided_at IS NULL AND org_id IS ?
            AND created_at <= datetime('now', '-${AUTO_RELEASE_HOURS} hours')`,
      ).bind(orgId).run()
    }
  } catch (e) {
    console.warn('releaseOverdueInvoices failed:', e instanceof Error ? e.message : String(e))
  }
}

// ─── "Invoices to check" — email to the operator (migration 0070) ─────
// Nothing else tells the operator a customer has uploaded an invoice that
// waits in Processing, and unchecked ones reach the customer on their own after
// AUTO_RELEASE_HOURS. So: one email when a business's queue goes from "nothing
// we were told about" to "something waiting". The rule, per business: send
// unless an email already went out at or after the oldest invoice still
// waiting. So more uploads while those wait send nothing; once they are all
// released (or deleted), the next upload emails again; and if the operator
// releases only the older ones, an upload that came in after the email is not
// left unannounced.
//
// The operator_notices row is written first ('sending') in the same statement
// that checks the rule, so two uploads in the same moment cannot both email.
// Only 'sent' — or a 'sending' younger than 10 minutes, still in flight —
// counts as told: a failed email is tried again on the next upload instead of
// going quiet. Runs after the response (waitUntil) and never throws: an email
// problem must never fail an upload.
const OPERATOR_NOTICE_TO = 'hello@foodnance.com'
const OPERATOR_NOTICE_LIST_MAX = 10

// The operator lives in Japan, so the email's times are Japan time.
const sqliteUtcMs = (s: string): number => Date.parse(String(s).replace(' ', 'T') + 'Z')
function japanTime(ms: number): string {
  if (isNaN(ms)) return 'unknown time'
  return new Date(ms).toLocaleString('en-GB', {
    timeZone: 'Asia/Tokyo', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false,
  })
}

async function noticeInvoicesWaiting(env: Bindings, orgId: string, baseUrl: string): Promise<void> {
  try {
    const claimId = uid()
    const claim = await env.DB.prepare(
      `INSERT INTO operator_notices (id, org_id, kind, status)
       SELECT ?, ?, 'invoices_waiting', 'sending'
        WHERE EXISTS (SELECT 1 FROM invoices
                       WHERE org_id IS ? AND status = 'Processing' AND voided_at IS NULL)
          AND NOT EXISTS (
            SELECT 1 FROM operator_notices n
             WHERE n.org_id IS ? AND n.kind = 'invoices_waiting'
               AND (n.status = 'sent' OR (n.status = 'sending' AND n.created_at > datetime('now', '-10 minutes')))
               AND n.created_at >= (SELECT MIN(created_at) FROM invoices
                                     WHERE org_id IS ? AND status = 'Processing' AND voided_at IS NULL))`,
    ).bind(claimId, orgId, orgId, orgId, orgId).run()
    if (claim.meta?.changes !== 1) return

    let result: { ok: boolean; error?: string } = { ok: false, error: 'not sent' }
    try {
      const org = await env.DB.prepare('SELECT name FROM organizations WHERE id = ?')
        .bind(orgId).first<{ name: string }>()
      const waiting = (await env.DB.prepare(
        `SELECT vendor, invoice_number, total, created_at FROM invoices
          WHERE org_id IS ? AND status = 'Processing' AND voided_at IS NULL
          ORDER BY created_at, id`,
      ).bind(orgId).all<{ vendor: string | null; invoice_number: string | null; total: number | null; created_at: string }>()).results || []
      const name = org?.name || 'A customer'
      const count = waiting.length
      const releaseAt = count ? japanTime(sqliteUtcMs(waiting[0].created_at) + AUTO_RELEASE_HOURS * 3600000) : ''
      const listed = waiting.slice(0, OPERATOR_NOTICE_LIST_MAX).map(w => {
        const parts = [String(w.vendor || '').trim() || 'Supplier not read yet']
        if (String(w.invoice_number || '').trim()) parts.push(`#${String(w.invoice_number).trim()}`)
        if (Number(w.total) > 0) parts.push(`$${Number(w.total).toFixed(2)}`)
        return `• ${parts.join(' · ')} (uploaded ${japanTime(sqliteUtcMs(w.created_at))})`
      })
      if (count > OPERATOR_NOTICE_LIST_MAX) listed.push(`• …and ${count - OPERATOR_NOTICE_LIST_MAX} more`)
      const lines = [
        count === 1 ? `${name} has uploaded an invoice for you to check.` : `${name} has ${count} invoices waiting for you to check.`,
        '',
        ...listed,
        '',
        count === 0 ? 'They have already been dealt with.'
          : count === 1 ? `If nobody checks it, it goes to the customer unchecked from ${releaseAt} (Japan time).`
          : `If nobody checks them, the first goes to the customer unchecked from ${releaseAt} (Japan time).`,
        `Check ${count === 1 ? 'it' : 'them'} on the admin screen: ${baseUrl}/admin`,
        '',
        `More uploads from ${name} send no further email until the ones waiting now have been checked.`,
      ]
      const text = lines.join('\n')
      const html = lines.map(l => (l ? `<p style="margin:0 0 4px">${escHtml(l)}</p>` : '<br>')).join('')
      const stage = env.APP_ENV === 'staging' ? '[STAGING] ' : ''
      result = await sendEmail(env, { to: OPERATOR_NOTICE_TO, subject: `${stage}Invoices to check: ${name}`, html, text })
    } catch (e) {
      result = { ok: false, error: e instanceof Error ? e.message : String(e) }
    }
    await env.DB.prepare(
      `UPDATE operator_notices SET status = ?, error = ? WHERE id = ? AND org_id IS ?`,
    ).bind(result.ok ? 'sent' : 'failed', result.ok ? null : String(result.error || 'unknown').slice(0, 300), claimId, orgId).run()
    if (!result.ok) console.error('noticeInvoicesWaiting: not sent', orgId, result.error)
  } catch (e) {
    console.error('noticeInvoicesWaiting: failed', orgId, e)
  }
}

// ─── Invoice lifecycle — the server owns invoices.status ──────
// Invoices are written through the generic table routes, which take any column
// the browser sends. Without this, a status was whatever the client said: a
// Closed invoice could be reopened, a draft closed with no review, and the
// upcoming "Processing" state (operator checks first) would be one PATCH away
// from being skipped. The statuses:
//   'Action Required'  a parsed invoice waiting for the customer to approve
//   'Closed'           approved — counted in the P&L
//   'Processing'       the operator checks it first (migration 0060) — the
//                      customer can see and delete it, nothing else; only
//                      POST /api/admin/invoices/:id/release (or the 48-hour
//                      release) moves it on, to Action Required
//   'Manual Entry'     the file record /api/ensure-invoice makes when a product
//                      entry is added by hand with an invoice attached (was
//                      'In Processing' until migration 0059). Its own end state.
// The rules:
//   create  → 'Processing' or 'Action Required' by the org's review mode
//             (newInvoiceStatus), whatever was sent
//   update  → status may only go Action Required → Closed (approving); sending
//             the status it already has is fine (Save Changes on a posted invoice)
//   delete  → never a Closed invoice — void it (POST /api/invoices/:id/void)
//   voided_at / void_reason → only through the void and restore routes, which
//             also flag the invoice's product_entries; a bare PATCH would not.
// Returns a refusal Response, or null to let the generic route carry on. It
// edits `body` in place.
async function guardInvoiceWrite(
  c: any, method: 'POST' | 'PUT' | 'PATCH' | 'DELETE', id: string | null, body: Record<string, unknown> | null,
): Promise<Response | null> {
  if (body) { delete body.voided_at; delete body.void_reason }
  if (method === 'POST') {
    body!.status = await newInvoiceStatus(c.env.DB, orgOf(c))
    return null
  }
  const row = await c.env.DB.prepare('SELECT status, voided_at, invoice_kind, expense_category FROM invoices WHERE id = ? AND org_id IS ?')
    .bind(id, orgOf(c)).first() as {
      status: string | null; voided_at: string | null; invoice_kind: string | null; expense_category: string | null
    } | null
  if (!row) return c.json({ error: 'Invoice not found.' }, 404)
  // Team roles (0067). The middleware let in anyone with an invoice switch;
  // here is which one this write needs.
  if (method === 'DELETE' && lacksPermission(c, 'invoice_void')) return permissionRefused(c, 'invoice_void')
  if (method !== 'DELETE' && body) {
    const onlyTurning = Object.keys(body).every(k => k === 'page_rotations')
    const approving = 'status' in body && body.status === 'Closed' && row.status !== 'Closed'
    if (!onlyTurning && (approving || row.status === 'Closed')) {
      if (lacksPermission(c, 'invoice_approve')) return permissionRefused(c, 'invoice_approve')
    } else if (lacksPermission(c, 'invoice_upload', 'invoice_approve')) {
      return permissionRefused(c, 'invoice_upload')
    }
  }
  if (method === 'DELETE') {
    if (row.status === 'Closed') {
      return c.json({ error: "A saved invoice can't be deleted. Void it instead, so it can be restored." }, 409)
    }
    return null
  }
  // Processing: the customer may look (and delete, above) but not change it —
  // except turning a sideways photo, which is display only. The operator
  // (super-admin, viewing as) can edit it: adding a page, fixing the reading.
  const me = c.get('user') as SessionUser | undefined
  if (row.status === 'Processing' && me?.role !== 'super_admin' && body) {
    const keys = Object.keys(body).filter(k => k !== 'page_rotations')
    if (keys.length) {
      return c.json({ error: "Our team is still checking this invoice. You'll be able to review and approve it once it's ready." }, 409)
    }
  }
  // Goods or expense bill is decided at approval, never after (2026-10-22). A
  // Closed goods invoice keeps its lines in food cost, so turning it into an
  // expense afterwards would count the same money twice in the P&L. The screen
  // greys the box out; this is the guarantee. Resending the same value is fine.
  if (body && row.status === 'Closed') {
    const kindOf = (v: unknown) => (v === 'expense' ? 'expense' : 'goods')
    const changesKind = 'invoice_kind' in body && kindOf(body.invoice_kind) !== kindOf(row.invoice_kind)
    const changesCategory = 'expense_category' in body && kindOf(row.invoice_kind) === 'expense'
      && String(body.expense_category ?? '').trim() !== String(row.expense_category ?? '').trim()
    if (changesKind || changesCategory) {
      return c.json({ error: "A saved invoice can't be switched between goods and expense bill, or moved to another expense category. Void it and upload it again." }, 409)
    }
  }
  if (body && 'status' in body && body.status !== row.status) {
    const approving = row.status === 'Action Required' && body.status === 'Closed' && !row.voided_at
    if (!approving) {
      return c.json({ error: `An invoice can't be moved from "${row.status || 'none'}" to "${String(body.status)}".` }, 409)
    }
  }
  return null
}

// ── Insert
app.post('/api/tables/:table', async (c) => {
  const table = c.req.param('table')
  if (!ALLOWED_TABLES.includes(table)) return c.json({ error: 'Unknown table' }, 400)
  const body = stripServerOwned(await c.req.json() as Record<string, unknown>)
  if (table === 'invoices') {
    const refused = await guardInvoiceWrite(c, 'POST', null, body)
    if (refused) return refused
  }
  if (!body.id && !INTEGER_PK_TABLES.includes(table)) body.id = uid()
  // Stamped from the session, after stripping any client-supplied value.
  body.org_id = orgOf(c)
  const keys = Object.keys(body)
  const vals = Object.values(body)
  const result = await c.env.DB.prepare(
    `INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`
  ).bind(...vals).run()
  const insertedId = INTEGER_PK_TABLES.includes(table) ? result.meta.last_row_id : body.id
  // A customer's upload that waits for the operator's check: email the
  // operator (noticeInvoicesWaiting decides whether this one is news). Not for
  // the operator's own uploads while viewing as the business.
  if (table === 'invoices' && body.status === 'Processing' && body.org_id) {
    const me = c.get('user') as SessionUser | undefined
    if (me?.role !== 'super_admin') {
      const base = String(c.env.PUBLIC_URL || new URL(c.req.url).origin).replace(/\/+$/, '')
      const notice = noticeInvoicesWaiting(c.env, String(body.org_id), base)
      try { c.executionCtx.waitUntil(notice) } catch (_) { await notice }
    }
  }
  return c.json({ id: insertedId, ...body }, 201)
})

// ── Replace (PUT)
app.put('/api/tables/:table/:id', async (c) => {
  const { table, id } = c.req.param()
  if (!ALLOWED_TABLES.includes(table)) return c.json({ error: 'Unknown table' }, 400)
  if (table === 'stock_log') return stockLogIsHistory(c)
  const body = stripServerOwned(await c.req.json() as Record<string, unknown>)
  if (table === 'invoices') {
    const refused = await guardInvoiceWrite(c, 'PUT', id, body)
    if (refused) return refused
  }
  body.id = id
  const keys = Object.keys(body)
  const vals = Object.values(body)
  const setCols = keys.map(k => `${k} = ?`).join(', ')
  // org_id is in the WHERE, never the SET: a row cannot be moved between orgs.
  await c.env.DB.prepare(
    `UPDATE ${table} SET ${setCols} WHERE id = ? AND org_id IS ?`,
  ).bind(...vals, id, orgOf(c)).run()
  return c.json({ id, ...body })
})

// ── Partial update (PATCH)
app.patch('/api/tables/:table/:id', async (c) => {
  const { table, id } = c.req.param()
  if (!ALLOWED_TABLES.includes(table)) return c.json({ error: 'Unknown table' }, 400)
  if (table === 'stock_log') return stockLogIsHistory(c)
  const body = stripServerOwned(await c.req.json() as Record<string, unknown>)
  if (table === 'invoices') {
    const refused = await guardInvoiceWrite(c, 'PATCH', id, body)
    if (refused) return refused
  }
  const keys = Object.keys(body)
  if (!keys.length) return c.json({ error: 'No fields to update' }, 400)
  const setCols = keys.map(k => `${k} = ?`).join(', ')
  await c.env.DB.prepare(
    `UPDATE ${table} SET ${setCols} WHERE id = ? AND org_id IS ?`,
  ).bind(...Object.values(body), id, orgOf(c)).run()
  return c.json({ id, ...body })
})

// ── Delete generic_product → ARCHIVE (soft delete)
// Professional inventory software never hard-deletes a product that has history:
// stock movements, purchase entries and invoices reference it, and their
// stock_log rows must stay resolvable. Instead we mark the product deleted_at
// (it drops out of every active list, which filters `deleted_at IS NULL`) while
// preserving all historical/reference data:
//   • product_entries — kept linked (past purchases stay attached; reversible)
//   • recipe_items     — kept (don't silently alter recipes)
//   • stock_log        — untouched (the whole point: history survives)
// Only *live* state is cleared:
//   • inventory        — current stock removed (a discontinued item holds none;
//                        its movement history remains in stock_log)
//   • product_aliases  — removed so future invoices don't auto-relink to it
app.delete('/api/tables/generic_products/:id', async (c) => {
  const { id } = c.req.param()
  const org = orgOf(c)
  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM product_aliases WHERE generic_product_id = ? AND org_id IS ?').bind(id, org),
    c.env.DB.prepare('DELETE FROM inventory WHERE item_id = ? AND org_id IS ?').bind(id, org),
    c.env.DB.prepare("UPDATE generic_products SET deleted_at = datetime('now') WHERE id = ? AND org_id IS ?").bind(id, org),
  ])
  return c.body(null, 204)
})

// PUT /api/generic_products/:id
// Update a product. The raw-material inventory row is always re-synced with the
// product's name + category (category is denormalized and matched by id, not
// name). Additionally, when the NAME changes, cascade it to every other place the
// product name is denormalized — otherwise those copies go stale and features
// that match by name (e.g. the spending breakdown joining invoice_lines to
// products) can no longer categorize them.
//   invoice_lines.product_name, product_entries.generic_product_name,
//   product_mappings.corrected_name, inventory.item_name, recipe_items.product_name,
//   stock_log.item_name
// A rename is a correction of the SAME item (matched by item_id here), so the
// stock log is kept in sync for consistency. (Deletion is different — there we
// keep stock_log as-is because the product row is gone and the stored name is
// the only remaining record of what the item was called.)
app.put('/api/generic_products/:id', async (c) => {
  const { id } = c.req.param()
  const body = await c.req.json() as {
    name?: string; category?: string
    sub_unit_name?: string; sub_unit_qty?: number | null; avg_weight_per_unit?: number | null
    reorder_level?: number | null; reorder_unit?: string
    base_unit?: string; mid_name?: string; mid_lb?: number | null
    top_name?: string; top_lb?: number | null
  }
  const newName = (body.name || '').trim()
  if (!newName) return c.json({ error: 'name required' }, 400)

  const org = orgOf(c)
  const current = await c.env.DB.prepare('SELECT name FROM generic_products WHERE id = ? AND org_id IS ?')
    .bind(id, org).first<{ name: string }>()
  if (!current) return c.json({ error: 'Product not found' }, 404)
  const oldName = current.name

  await c.env.DB.prepare(
    `UPDATE generic_products
       SET name = ?, category = ?, sub_unit_name = ?, sub_unit_qty = ?, avg_weight_per_unit = ?,
           reorder_level = ?, reorder_unit = ?,
           base_unit = ?, mid_name = ?, mid_lb = ?, top_name = ?, top_lb = ?
     WHERE id = ? AND org_id IS ?`
  ).bind(
    newName,
    body.category ?? '',
    body.sub_unit_name ?? '',
    body.sub_unit_qty ?? null,
    body.avg_weight_per_unit ?? null,
    body.reorder_level ?? null,
    body.reorder_unit ?? '',
    body.base_unit ?? '',
    body.mid_name ?? '',
    body.mid_lb ?? null,
    body.top_name ?? '',
    body.top_lb ?? null,
    id,
    org
  ).run()

  // Always keep the raw-material inventory row in sync with the product's live
  // name AND category. Category is denormalized onto the inventory row and is
  // NOT matched by name anywhere, so it must be pushed here or the Inventory
  // page (badges + category chips) drifts from the Products page.
  await c.env.DB.prepare(
    "UPDATE inventory SET item_name = ?, category = ? WHERE item_id = ? AND item_type = 'raw_material' AND org_id IS ?"
  ).bind(newName, body.category ?? '', id, org).run()

  // Cascade the name only when it actually changed (ignoring case/space) to the
  // remaining tables where the name is denormalized. (inventory is handled above,
  // unconditionally, since it also carries category.)
  if (oldName.trim().toLowerCase() !== newName.toLowerCase()) {
    await c.env.DB.batch([
      // Each cascade is org-scoped: these match on NAME, so without the filter
      // renaming your "Olive Oil" would rewrite every other business's too.
      c.env.DB.prepare(
        'UPDATE product_entries SET generic_product_name = ? WHERE (generic_product_id = ? OR LOWER(TRIM(generic_product_name)) = LOWER(TRIM(?))) AND org_id IS ?'
      ).bind(newName, id, oldName, org),
      c.env.DB.prepare(
        'UPDATE invoice_lines SET product_name = ? WHERE LOWER(TRIM(product_name)) = LOWER(TRIM(?)) AND org_id IS ?'
      ).bind(newName, oldName, org),
      c.env.DB.prepare(
        'UPDATE product_mappings SET corrected_name = ? WHERE LOWER(TRIM(corrected_name)) = LOWER(TRIM(?)) AND org_id IS ?'
      ).bind(newName, oldName, org),
      c.env.DB.prepare(
        'UPDATE recipe_items SET product_name = ? WHERE product_id = ? AND org_id IS ?'
      ).bind(newName, id, org),
      c.env.DB.prepare(
        'UPDATE stock_log SET item_name = ? WHERE item_id = ? AND org_id IS ?'
      ).bind(newName, id, org),
    ])
  }

  return c.json({ id, name: newName })
})

// ── Delete
app.delete('/api/tables/:table/:id', async (c) => {
  const { table, id } = c.req.param()
  if (!ALLOWED_TABLES.includes(table)) return c.json({ error: 'Unknown table' }, 400)
  if (table === 'stock_log') return stockLogIsHistory(c)
  if (table === 'invoices') {
    const refused = await guardInvoiceWrite(c, 'DELETE', id, null)
    if (refused) return refused
  }
  await c.env.DB.prepare(
    `DELETE FROM ${table} WHERE id = ? AND org_id IS ?`,
  ).bind(id, orgOf(c)).run()
  return c.body(null, 204)   // 204 No Content — must have no body
})

// ─── POS sales imports ────────────────────────────────────────
// A sales CSV is parsed in the browser (public/static/pos-parse.js) and lands
// here as JSON. This route saves it as a DRAFT — status 'Action Required', the
// whole payload in parsed_data — and pre-matches each POS menu item against the
// customer's recipes and finished products. Nothing derived is written until
// /commit, exactly as an invoice writes nothing until Confirm & Save.
//
// The pre-match runs here, on the server, because levenshtein/classifyNameMatch
// live in this file and there is no client copy. Duplicating them into
// public/static/ would create a fourth hand-synced table (after UNIT_FACTORS,
// DEFAULT_CATEGORIES and convertUnitCost), and those are already a maintenance
// tax we should not be raising.

type PosParsedItem = {
  pos_item_key: string
  pos_item_name: string
  price_point: string
  pos_category: string
  qty: number
  net_sales: number
  line_count: number
  // Filled in below.
  target_type?: string
  target_id?: string
  target_name?: string
  qty_per_sale?: number
  target_unit?: string
  match_source?: string
  suggested_type?: string
  suggested_id?: string
  suggested_name?: string
  suggested_score?: number
}

// Menu names are short and clustered, so a silent auto-match needs a longer
// name behind it than a supplier does. See classifyNameMatch.
const POS_AUTO_MIN_LEN = 8

// Ceiling on stock movements in one import before they are collapsed from
// per-ingredient-per-day to per-ingredient-per-import. Chosen to stay inside a
// single D1 batch alongside the sale lines, so the whole commit stays atomic.
const POS_MAX_MOVEMENTS = 1500

// A POS item may only resolve to a finished product, or be explicitly ignored.
// Enforced here rather than in the browser for the usual reason — the review
// screen posts its mapping decisions back and nothing stops a caller sending
// something else — and it also scrubs legacy `recipe` rules out of drafts saved
// before that was true. A scrubbed item lands as unmapped, which shows on the
// review screen as "Not linked" and asks for one click, instead of looking
// mapped while quietly moving no stock.
function sanitizePosTargets(items: any[]): any[] {
  for (const it of items || []) {
    const t = it && it.target_type
    if (t && t !== 'finished_product' && t !== 'ignore') {
      it.target_type = ''
      it.target_id   = ''
      it.target_name = ''
      it.match_source = 'stale'
    }
  }
  return items || []
}

app.post('/api/pos-imports', async (c) => {
  const org = orgOf(c)
  const body = await c.req.json().catch(() => ({})) as {
    parsed?: any; file_name?: string; file_key?: string; content_hash?: string; force?: boolean
  }
  const parsed = body.parsed
  if (!parsed || !Array.isArray(parsed.lines) || !parsed.lines.length) {
    return c.json({ error: 'No parsed sales data in that request.' }, 400)
  }

  const contentHash = String(body.content_hash || '').trim()

  // First duplicate guard: the identical file, uploaded twice. Never
  // intentional, but overridable — the same reasoning as the duplicate
  // invoice-number check, which warns rather than refuses outright.
  if (contentHash && !body.force) {
    const dup = await c.env.DB.prepare(
      `SELECT id, file_name, created_at, status FROM pos_imports
        WHERE org_id IS ? AND content_hash = ? AND voided_at IS NULL
        ORDER BY created_at DESC LIMIT 1`
    ).bind(org, contentHash).first<{ id: string; file_name: string; created_at: string; status: string }>()
    if (dup) {
      return c.json({
        duplicate: true, import_id: dup.id, file_name: dup.file_name,
        imported_at: dup.created_at, status: dup.status,
        error: 'You have already uploaded this exact file.',
      }, 409)
    }
  }

  // Candidates for mapping: the finished products the customer sells. Recipes
  // are deliberately not offered — a POS line is a thing sold over the counter,
  // which is a finished product. The recipes behind it are still reached, via
  // finished_product_items, when the sale is exploded.
  const [fpRows, mapRows] = await Promise.all([
    c.env.DB.prepare(`SELECT id, name FROM finished_products WHERE org_id IS ?`).bind(org).all(),
    c.env.DB.prepare(
      `SELECT pos_item_key, target_type, target_id, qty_per_sale, target_unit
         FROM pos_item_map WHERE org_id IS ? AND source = ?`
    ).bind(org, String(parsed.source || 'square')).all(),
  ])

  const fps    = (fpRows.results || []) as { id: string; name: string }[]
  const nameOf = new Map<string, string>()
  for (const f of fps) nameOf.set('finished_product:' + f.id, f.name)

  const learned = new Map<string, any>()
  for (const m of (mapRows.results || []) as any[]) learned.set(m.pos_item_key, m)

  // Candidates for fuzzy matching, tagged so the winner's kind is known.
  const candidates = fps.map(f => ({ id: 'finished_product:' + f.id, name: f.name }))

  const items = (parsed.items || []) as PosParsedItem[]
  let mappedNet = 0, unmappedNet = 0

  for (const it of items) {
    // Precedence, most specific first — the same shape as resolving a supplier
    // alias: an exact size rule, then the any-size rule, then a guess.
    const rule = learned.get(it.pos_item_key)
              || learned.get(String(it.pos_item_key).split('|')[0] + '|')

    if (rule) {
      it.target_type  = rule.target_type
      it.target_id    = rule.target_id
      it.target_name  = nameOf.get(rule.target_type + ':' + rule.target_id) || ''
      it.qty_per_sale = Number(rule.qty_per_sale) || 1
      it.target_unit  = rule.target_unit || ''
      it.match_source = 'remembered'
      // A remembered rule that no longer resolves is worse than no rule — it
      // would look mapped and deduct nothing. Two ways to get here: the target
      // was deleted, or it is a legacy `recipe` rule from when a sale could
      // point straight at a recipe. Both demote to unmapped so the reviewer
      // re-links them against a finished product.
      if (rule.target_type !== 'ignore' && !it.target_name) {
        it.target_type = ''; it.target_id = ''; it.match_source = 'stale'
      }
    } else if (candidates.length) {
      const m = classifyNameMatch(it.pos_item_name, candidates, POS_AUTO_MIN_LEN)
      if (m.decision === 'auto' && m.match) {
        const [kind, id] = m.match.id.split(':')
        it.target_type  = kind
        it.target_id    = id
        it.target_name  = m.match.name
        it.qty_per_sale = 1
        it.target_unit  = ''
        it.match_source = 'auto'
      } else if (m.decision === 'suggest' && m.match) {
        const [kind, id] = m.match.id.split(':')
        it.suggested_type  = kind
        it.suggested_id    = id
        it.suggested_name  = m.match.name
        it.suggested_score = Math.round(m.score * 100)
      }
    }

    const net = Number(it.net_sales) || 0
    if (it.target_type && it.target_type !== 'ignore') mappedNet += net
    else if (it.target_type !== 'ignore') unmappedNet += net
  }

  const totals = parsed.totals || {}
  const id = uid()
  const warnings = Array.isArray(parsed.warnings) ? parsed.warnings : []

  await c.env.DB.prepare(
    `INSERT INTO pos_imports
       (id, org_id, source, file_name, file_key, status, period_start, period_end,
        line_count, gross_total, discount_total, net_total, tax_total,
        mapped_net, unmapped_net, warning_count, parsed_data, content_hash)
     VALUES (?, ?, ?, ?, ?, 'Action Required', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    id, org, String(parsed.source || 'square'),
    String(body.file_name || parsed.file_name || ''), String(body.file_key || ''),
    String(parsed.period_start || ''), String(parsed.period_end || ''),
    parsed.lines.length,
    round2(Number(totals.gross) || 0), round2(Number(totals.discounts) || 0),
    round2(Number(totals.net) || 0), round2(Number(totals.tax) || 0),
    round2(mappedNet), round2(unmappedNet), warnings.length,
    JSON.stringify({ ...parsed, items }), contentHash,
  ).run()

  return c.json({
    ok: true, import_id: id,
    items, mapped_net: round2(mappedNet), unmapped_net: round2(unmappedNet),
    coverage: totals.net ? Math.round((mappedNet / Number(totals.net)) * 100) : 0,
  })
})

// The imports list. Its own route rather than generic CRUD so parsed_data — a
// blob the size of the CSV — never rides along with a list of twelve months.
app.get('/api/pos-imports', async (c) => {
  const org = orgOf(c)
  const rows = await c.env.DB.prepare(
    `SELECT id, source, file_name, status, period_start, period_end, line_count,
            gross_total, discount_total, net_total, tax_total, mapped_net,
            unmapped_net, warning_count, committed_at, voided_at, void_reason, created_at
       FROM pos_imports WHERE org_id IS ?
      ORDER BY period_start DESC, created_at DESC LIMIT 200`
  ).bind(org).all()
  return c.json({ data: rows.results || [] })
})

app.get('/api/pos-imports/:id', async (c) => {
  const org = orgOf(c)
  const row = await c.env.DB.prepare(
    `SELECT * FROM pos_imports WHERE id = ? AND org_id IS ?`
  ).bind(c.req.param('id'), org).first<any>()
  // Another org's import reports 404, not 403 — see the accounts invariants.
  if (!row) return c.json({ error: 'Import not found' }, 404)

  let parsed = null
  if (row.parsed_data) { try { parsed = JSON.parse(row.parsed_data) } catch (_) { parsed = null } }
  return c.json({ ...row, parsed_data: undefined, parsed })
})

// Committed lines. Read-only, and only through here — pos_sale_lines is not in
// ALLOWED_TABLES precisely so nothing else can reach it.
app.get('/api/pos-imports/:id/lines', async (c) => {
  const org = orgOf(c)
  const own = await c.env.DB.prepare(
    `SELECT id FROM pos_imports WHERE id = ? AND org_id IS ?`
  ).bind(c.req.param('id'), org).first<{ id: string }>()
  if (!own) return c.json({ error: 'Import not found' }, 404)

  const rows = await c.env.DB.prepare(
    `SELECT * FROM pos_sale_lines WHERE import_id = ? AND org_id IS ? ORDER BY sold_date, sold_time`
  ).bind(c.req.param('id'), org).all()
  return c.json({ data: rows.results || [] })
})

// Work out every stock movement an import would make, WITHOUT writing anything.
//
// /preview and /commit both call this, so the panel a user approves is produced
// by the code that then writes. Pack Run's preview recomputes independently of
// its confirm step and the two can disagree; that is a bug worth not repeating.
//
// Movements are aggregated per ingredient PER BUSINESS DAY, not per sale: five
// pizzas across eight ingredients is 40 rows a week, and a real restaurant doing
// 400 covers a day would bury its own stock history.
async function planPosDepletion(
  db: D1Database, org: string | null,
  lines: any[], itemsByKey: Map<string, any>
) {
  const ctx = await buildExplodeCtx(db, org)

  // day|item_type|item_id → accumulated deduction
  const agg = new Map<string, {
    sold_date: string; item_id: string; item_type: string; item_name: string
    qty: number; unit: string
  }>()
  const warnings: { kind: string; item_name: string; message: string }[] = []
  const notes = new Set<string>()
  const lineErrors = new Map<string, string>()   // pos_item_key → first error
  // Which POS items actually moved stock. Distinguishes "mapped and depleted"
  // from "mapped but the recipe is empty" — different problems, different fixes.
  const depletedKeys = new Set<string>()
  // Batch bin → running split, so one line per recipe is reported however many
  // sales it took to empty the tub.
  const batchSplit = new Map<string, FellThrough>()
  let mappedLines = 0, unmappedLines = 0

  // Oldest sale first. A batch bin is now spent down as the loop runs, so file
  // order would decide which DAY a tub ran dry and therefore which day its
  // ingredients came off instead. The totals are the same either way; the dates
  // are only right if the tub empties in the order the sales happened.
  const ordered = [...lines].sort((a, b) =>
    String(a.sold_date || '').localeCompare(String(b.sold_date || '')))

  for (const l of ordered) {
    const it = itemsByKey.get(l.pos_item_key)
    if (!it || !it.target_type || it.target_type === 'ignore' || !it.target_id) {
      unmappedLines++
      continue
    }
    mappedLines++

    const res = explodeSale(
      { type: it.target_type, id: it.target_id },
      Number(l.qty) || 0, Number(it.qty_per_sale) || 1, ctx
    )
    for (const n of res.notes) notes.add(n)
    if (res.errors.length && !lineErrors.has(l.pos_item_key)) {
      lineErrors.set(l.pos_item_key, res.errors[0])
    }

    if (res.deductions.length) depletedKeys.add(l.pos_item_key)

    for (const f of res.batchSplit) {
      const cur = batchSplit.get(f.item_name)
      if (cur && sameUnitName(cur.unit, f.unit)) {
        cur.from_bin = round6(cur.from_bin + f.from_bin)
        cur.from_raw = round6(cur.from_raw + f.from_raw)
      } else if (!cur) {
        batchSplit.set(f.item_name, { ...f })
      }
    }

    for (const d of res.deductions) {
      // One running total per ingredient, per day, PER UNIT it was asked for in.
      // Two lines can name the same ingredient in different units (a recipe in
      // cans, another by the kilo); each unit is added up on its own here and
      // converted into the bin's unit below, where the product's can weight and
      // sub-unit are at hand. This used to convert the second unit onto the
      // first with no product facts — which always failed for can ↔ kg — and
      // then stored the failure with set(), so each later amount in that unit
      // REPLACED the one before: a day's Arrabbiata tomatoes vanished whenever
      // Rosé sauce, also by weight, was sold after it (found 2026-10-06).
      const key = `${l.sold_date}|${d.item_type}|${d.item_id}|${String(d.unit || '').trim().toLowerCase()}`
      const cur = agg.get(key)
      if (cur) cur.qty += d.qty
      else agg.set(key, { sold_date: l.sold_date, item_id: d.item_id, item_type: d.item_type,
                          item_name: d.item_name, qty: d.qty, unit: d.unit })
    }
  }

  // Bind every deduction to the bin it will actually come out of. The rows came
  // with the ctx — takeFromBatch needed them before this loop could run, so
  // re-reading the table here would only risk the two views disagreeing.
  const bins = new Map<string, any>()
  for (const r of ctx.invRows) {
    const k = r.item_type + '|' + r.item_id
    if (!bins.has(k)) bins.set(k, r)   // first match wins, as findInvRow does
  }

  // Raw-material defaults for bins that do not exist yet, plus the average
  // weight that any each↔weight conversion depends on.
  const prodRows = await db.prepare(
    `SELECT id, name, base_unit, avg_weight_per_unit, sub_unit_name, sub_unit_qty, category
       FROM generic_products WHERE org_id IS ?`
  ).bind(org).all()
  const products = new Map<string, any>()
  for (const p of (prodRows.results || []) as any[]) products.set(p.id, p)

  const movements: any[] = []
  // After conversion every amount is in the bin's unit, so the per-unit totals
  // of one ingredient on one day fold back into a single movement.
  const moveByDayItem = new Map<string, any>()
  for (const a of agg.values()) {
    const binKey = a.item_type + '|' + a.item_id
    const bin    = bins.get(binKey)
    const prod   = a.item_type === 'raw_material' ? products.get(a.item_id) : null
    const recipe = a.item_type === 'batch' ? ctx.recipes.get(a.item_id) : null

    // The bin's own unit is the unit of record. A bin that does not exist yet
    // takes the product's stocking unit, then the recipe's yield unit, then the
    // unit the BOM line was written in.
    const binUnit = (bin && bin.unit)
      || (prod && prod.base_unit)
      || (recipe && recipe.yield_unit)
      || (a.item_type === 'finished_product' ? 'Each' : a.unit)
      || 'kg'

    const avgW = prod && prod.avg_weight_per_unit ? Number(prod.avg_weight_per_unit) : null
    const conv = convertQty(a.qty, a.unit || binUnit, binUnit, avgW, subUnitOf(prod))
    if (conv.error) {
      // Drop THIS deduction only. The revenue side is unambiguous and useful on
      // its own, and refusing a whole shift because one product is missing an
      // average weight is the wrong trade. The import closes with a warning.
      warnings.push({ kind: 'unit', item_name: a.item_name, message: `${a.item_name}: ${conv.error}.` })
      continue
    }

    const qty = Math.round((conv.qty as number) * 1e6) / 1e6
    if (!(qty > 0)) continue

    const dayItem = `${a.sold_date}|${binKey}`
    const already = moveByDayItem.get(dayItem)
    if (already) { already.qty = Math.round((already.qty + qty) * 1e6) / 1e6; continue }
    const move = {
      sold_date: a.sold_date,
      inventory_id: bin ? bin.id : '',
      item_id: a.item_id, item_type: a.item_type,
      item_name: bin ? bin.item_name : a.item_name,
      qty, unit: binUnit,
      bin_exists: !!bin,
      bin_start: bin ? Number(bin.quantity) || 0 : 0,
      category: (bin && bin.category)
        || (prod && prod.category)
        || (a.item_type === 'batch' ? 'Batch' : a.item_type === 'finished_product' ? 'Finished Product' : ''),
    }
    moveByDayItem.set(dayItem, move)
    movements.push(move)
  }

  for (const [key, msg] of lineErrors) {
    const it = itemsByKey.get(key)
    warnings.push({ kind: 'explode', item_name: (it && it.pos_item_name) || key, message: msg })
  }

  movements.sort((x, y) => (x.sold_date || '').localeCompare(y.sold_date || '')
                        || x.item_name.localeCompare(y.item_name))

  // A month of 60 ingredients over 30 days is 1,800 stock movements plus
  // everything else, which is more than one D1 batch should carry — and
  // chunking would give up the atomicity that makes this safe to void. So past
  // the threshold, collapse to one movement per ingredient for the whole
  // import. Degrade, don't fail.
  let collapsed = false
  if (movements.length > POS_MAX_MOVEMENTS) {
    const byBin = new Map<string, any>()
    for (const m of movements) {
      const k = m.item_type + '|' + m.item_id
      const cur = byBin.get(k)
      if (cur) { cur.qty = Math.round((cur.qty + m.qty) * 1e6) / 1e6; cur.sold_date = m.sold_date }
      else byBin.set(k, { ...m })
    }
    movements.length = 0
    movements.push(...byBin.values())
    collapsed = true
  }

  // Running balance per bin. Each movement has to see the ones before it, or a
  // bin that only goes negative on the fourth day would look fine on every row
  // and never reach bins_negative.
  const running = new Map<string, number>()
  for (const m of movements) {
    const k = m.item_type + '|' + m.item_id
    const before = running.has(k) ? running.get(k)! : m.bin_start
    const after  = Math.round((before - m.qty) * 1e6) / 1e6
    m.before = before
    m.after  = after
    running.set(k, after)
  }

  // Going negative is CORRECT for backflush — it reveals stock that was used but
  // never recorded as bought. It still needs saying out loud, because to anyone
  // seeing it for the first time it reads as a bug.
  const negative = [...running.entries()].filter(([, v]) => v < 0)
    .map(([k]) => (movements.find(m => m.item_type + '|' + m.item_id === k) || {}).item_name)
    .filter(Boolean)

  return {
    movements, warnings, notes: [...notes], collapsed, depletedKeys,
    mapped_lines: mappedLines, unmapped_lines: unmappedLines,
    // Only the recipes that actually ran short. A tub that covered everything is
    // the normal case and needs no explaining.
    fell_through: [...batchSplit.values()].filter(f => f.from_raw > 0),
    bins_negative: [...new Set(negative)],
    bins_created: [...new Set(movements.filter(m => !m.bin_exists)
      .map(m => m.item_type + '|' + m.item_id))].length,
  }
}

// What this import would do to stock. Writes nothing.
app.post('/api/pos-imports/:id/preview', async (c) => {
  const org = orgOf(c)
  const row = await c.env.DB.prepare(
    `SELECT id, status, parsed_data FROM pos_imports WHERE id = ? AND org_id IS ?`
  ).bind(c.req.param('id'), org).first<{ id: string; status: string; parsed_data: string }>()
  if (!row) return c.json({ error: 'Import not found' }, 404)
  if (!row.parsed_data) return c.json({ error: 'This import has already been committed.' }, 409)

  const body = await c.req.json().catch(() => ({})) as { items?: any[] }
  let parsed: any
  try { parsed = JSON.parse(row.parsed_data) } catch (_) { return c.json({ error: 'Could not read that import.' }, 500) }

  // Mapping decisions from the review screen win; the stored ones are the
  // fallback so a preview works before anything is touched.
  const items = sanitizePosTargets(
    Array.isArray(body.items) && body.items.length ? body.items : (parsed.items || [])
  )
  const byKey = new Map<string, any>()
  for (const it of items) byKey.set(it.pos_item_key, it)

  const plan = await planPosDepletion(c.env.DB, org, parsed.lines || [], byKey)
  return c.json({ ok: true, ...plan })
})

// Commit an import: write the sale lines, move the stock, remember the mappings.
//
// One DB.batch() for the lot. Stock and revenue arrive together or not at all —
// a half-applied import is the one state nobody could reason about afterwards.
app.post('/api/pos-imports/:id/commit', async (c) => {
  const org = orgOf(c)
  const importId = c.req.param('id')
  const body = await c.req.json().catch(() => ({})) as {
    items?: any[]; deplete?: boolean
  }

  const row = await c.env.DB.prepare(
    `SELECT id, source, status, parsed_data FROM pos_imports WHERE id = ? AND org_id IS ?`
  ).bind(importId, org).first<{ id: string; source: string; status: string; parsed_data: string }>()
  if (!row) return c.json({ error: 'Import not found' }, 404)
  // The same guard stock-take submit uses: a draft commits once.
  if (row.status !== 'Action Required') {
    return c.json({ error: 'This import has already been committed.' }, 409)
  }

  let parsed: any
  try { parsed = JSON.parse(row.parsed_data) } catch (_) {
    return c.json({ error: 'Could not read that import.' }, 500)
  }

  const items = sanitizePosTargets(
    Array.isArray(body.items) && body.items.length ? body.items : (parsed.items || [])
  )
  const byKey = new Map<string, any>()
  for (const it of items) byKey.set(it.pos_item_key, it)

  const allLines: any[] = parsed.lines || []

  // ── Duplicate lines ──────────────────────────────────────────
  // Exporting Jul 1–15 and then Jul 1–31 is the ordinary way this goes wrong,
  // and a file hash cannot catch it. The unique index on external_ref is the
  // backstop; this pre-query is what makes the overlap a SKIP rather than a
  // rollback, because D1's batch() is one transaction and a constraint error
  // would take the whole import down with it.
  const refs = allLines.map(l => String(l.external_ref || '')).filter(Boolean)
  const seen = new Set<string>()
  if (refs.length) {
    // Chunked: D1 allows 100 bound values in one statement, and a month of
    // sales can be thousands of refs. This asked for 200 at a time, so every
    // file of 100 lines or more failed with "too many SQL variables" — a 500
    // on Confirm & Import (found 2026-10-06 with a real week of sales; local
    // SQLite allows 32,766, which is why no test saw it).
    for (let i = 0; i < refs.length; i += D1_IN_CHUNK) {
      const chunk = refs.slice(i, i + D1_IN_CHUNK)
      const marks = chunk.map(() => '?').join(',')
      const found = await c.env.DB.prepare(
        `SELECT external_ref FROM pos_sale_lines
          WHERE org_id IS ? AND voided_at IS NULL AND external_ref IN (${marks})`
      ).bind(org, ...chunk).all()
      for (const r of (found.results || []) as any[]) seen.add(r.external_ref)
    }
  }

  const lines = allLines.filter(l => !(l.external_ref && seen.has(l.external_ref)))
  const skipped = allLines.length - lines.length
  if (!lines.length) {
    return c.json({
      ok: true, import_id: importId, lines_written: 0, skipped_duplicates: skipped,
      message: 'Every line in this file has already been imported. Nothing was changed.',
    })
  }

  const deplete = body.deplete !== false
  const plan = deplete
    ? await planPosDepletion(c.env.DB, org, lines, byKey)
    : { movements: [], warnings: [], notes: [], collapsed: false,
        depletedKeys: new Set<string>(), fell_through: [] as FellThrough[],
        mapped_lines: 0, unmapped_lines: lines.length, bins_negative: [], bins_created: 0 }

  const now = new Date().toISOString()
  const stmts: D1PreparedStatement[] = []

  // ── Sale lines ───────────────────────────────────────────────
  let mappedNet = 0, unmappedNet = 0
  const byMonth: Record<string, number> = {}

  for (const l of lines) {
    const it = byKey.get(l.pos_item_key) || {}
    const tType = it.target_type || ''
    const tId   = tType && tType !== 'ignore' ? (it.target_id || '') : ''
    const net   = Number(l.net_sales) || 0

    if (tType && tType !== 'ignore' && tId) mappedNet += net
    else if (tType !== 'ignore') unmappedNet += net

    const month = String(l.sold_date || '').slice(0, 7)
    if (month) byMonth[month] = round2((byMonth[month] || 0) + net)

    // Whether this line actually moved stock. Three states the UI has to tell
    // apart: not mapped, mapped but nothing came off (empty recipe, or a unit
    // that wouldn't convert), and mapped and depleted.
    const moved = deplete && plan.depletedKeys.has(l.pos_item_key) ? 1 : 0

    stmts.push(c.env.DB.prepare(
      `INSERT INTO pos_sale_lines
         (id, org_id, import_id, sold_date, sold_time, pos_item_name, pos_item_key,
          pos_category, pos_sku, price_point, modifiers, qty, gross_sales, discounts,
          net_sales, tax, target_type, target_id, target_name, qty_per_sale, target_unit,
          depleted, deplete_error, external_ref, external_txn)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      uid(), org, importId,
      String(l.sold_date || ''), String(l.sold_time || ''),
      String(l.pos_item_name || ''), String(l.pos_item_key || ''),
      String(l.pos_category || ''), String(l.pos_sku || ''), String(l.price_point || ''),
      String(l.modifiers || ''),
      Number(l.qty) || 0, Number(l.gross_sales) || 0, Number(l.discounts) || 0,
      net, Number(l.tax) || 0,
      tType, tId, String(it.target_name || ''),
      Number(it.qty_per_sale) || 1, String(it.target_unit || ''),
      tId ? moved : 0, '',
      String(l.external_ref || ''), String(l.external_txn || ''),
    ))
  }

  // ── Stock ────────────────────────────────────────────────────
  // Bins that don't exist yet are created here, with the id generated up front
  // so the stock_log row can point at it in the same batch.
  const newBinId = new Map<string, string>()
  for (const m of plan.movements) {
    const k = m.item_type + '|' + m.item_id
    if (!m.bin_exists && !newBinId.has(k)) {
      const id = uid()
      newBinId.set(k, id)
      stmts.push(c.env.DB.prepare(
        `INSERT INTO inventory (id, item_id, item_type, item_name, category, quantity, unit, lot_number, org_id)
         VALUES (?, ?, ?, ?, ?, 0, ?, '', ?)`
      ).bind(id, m.item_id, m.item_type, m.item_name, m.category || '', m.unit, org))
    }
  }

  // One UPDATE per bin, relative. Absolute (SET quantity = ?) would race a
  // Produce Batch running on another device mid-import.
  const perBin = new Map<string, { id: string; qty: number }>()
  for (const m of plan.movements) {
    const k = m.item_type + '|' + m.item_id
    const id = m.inventory_id || newBinId.get(k) || ''
    if (!id) continue
    const cur = perBin.get(k)
    if (cur) cur.qty = Math.round((cur.qty + m.qty) * 1e6) / 1e6
    else perBin.set(k, { id, qty: m.qty })
  }
  for (const b of perBin.values()) {
    // ROUND to 6dp: relative updates accumulate binary-float drift, and a bin
    // that reads 4.8999999999999995 instead of 4.9 looks broken in a stock take
    // even though it is off by 5e-16. Matches the 1e-6 rounding upsertInventory
    // already applies on the client.
    stmts.push(c.env.DB.prepare(
      `UPDATE inventory SET quantity = ROUND(quantity - ?, 6) WHERE id = ? AND org_id IS ?`
    ).bind(b.qty, b.id, org))
  }

  // One stock_log row per movement — per ingredient per business day, unless the
  // import was large enough to collapse. reason_code 'usage' is what makes this
  // show up in waste and variance reporting.
  for (const m of plan.movements) {
    const k = m.item_type + '|' + m.item_id
    const invId = m.inventory_id || newBinId.get(k) || ''
    stmts.push(c.env.DB.prepare(
      `INSERT INTO stock_log
         (id, inventory_id, item_id, item_type, item_name, change, reason, reason_code,
          note, lot_number, moved_at, org_id, pos_import_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'usage', ?, '', ?, ?, ?)`
    ).bind(
      uid(), invId, m.item_id, m.item_type, m.item_name, -m.qty,
      'Sales import',
      plan.collapsed
        ? `POS import ${parsed.period_start}..${parsed.period_end}`
        : `Sold on ${m.sold_date}`,
      m.sold_date ? `${m.sold_date}T12:00:00.000Z` : now,
      org, importId,
    ))
  }

  // ── Remember the mappings ────────────────────────────────────
  // So the next upload routes itself and the reviewer only sees what's new.
  const source = String(row.source || 'square')
  for (const it of items) {
    if (!it.target_type) continue
    if (it.match_source === 'remembered') continue      // already stored
    const key = it.all_sizes
      ? String(it.pos_item_key).split('|')[0] + '|'
      : String(it.pos_item_key)
    stmts.push(c.env.DB.prepare(
      `INSERT INTO pos_item_map
         (id, org_id, source, pos_item_key, pos_item_name, price_point,
          target_type, target_id, qty_per_sale, target_unit)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(COALESCE(org_id, ''), source, pos_item_key) DO UPDATE SET
         target_type = excluded.target_type,
         target_id   = excluded.target_id,
         qty_per_sale= excluded.qty_per_sale,
         target_unit = excluded.target_unit,
         updated_at  = datetime('now')`
    ).bind(
      uid(), org, source, key,
      String(it.pos_item_name || ''), it.all_sizes ? '' : String(it.price_point || ''),
      String(it.target_type), String(it.target_id || ''),
      Number(it.qty_per_sale) || 1, String(it.target_unit || ''),
    ))
  }

  // ── Close the import ─────────────────────────────────────────
  // parsed_data is cleared, which is what stops the review screen re-hydrating
  // a draft that has already been posted (invoices do the same).
  stmts.push(c.env.DB.prepare(
    `UPDATE pos_imports
        SET status = 'Closed', parsed_data = '', committed_at = ?,
            mapped_net = ?, unmapped_net = ?, warning_count = ?, line_count = ?
      WHERE id = ? AND org_id IS ?`
  ).bind(now, round2(mappedNet), round2(unmappedNet), plan.warnings.length,
         lines.length, importId, org))

  await c.env.DB.batch(stmts)

  return c.json({
    ok: true, import_id: importId,
    lines_written: lines.length, skipped_duplicates: skipped,
    revenue: { net: round2(mappedNet + unmappedNet), by_month: byMonth },
    movements: plan.movements.length, bins_created: plan.bins_created,
    bins_negative: plan.bins_negative, collapsed: plan.collapsed,
    warnings: plan.warnings, notes: plan.notes,
    fell_through: plan.fell_through,
    unmapped_net: round2(unmappedNet),
  })
})

// Void a committed import: reverse its stock and drop its revenue.
//
// Invoices only have a money side to reverse; this has a stock side too, which
// is what stock_log.pos_import_id is for — it says exactly which movements this
// import made, so they can be undone without guessing.
app.post('/api/pos-imports/:id/void', async (c) => {
  const org = orgOf(c)
  const importId = c.req.param('id')
  const body = await c.req.json().catch(() => ({})) as { reason?: string }

  const row = await c.env.DB.prepare(
    `SELECT id, status, voided_at FROM pos_imports WHERE id = ? AND org_id IS ?`
  ).bind(importId, org).first<{ id: string; status: string; voided_at: string | null }>()
  if (!row) return c.json({ error: 'Import not found' }, 404)
  if (row.voided_at) return c.json({ error: 'That import is already voided.' }, 409)
  if (row.status !== 'Closed') return c.json({ error: 'Only a committed import can be voided.' }, 409)

  // Its own movements only. Reversal rows are written with an empty
  // pos_import_id precisely so a second void cannot reverse the reversal.
  const moves = await c.env.DB.prepare(
    `SELECT id, inventory_id, item_id, item_type, item_name, change
       FROM stock_log WHERE pos_import_id = ? AND org_id IS ? AND change != 0`
  ).bind(importId, org).all()

  const now = new Date().toISOString()
  const stmts: D1PreparedStatement[] = [
    c.env.DB.prepare(
      `UPDATE pos_imports SET voided_at = ?, void_reason = ? WHERE id = ? AND org_id IS ?`
    ).bind(now, String(body.reason || '').trim(), importId, org),
    c.env.DB.prepare(
      `UPDATE pos_sale_lines SET voided_at = ? WHERE import_id = ? AND org_id IS ?`
    ).bind(now, importId, org),
  ]

  for (const m of (moves.results || []) as any[]) {
    // change is negative for a deduction, so subtracting it puts the stock back.
    stmts.push(c.env.DB.prepare(
      `UPDATE inventory SET quantity = ROUND(quantity - ?, 6) WHERE id = ? AND org_id IS ?`
    ).bind(m.change, m.inventory_id, org))
    stmts.push(c.env.DB.prepare(
      `INSERT INTO stock_log
         (id, inventory_id, item_id, item_type, item_name, change, reason, reason_code,
          note, lot_number, moved_at, org_id, pos_import_id)
       VALUES (?, ?, ?, ?, ?, ?, 'Sales import voided', 'correction', ?, '', ?, ?, '')`
    ).bind(uid(), m.inventory_id, m.item_id, m.item_type, m.item_name, -m.change,
           `Reversal of sales import ${importId}`, now, org))
  }

  await c.env.DB.batch(stmts)
  return c.json({ ok: true, voided: true, movements_reversed: (moves.results || []).length })
})

// Restore a voided import: re-apply exactly what it originally did.
app.post('/api/pos-imports/:id/restore', async (c) => {
  const org = orgOf(c)
  const importId = c.req.param('id')

  const row = await c.env.DB.prepare(
    `SELECT id, voided_at FROM pos_imports WHERE id = ? AND org_id IS ?`
  ).bind(importId, org).first<{ id: string; voided_at: string | null }>()
  if (!row) return c.json({ error: 'Import not found' }, 404)
  if (!row.voided_at) return c.json({ error: 'That import is not voided.' }, 409)

  const moves = await c.env.DB.prepare(
    `SELECT inventory_id, item_id, item_type, item_name, change
       FROM stock_log WHERE pos_import_id = ? AND org_id IS ? AND change != 0`
  ).bind(importId, org).all()

  const now = new Date().toISOString()
  const stmts: D1PreparedStatement[] = [
    c.env.DB.prepare(
      `UPDATE pos_imports SET voided_at = NULL, void_reason = '' WHERE id = ? AND org_id IS ?`
    ).bind(importId, org),
    c.env.DB.prepare(
      `UPDATE pos_sale_lines SET voided_at = NULL WHERE import_id = ? AND org_id IS ?`
    ).bind(importId, org),
  ]

  for (const m of (moves.results || []) as any[]) {
    stmts.push(c.env.DB.prepare(
      `UPDATE inventory SET quantity = ROUND(quantity + ?, 6) WHERE id = ? AND org_id IS ?`
    ).bind(m.change, m.inventory_id, org))
    stmts.push(c.env.DB.prepare(
      `INSERT INTO stock_log
         (id, inventory_id, item_id, item_type, item_name, change, reason, reason_code,
          note, lot_number, moved_at, org_id, pos_import_id)
       VALUES (?, ?, ?, ?, ?, ?, 'Sales import restored', 'correction', ?, '', ?, ?, '')`
    ).bind(uid(), m.inventory_id, m.item_id, m.item_type, m.item_name, m.change,
           `Restore of sales import ${importId}`, now, org))
  }

  await c.env.DB.batch(stmts)
  return c.json({ ok: true, restored: true, movements_reapplied: (moves.results || []).length })
})

// A draft has produced nothing — no lines, no stock, no revenue — so it is the
// one thing here that is genuinely deletable. Committed imports void instead.
app.delete('/api/pos-imports/:id', async (c) => {
  const org = orgOf(c)
  const row = await c.env.DB.prepare(
    `SELECT id, status FROM pos_imports WHERE id = ? AND org_id IS ?`
  ).bind(c.req.param('id'), org).first<{ id: string; status: string }>()
  if (!row) return c.json({ error: 'Import not found' }, 404)
  if (row.status !== 'Action Required') {
    return c.json({ error: 'This import has already been committed. Void it instead.' }, 409)
  }
  await c.env.DB.prepare(`DELETE FROM pos_imports WHERE id = ? AND org_id IS ?`)
    .bind(row.id, org).run()
  return c.body(null, 204)
})

// POST /api/invoices/duplicate-check   Body: { invoice_number, vendor }
// → { duplicate: boolean, match: { id, vendor, invoice_number } | null }
// The upload page's duplicate block (invoice.js checkDuplicateInvoiceNumber).
// It used to block on the invoice number alone, so two suppliers who both
// number from #1001 collided and the second invoice could never be uploaded.
// Now a duplicate is the same number (exact, as before — voided invoices still
// count) AND the same supplier, where "same" is classifyNameMatch's 'auto' tier:
// near-identical names (Sysco / SYSCO, Chefs' Warehouse / Chefs Warehouse) and
// nothing looser — decided 2026-10-03, so two different suppliers are never
// confused. A blank supplier name on either side still blocks: without a name
// there's no telling them apart, and approving the same invoice twice doubles
// the spend.
app.post('/api/invoices/duplicate-check', async (c) => {
  const body = await c.req.json().catch(() => ({})) as { invoice_number?: string; vendor?: string }
  const number = String(body.invoice_number || '')
  const vendor = String(body.vendor || '').trim()
  if (!number.trim()) return c.json({ duplicate: false, match: null })

  const { results } = await c.env.DB.prepare(
    'SELECT id, vendor, invoice_number FROM invoices WHERE invoice_number = ? AND org_id IS ?',
  ).bind(number, orgOf(c)).all<{ id: string; vendor: string | null; invoice_number: string }>()

  const match = (results || []).find(r => {
    const theirs = String(r.vendor || '').trim()
    if (!vendor || !theirs) return true
    return classifyNameMatch(vendor, [{ id: r.id, name: theirs }]).decision === 'auto'
  })
  return c.json({ duplicate: !!match, match: match || null })
})

// POST /api/invoices/:id/void
// Soft-void a posted invoice: it's kept and restorable, but drops out of the
// active list and is excluded from P&L/spending. Standard for a financial doc —
// never hard-delete a posted invoice. (Drafts still use plain DELETE.)
app.post('/api/invoices/:id/void', async (c) => {
  const { id } = c.req.param()
  const body = await c.req.json().catch(() => ({})) as { reason?: string }
  const reason = (body.reason || '').trim()
  const org = orgOf(c)
  const inv = await c.env.DB.prepare('SELECT id FROM invoices WHERE id = ? AND org_id IS ?')
    .bind(id, org).first<{ id: string }>()
  if (!inv) return c.json({ error: 'Invoice not found' }, 404)
  const now = new Date().toISOString()
  await c.env.DB.batch([
    c.env.DB.prepare(
      "UPDATE invoices SET voided_at = datetime('now'), void_reason = ? WHERE id = ? AND org_id IS ?"
    ).bind(reason, id, org),
    // Reverse the money side: flag the purchase entries this invoice created so
    // they stop counting toward Latest Price / price-movers / costing.
    c.env.DB.prepare(
      "UPDATE product_entries SET voided_at = datetime('now') WHERE invoice_id = ? AND org_id IS ?"
    ).bind(id, org),
  ])
  return c.json({ id, voided_at: now, void_reason: reason })
})

// POST /api/invoices/:id/restore — un-void: back into the active list and P&L,
// and un-flag the purchase entries so cost history counts again.
app.post('/api/invoices/:id/restore', async (c) => {
  const { id } = c.req.param()
  const org = orgOf(c)
  await c.env.DB.batch([
    c.env.DB.prepare(
      "UPDATE invoices SET voided_at = NULL, void_reason = '' WHERE id = ? AND org_id IS ?"
    ).bind(id, org),
    c.env.DB.prepare(
      "UPDATE product_entries SET voided_at = NULL WHERE invoice_id = ? AND org_id IS ?"
    ).bind(id, org),
  ])
  return c.json({ id, voided_at: null, void_reason: '' })
})

// ─── File Upload (R2) ─────────────────────────────────────────
// POST /api/upload  → multipart/form-data: field "file"
// Returns: { key, url, name, size, type }
// R2 has no per-row ownership, so the owner is encoded in the key itself:
//   uploads/<orgSegment>/<uid>.<ext>
// Reads verify that segment against the caller. Keys written before accounts
// existed have no segment (uploads/<uid>.<ext>) and belong to the super-admin,
// which is correct — all of them are Simone's.
const SUPER_SEGMENT = '_super'

function orgSegment(org: string | null): string {
  return org || SUPER_SEGMENT
}

function orgFromKey(key: string): string | null {
  const parts = String(key || '').split('/')
  if (parts.length >= 3 && parts[0] === 'uploads') {
    return parts[1] === SUPER_SEGMENT ? null : parts[1]
  }
  return null   // legacy, pre-accounts key
}

app.post('/api/upload', async (c) => {
  const formData = await c.req.formData()
  const file = formData.get('file') as File | null
  if (!file) return c.json({ error: 'No file provided' }, 400)

  const ext = file.name.split('.').pop()?.toLowerCase() || 'bin'
  const key = `uploads/${orgSegment(orgOf(c))}/${uid()}.${ext}`

  await c.env.FILES.put(key, file.stream(), {
    httpMetadata: { contentType: file.type || 'application/octet-stream' },
    customMetadata: { originalName: file.name }
  })

  return c.json({
    key,
    name: file.name,
    size: file.size,
    type: file.type,
    url: `/api/files/${key}`
  })
})

// ─── File Download (R2) ───────────────────────────────────────
app.get('/api/files/:prefix{.+}', async (c) => {
  const key = c.req.param('prefix')

  // Ownership check BEFORE the fetch. An invoice photo is as sensitive as the
  // invoice row it belongs to — prices, volumes, suppliers are all legible on
  // it. 404 rather than 403 so the response doesn't confirm the key exists.
  if (orgFromKey(key) !== orgOf(c)) return c.json({ error: 'File not found' }, 404)

  const obj = await c.env.FILES.get(key)
  if (!obj) return c.json({ error: 'File not found' }, 404)

  const headers = new Headers()
  obj.writeHttpMetadata(headers)
  headers.set('etag', obj.httpEtag)
  const originalName = obj.customMetadata?.originalName
  if (originalName) {
    headers.set('Content-Disposition', `inline; filename="${originalName}"`)
  }
  return new Response(obj.body, { headers })
})

// ─── Your data: the invoice files, for Settings → Your data ──────────
// GET /api/export/invoice-files
// Every uploaded page of every invoice of this business, with its size, so the
// Settings box can offer one ZIP per month. The browser builds each ZIP itself
// from /api/files/…, which keeps its own ownership check, so nothing here sends
// file contents and the worker does no heavy work.
//
// The owner and managers only (and the operator while viewing as a customer).
// GET routes are otherwise open to every role, so this route checks for itself.
// A paused account can still use it: it is a GET.
app.get('/api/export/invoice-files', async (c) => {
  const me = c.get('user') as SessionUser
  if (teamRoleOf(me.role) === 'kitchen') return permissionRefused(c, null)
  const org = orgOf(c)

  // json_extract, not the whole parsed_data: that column holds the AI's full
  // reading and would make this answer far too large. A multi-page invoice lists
  // its pages' file keys in parsed_data.pages (pages[0] is the first upload).
  const rows = await c.env.DB.prepare(
    `SELECT id, invoice_date, upload_date, created_at, vendor, invoice_number, voided_at, file_key,
            CASE WHEN json_valid(parsed_data) THEN json_extract(parsed_data, '$.pages') END AS pages_json
       FROM invoices WHERE org_id IS ?
      ORDER BY invoice_date DESC, created_at DESC`
  ).bind(org).all<{
    id: string; invoice_date: string | null; upload_date: string | null; created_at: string | null
    vendor: string | null; invoice_number: string | null; voided_at: string | null
    file_key: string | null; pages_json: string | null
  }>()

  // Sizes from one listing of this business's own folder (1,000 keys a call).
  const sizes = new Map<string, number>()
  const prefix = `uploads/${orgSegment(org)}/`
  let cursor: string | undefined
  for (let i = 0; i < 200; i++) {
    const listed = await c.env.FILES.list({ prefix, cursor })
    for (const o of listed.objects) sizes.set(o.key, o.size)
    if (!listed.truncated) break
    cursor = listed.cursor
  }

  const invoices = []
  for (const r of rows.results || []) {
    let pages: string[] = []
    try {
      const p = r.pages_json ? JSON.parse(r.pages_json) : null
      if (Array.isArray(p)) pages = p.filter((k: unknown) => typeof k === 'string' && k)
    } catch (_) { pages = [] }
    // The first upload is never left out, even if a page list forgot it.
    if (r.file_key && !pages.includes(r.file_key)) pages.unshift(r.file_key)
    // Only this business's own files: the same rule /api/files applies.
    const files = [...new Set(pages)]
      .filter(k => orgFromKey(k) === org)
      .map(k => ({ key: k, size: sizes.has(k) ? sizes.get(k)! : null }))
    if (!files.length) continue
    invoices.push({
      id: r.id, invoice_date: r.invoice_date, upload_date: r.upload_date, created_at: r.created_at,
      vendor: r.vendor, invoice_number: r.invoice_number, voided: !!r.voided_at, files,
    })
  }

  // The business's name, for the downloaded files' names. The operator viewing
  // as a customer has no org_name of their own.
  let orgName = me.org_name
  if (me.role === 'super_admin' && org) {
    const o = await c.env.DB.prepare('SELECT id, name FROM organizations WHERE id = ?')
      .bind(org).first<{ id: string; name: string }>()
    orgName = o?.name || null
  }
  return c.json({ org_name: orgName || '', invoices })
})

// ─── Invoice lines: bulk replace all lines for one invoice ──────
// POST /api/invoice-lines/:invoice_id/replace
// Body: { lines: [...], tax_pst, tax_gst, delivery, credit, other_cost, other_desc }
// Deletes all existing lines for the invoice, inserts the new set,
// and updates the extra cost fields on the invoices row.
app.post('/api/invoice-lines/:invoice_id/replace', async (c) => {
  const invoiceId = c.req.param('invoice_id')
  const body = await c.req.json() as {
    lines: Record<string, unknown>[]
    tax_pst?: number; tax_gst?: number; delivery?: number; deposit?: number
    credit?: number; other_cost?: number; other_desc?: string
  }

  const org = orgOf(c)
  // Confirm the invoice belongs to this business before touching its lines —
  // otherwise the delete-then-insert below would rewrite someone else's invoice.
  const owner = await c.env.DB.prepare(
    'SELECT id, status FROM invoices WHERE id = ? AND org_id IS ?'
  ).bind(invoiceId, org).first<{ id: string; status: string | null }>()
  if (!owner) return c.json({ error: 'Invoice not found' }, 404)
  // Changing a saved invoice's lines is approving them (team roles, 0067).
  if (owner.status === 'Closed' && lacksPermission(c, 'invoice_approve')) return permissionRefused(c, 'invoice_approve')

  // Each line may carry the id of the product it is filed under (migration 0054).
  // This route deletes and re-inserts every line, so an edit that didn't send
  // the id back would silently unlink the whole invoice — the editor round-trips
  // it. Only ids of this business's own products are kept; anything else is
  // stored as NULL, which falls back to the name match.
  const wantedIds = [...new Set((body.lines || [])
    .map(l => String(l.generic_product_id || '').trim()).filter(Boolean))]
  const ownIds = new Set<string>()
  // Chunked for the same reason as the sales import: an invoice with a hundred
  // linked lines would otherwise be one statement with too many bound values.
  for (let i = 0; i < wantedIds.length; i += D1_IN_CHUNK) {
    const chunk = wantedIds.slice(i, i + D1_IN_CHUNK)
    const found = await c.env.DB.prepare(
      `SELECT id FROM generic_products WHERE id IN (${chunk.map(() => '?').join(',')}) AND org_id IS ?`
    ).bind(...chunk, org).all<{ id: string }>()
    for (const r of (found.results ?? [])) ownIds.add(r.id)
  }

  // Delete existing lines
  await c.env.DB.prepare('DELETE FROM invoice_lines WHERE invoice_id = ? AND org_id IS ?').bind(invoiceId, org).run()

  // Insert new lines. Their ids come back in order, so Confirm & Save can tell
  // the product import which line each purchase belongs to.
  const lineIds: string[] = []
  for (const line of (body.lines || [])) {
    const id = uid()
    const qty   = parseFloat(line.qty   as string) || 0
    const price = parseFloat(line.price as string) || 0
    const productId = String(line.generic_product_id || '').trim()
    await c.env.DB.prepare(
      `INSERT INTO invoice_lines (id, invoice_id, product_name, vendor_item, category, item_code, packaging, price, qty, line_total, generic_product_id, org_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      id, invoiceId,
      (line.product_name as string) || '',
      (line.vendor_item  as string) || '',
      (line.category     as string) || '',
      (line.item_code    as string) || '',
      (line.packaging    as string) || '',
      price, qty,
      parseFloat(line.line_total as string) || (price * qty),
      ownIds.has(productId) ? productId : null,
      org
    ).run()
    lineIds.push(id)
  }

  // Update extra cost fields on invoice
  await c.env.DB.prepare(
    `UPDATE invoices SET tax_pst=?, tax_gst=?, delivery=?, fuel_surcharge=0, deposit=?, credit=?, other_cost=?, other_desc=? WHERE id=? AND org_id IS ?`
  ).bind(
    body.tax_pst    ?? 0,
    body.tax_gst    ?? 0,
    body.delivery   ?? 0,
    body.deposit    ?? 0,
    body.credit     ?? 0,
    body.other_cost ?? 0,
    body.other_desc ?? '',
    invoiceId,
    org
  ).run()

  return c.json({ saved: (body.lines || []).length, line_ids: lineIds })
})

// ─── Vendor Fee Templates ──────────────────────────────────────
// GET  /api/vendor-fee-template?vendor=NAME  — fetch template for a vendor
// POST /api/vendor-fee-template              — upsert template for a vendor

app.get('/api/vendor-fee-template', async (c) => {
  const vendor = (c.req.query('vendor') || '').trim()
  if (!vendor) return c.json({ error: 'vendor required' }, 400)
  const row = await c.env.DB.prepare(
    `SELECT * FROM vendor_fee_templates WHERE LOWER(TRIM(vendor_name)) = LOWER(TRIM(?)) AND org_id IS ?`
  ).bind(vendor, orgOf(c)).first()
  if (!row) return c.json({ found: false })
  return c.json({ found: true, template: row })
})

app.post('/api/vendor-fee-template', async (c) => {
  const body = await c.req.json() as {
    vendor_name: string
    delivery?: number; fuel_surcharge?: number
    tax_gst?: number; tax_pst?: number
    other_cost?: number; other_desc?: string
    use_percent?: number; notes?: string
  }
  if (!body.vendor_name?.trim()) return c.json({ error: 'vendor_name required' }, 400)

  const org = orgOf(c)
  // Per business: two restaurants can both buy from "Sysco" and keep their own
  // fee template for it.
  const existing = await c.env.DB.prepare(
    `SELECT id FROM vendor_fee_templates WHERE LOWER(TRIM(vendor_name)) = LOWER(TRIM(?)) AND org_id IS ?`
  ).bind(body.vendor_name.trim(), org).first<{ id: string }>()

  const now = new Date().toISOString()
  if (existing) {
    await c.env.DB.prepare(
      `UPDATE vendor_fee_templates SET
         delivery=?, fuel_surcharge=?, tax_gst=?, tax_pst=?,
         other_cost=?, other_desc=?, use_percent=?, notes=?, updated_at=?
       WHERE id=? AND org_id IS ?`
    ).bind(
      body.delivery       ?? 0,
      body.fuel_surcharge ?? 0,
      body.tax_gst        ?? 0,
      body.tax_pst        ?? 0,
      body.other_cost     ?? 0,
      body.other_desc     ?? '',
      body.use_percent    ?? 0,
      body.notes          ?? '',
      now,
      existing.id,
      org
    ).run()
    return c.json({ saved: true, id: existing.id, created: false })
  } else {
    const id = uid()
    await c.env.DB.prepare(
      `INSERT INTO vendor_fee_templates
         (id, vendor_name, delivery, fuel_surcharge, tax_gst, tax_pst,
          other_cost, other_desc, use_percent, notes, updated_at, org_id)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
    ).bind(
      id, body.vendor_name.trim(),
      body.delivery       ?? 0,
      body.fuel_surcharge ?? 0,
      body.tax_gst        ?? 0,
      body.tax_pst        ?? 0,
      body.other_cost     ?? 0,
      body.other_desc     ?? '',
      body.use_percent    ?? 0,
      body.notes          ?? '',
      now,
      org
    ).run()
    return c.json({ saved: true, id, created: true })
  }
})

// ─── Ensure invoice record exists for a file attachment ────────
// POST /api/ensure-invoice
// Body: { file_key, file_name, vendor?, invoice_number?, invoice_date?, total?,
//         tax_gst?, tax_pst?, delivery?, credit?, other_cost?, other_desc? }
// If an invoice with this file_key already exists, returns it.
// Otherwise creates a new "Manual Entry" invoice record (migration 0059 renamed
// it from "In Processing", so that word is free for the operator-check state).
app.post('/api/ensure-invoice', async (c) => {
  const body = await c.req.json() as {
    file_key: string; file_name?: string
    vendor?: string; invoice_number?: string
    invoice_date?: string; total?: number
    tax_gst?: number; tax_pst?: number; delivery?: number; deposit?: number
    credit?: number; other_cost?: number; other_desc?: string
  }
  if (!body.file_key) return c.json({ error: 'file_key required' }, 400)

  const today = new Date().toISOString().slice(0, 10)

  // Check if invoice already exists for this file_key
  const org = orgOf(c)
  const existing = await c.env.DB.prepare(
    `SELECT id FROM invoices WHERE file_key = ? AND org_id IS ?`
  ).bind(body.file_key, org).first<{ id: string }>()

  if (existing) {
    return c.json({ id: existing.id, created: false })
  }

  // Create new invoice record (including extra cost fields)
  const invoiceId = uid()
  await c.env.DB.prepare(
    `INSERT INTO invoices (id, vendor, invoice_number, invoice_date, upload_date, total,
       status, payment_account, file_name, file_key, file_url, notes,
       tax_gst, tax_pst, delivery, fuel_surcharge, deposit, credit, other_cost, other_desc,
       org_id)
     VALUES (?, ?, ?, ?, ?, ?, 'Manual Entry', 'A/P', ?, ?, ?, '',
             ?, ?, ?, 0, ?, ?, ?, ?, ?)`
  ).bind(
    invoiceId,
    body.vendor         || '',
    body.invoice_number || '',
    body.invoice_date   || today,
    today,
    body.total          ?? 0,
    body.file_name      || '',
    body.file_key,
    `/api/files/${body.file_key}`,
    body.tax_gst    ?? 0,
    body.tax_pst    ?? 0,
    body.delivery   ?? 0,
    body.deposit    ?? 0,
    body.credit     ?? 0,
    body.other_cost ?? 0,
    body.other_desc || '',
    org
  ).run()

  return c.json({ id: invoiceId, created: true })
})


// POST /api/suppliers/match
// Classify a candidate vendor name against existing suppliers.
// Body: { name }  →  { decision: 'auto'|'suggest'|'none', match: {id,name}|null, score }
// Used by the invoice review modal to auto-correct or suggest a supplier name.
app.post('/api/suppliers/match', async (c) => {
  const body = await c.req.json() as { name?: string }
  const name = (body.name || '').trim()
  if (!name) return c.json({ decision: 'none', match: null, score: 0 })

  // Exact (case/space-insensitive) match short-circuits — nothing to correct.
  const org = orgOf(c)
  const exact = await c.env.DB.prepare(
    `SELECT id, name FROM suppliers WHERE LOWER(TRIM(name)) = LOWER(TRIM(?)) AND org_id IS ?`
  ).bind(name, org).first<{ id: string; name: string }>()
  if (exact) return c.json({ decision: 'exact', match: exact, score: 1 })

  // Fuzzy matching must only consider THIS business's suppliers, or an invoice
  // could be auto-corrected to a vendor name belonging to another restaurant.
  const all = await c.env.DB.prepare(`SELECT id, name FROM suppliers WHERE org_id IS ?`)
    .bind(org).all<{ id: string; name: string }>()
  return c.json(classifyNameMatch(name, all.results || []))
})

// POST /api/products/match
// Batch-classify candidate product names against this org's existing
// generic_products — the invoice review modal's "did you mean X?" for
// near-duplicate names ("Granulated Sugar" parsed off one invoice vs an
// existing "Sugar" from another), same idea as /api/suppliers/match but for
// products and batched since a review screen has many lines at once.
// Body: { names: string[] } → { results: { [name]: { decision, match, score } } }
// A name already resolving exactly is reported 'none' — nothing to suggest,
// the existing exact-match path in bulk/upsert-products will find it anyway.
app.post('/api/products/match', async (c) => {
  const body = await c.req.json() as { names?: string[]; vendor_name?: string }
  const names = [...new Set((Array.isArray(body.names) ? body.names : []).map(n => (n || '').trim()).filter(Boolean))]
  if (!names.length) return c.json({ results: {} })

  const org = orgOf(c)
  const all = await c.env.DB.prepare(
    `SELECT id, name FROM generic_products WHERE deleted_at IS NULL AND org_id IS ?`
  ).bind(org).all<{ id: string; name: string }>()
  const products = all.results || []

  // The supplier this invoice is from, found the way the import finds it (exact
  // name, else a near-identical one) but never created here: this route only reads.
  const vendorName = (body.vendor_name || '').trim()
  let supplierId = ''
  if (vendorName) {
    let sup = await c.env.DB.prepare(
      `SELECT id, name FROM suppliers WHERE LOWER(TRIM(name)) = LOWER(TRIM(?)) AND org_id IS ?`
    ).bind(vendorName, org).first<{ id: string; name: string }>()
    if (!sup) {
      const allSup = await c.env.DB.prepare(`SELECT id, name FROM suppliers WHERE org_id IS ?`)
        .bind(org).all<{ id: string; name: string }>()
      const m = classifyNameMatch(vendorName, allSup.results || [])
      if (m.decision === 'auto' && m.match) sup = m.match
    }
    if (sup) supplierId = sup.id
  }

  const results: Record<string, any> = {}
  for (const name of names) {
    const exact = products.find(p => p.name.trim().toLowerCase() === name.toLowerCase())
    if (exact) { results[name] = { decision: 'none', match: null, score: 1 }; continue }
    // A wording the customer already answered for. The import files it under
    // that product by itself (see /api/bulk/upsert-products, step 1b), so asking
    // "Same as…?" again was a question whose answer nothing read. Say where it
    // goes instead. SAME TWO LOOKUPS, SAME ORDER as the import — this supplier's
    // wording first, then one remembered for every supplier — keep them in step.
    const remembered = await rememberedProductFor(c.env.DB, org, name, supplierId)
    results[name] = remembered
      ? { decision: 'remembered', match: remembered, score: 1 }
      : classifyProductNameMatch(name, products)
  }
  return c.json({ results })
})

// The product a supplier's wording was remembered as, or null. Read only.
async function rememberedProductFor(
  db: D1Database, org: string | null, name: string, supplierId: string
): Promise<{ id: string; name: string } | null> {
  if (supplierId) {
    const scoped = await db.prepare(
      `SELECT pa.generic_product_id AS id, gp.name AS name FROM product_aliases pa
       JOIN generic_products gp ON gp.id = pa.generic_product_id
       WHERE LOWER(TRIM(pa.alias_name)) = LOWER(TRIM(?))
         AND pa.supplier_id = ?
         AND gp.deleted_at IS NULL
         AND pa.org_id IS ? AND gp.org_id IS ?`
    ).bind(name, supplierId, org, org).first<{ id: string; name: string }>()
    if (scoped) return scoped
  }
  const global = await db.prepare(
    `SELECT pa.generic_product_id AS id, gp.name AS name FROM product_aliases pa
     JOIN generic_products gp ON gp.id = pa.generic_product_id
     WHERE LOWER(TRIM(pa.alias_name)) = LOWER(TRIM(?))
       AND pa.supplier_id IS NULL
       AND gp.deleted_at IS NULL
       AND pa.org_id IS ? AND gp.org_id IS ?`
  ).bind(name, org, org).first<{ id: string; name: string }>()
  return global || null
}

// PUT /api/suppliers/:id
// Update a supplier and, when the name changes, cascade it to every place the
// name is denormalized so the rename shows up everywhere:
//   product_entries.supplier_name, invoices.vendor,
//   product_mappings.vendor_name, vendor_fee_templates.vendor_name
app.put('/api/suppliers/:id', async (c) => {
  const { id } = c.req.param()
  const body = await c.req.json() as { name?: string; contact?: string; email?: string; notes?: string }
  const newName = (body.name || '').trim()
  if (!newName) return c.json({ error: 'name required' }, 400)

  const org = orgOf(c)
  const current = await c.env.DB.prepare('SELECT name FROM suppliers WHERE id = ? AND org_id IS ?')
    .bind(id, org).first<{ name: string }>()
  if (!current) return c.json({ error: 'Supplier not found' }, 404)
  const oldName = current.name

  const updateRow = c.env.DB.prepare(
    'UPDATE suppliers SET name = ?, contact = ?, email = ?, notes = ? WHERE id = ? AND org_id IS ?'
  ).bind(newName, body.contact ?? '', body.email ?? '', body.notes ?? '', id, org)

  // Cascade only when the name actually changed (ignoring case/space)
  if (oldName.trim().toLowerCase() === newName.toLowerCase()) {
    await updateRow.run()
  } else {
    // vendor_fee_templates.vendor_name is UNIQUE within a business (0066) —
    // renaming into one this business already has would violate it, so drop
    // the old row in that case.
    const clashTmpl = await c.env.DB.prepare(
      'SELECT id FROM vendor_fee_templates WHERE LOWER(TRIM(vendor_name)) = LOWER(TRIM(?)) AND org_id IS ?'
    ).bind(newName, org).first<{ id: string }>()

    // One batch (one transaction), so a rename can't stop half-way with the
    // supplier renamed and its invoices or fees still under the old name.
    await c.env.DB.batch([
      updateRow,
      // Name-matched, so org-scoped: renaming your "Sysco" must not rewrite
      // another restaurant's invoices and purchase history.
      c.env.DB.prepare(
        'UPDATE product_entries SET supplier_name = ? WHERE (supplier_id = ? OR LOWER(TRIM(supplier_name)) = LOWER(TRIM(?))) AND org_id IS ?'
      ).bind(newName, id, oldName, org),
      c.env.DB.prepare(
        'UPDATE invoices SET vendor = ? WHERE LOWER(TRIM(vendor)) = LOWER(TRIM(?)) AND org_id IS ?'
      ).bind(newName, oldName, org),
      c.env.DB.prepare(
        'UPDATE product_mappings SET vendor_name = ? WHERE LOWER(TRIM(vendor_name)) = LOWER(TRIM(?)) AND org_id IS ?'
      ).bind(newName, oldName, org),
      clashTmpl
        ? c.env.DB.prepare(
            'DELETE FROM vendor_fee_templates WHERE LOWER(TRIM(vendor_name)) = LOWER(TRIM(?)) AND org_id IS ?'
          ).bind(oldName, org)
        : c.env.DB.prepare(
            'UPDATE vendor_fee_templates SET vendor_name = ? WHERE LOWER(TRIM(vendor_name)) = LOWER(TRIM(?)) AND org_id IS ?'
          ).bind(newName, oldName, org),
    ])
  }

  return c.json({ id, name: newName, contact: body.contact ?? '', email: body.email ?? '', notes: body.notes ?? '' })
})

// POST /api/bulk/upsert-products
// Smart upsert: find-or-create supplier by name, find-or-create generic_product by name,
// then ALWAYS create a new product_entry (each purchase is its own record).
// Body: {
//   vendor_name?: string,           // invoice vendor — supplier will be auto-created if new
//   products: [{ name, brand, sku, pack_size, cost, expiry_date, invoice_ref, category }]
// }
// Returns: { saved, created_generics, reused_generics, supplier_id, supplier_name, supplier_created }
app.post('/api/bulk/upsert-products', async (c) => {
  const body = await c.req.json() as {
    vendor_name?: string
    products: Record<string, unknown>[]
  }
  if (!Array.isArray(body.products)) return c.json({ error: 'products array required' }, 400)

  // ── Guard: reject unit-less / unrecognised pack sizes before writing ──
  // A pack size with no unit of measure ("2" instead of "2 kg") would be
  // silently stored as "each" with a meaningless cost_per_unit, breaking Price
  // Movers, recipe costing and FIFO. A unit that isn't in the org's master list
  // ("1 ct") is the same failure wearing a disguise — it stores a token nothing
  // downstream can convert or compare. Fail fast, name the offenders, and write
  // nothing — the invoice review UI blocks both, so this is defense-in-depth.
  const knownUnits = await loadKnownUnits(c.env.DB, orgOf(c))
  const unitless: string[] = []
  const unknownUnits: Array<{ name: string; unit: string }> = []
  for (const p of body.products) {
    const name = String(p.name || '').trim()
    if (!name) continue
    const packSize = String(p.pack_size || '')
    if (!packSizeHasUnit(packSize)) unitless.push(name)
    else if (!packSizeUnitIsKnown(packSize, knownUnits)) {
      unknownUnits.push({ name, unit: parsePackSize(packSize).packUnit })
    }
  }
  if (unitless.length || unknownUnits.length) {
    const parts: string[] = []
    if (unitless.length) {
      parts.push(
        `Missing a unit of measure: ${unitless.join(', ')}. `
        + `Set a unit (e.g. kg, L, each) before saving.`
      )
    }
    if (unknownUnits.length) {
      parts.push(
        `Unrecognised unit of measure: `
        + `${unknownUnits.map(u => `${u.name} ("${u.unit}")`).join(', ')}. `
        + `Pick a unit from the list, or add it via Manage Units first.`
      )
    }
    return c.json({
      error: parts.join(' '),
      unitless,
      unknown_units: unknownUnits,
    }, 400)
  }

  // ── Step 0: Find-or-create the supplier ──────────────────────
  let supplierId   = ''
  let supplierName = ''
  let supplierCreated = false

  const org = orgOf(c)
  const vendorName = (body.vendor_name || '').trim()
  if (vendorName) {
    let existingSupplier = await c.env.DB.prepare(
      `SELECT id, name FROM suppliers WHERE LOWER(TRIM(name)) = LOWER(TRIM(?)) AND org_id IS ?`
    ).bind(vendorName, org).first<{ id: string; name: string }>()

    // No exact match: fuzzy-match against existing suppliers and reuse one for
    // near-identical names (auto tier) so a punctuation/typo variation doesn't
    // spawn a duplicate. Looser "suggest"-tier matches are left to the review UI.
    if (!existingSupplier) {
      const all = await c.env.DB.prepare(`SELECT id, name FROM suppliers WHERE org_id IS ?`)
        .bind(org).all<{ id: string; name: string }>()
      const m = classifyNameMatch(vendorName, all.results || [])
      if (m.decision === 'auto' && m.match) existingSupplier = m.match
    }

    if (existingSupplier) {
      supplierId   = existingSupplier.id
      supplierName = existingSupplier.name
    } else {
      // Auto-create the supplier from the invoice vendor name
      supplierId   = uid()
      supplierName = vendorName
      await c.env.DB.prepare(
        `INSERT INTO suppliers (id, name, contact, email, notes, org_id) VALUES (?, ?, '', '', '', ?)`
      ).bind(supplierId, vendorName, org).run()
      supplierCreated = true
    }
  }

  let saved = 0, createdGenerics = 0, reusedGenerics = 0

  // Products created in THIS request whose category was guessed rather than
  // supplied. They get one batched AI pass after the loop; see
  // aiCategorizeProducts(). Collected instead of asked per-product so an invoice
  // introducing eight new items costs one call, not eight.
  const guessedCategories: Array<{ id: string; name: string }> = []

  for (const p of body.products) {
    const name = (p.name as string || '').trim()
    if (!name) continue

    // Split pack_size string into pack_qty + pack_unit, handling complex formats:
    //   "500g"        → 500, "g"
    //   "2 kg"        → 2, "kg"
    //   "12 LB"       → 12, "LB"
    //   "1 × 1.89L"   → 1.89, "L"    (multiplied: 1 × 1.89)
    //   "6 x 100OZ"   → 600, "OZ"   (multiplied: 6 × 100)
    //   "1/5 KG CS"   → 5, "KG"     (fraction notation: qty/size UNIT)
    //   "12 Each"     → 12, "Each"
    // Parsed up here rather than beside the entry insert below because a product
    // created on this line needs its stocking unit declared at creation time.
    const { packQty, packUnit } = parsePackSize((p.pack_size as string) || '')

    // 1. Find existing generic_product by name (case-insensitive, skip soft-deleted)
    // The product's OWN name comes back too: when a line matches via an alias,
    // the entry must be stored under the product's name, not the vendor's
    // wording — product_entries.generic_product_name is what Price Movers and
    // the product views display. The vendor's wording is kept in
    // vendor_item_name below, so nothing is lost.
    let existing = await c.env.DB.prepare(
      `SELECT id, name FROM generic_products WHERE LOWER(TRIM(name)) = LOWER(TRIM(?)) AND deleted_at IS NULL AND org_id IS ?`
    ).bind(name, org).first<{ id: string; name: string }>()

    // 1b. Not found by name — try the aliases, most specific rule first.
    //
    //   a) an alias registered for THIS supplier ("Grape Tomatoes" from
    //      Neptune means my Small Tomatoes), then
    //   b) a global alias (supplier_id IS NULL) — how every alias behaved
    //      before migration 0033, and what a merge still leaves behind.
    //
    // Supplier-specific wins so two vendors can use the same wording for
    // different items without one silently mislinking to the other.
    if (!existing && supplierId) {
      // Both sides of the join are filtered: an alias row and the product it
      // points at must belong to this business.
      const scoped = await c.env.DB.prepare(
        `SELECT pa.generic_product_id AS id, gp.name AS name FROM product_aliases pa
         JOIN generic_products gp ON gp.id = pa.generic_product_id
         WHERE LOWER(TRIM(pa.alias_name)) = LOWER(TRIM(?))
           AND pa.supplier_id = ?
           AND gp.deleted_at IS NULL
           AND pa.org_id IS ? AND gp.org_id IS ?`
      ).bind(name, supplierId, org, org).first<{ id: string; name: string }>()
      if (scoped) existing = scoped
    }
    if (!existing) {
      const aliasMatch = await c.env.DB.prepare(
        `SELECT pa.generic_product_id AS id, gp.name AS name FROM product_aliases pa
         JOIN generic_products gp ON gp.id = pa.generic_product_id
         WHERE LOWER(TRIM(pa.alias_name)) = LOWER(TRIM(?))
           AND pa.supplier_id IS NULL
           AND gp.deleted_at IS NULL
           AND pa.org_id IS ? AND gp.org_id IS ?`
      ).bind(name, org, org).first<{ id: string; name: string }>()
      if (aliasMatch) existing = aliasMatch
    }

    // The name this purchase is filed under: the matched product's own name, or
    // the invoice's wording when we're creating a new product from it.
    const canonicalName = existing?.name?.trim() || name

    let genericId: string
    if (existing) {
      genericId = existing.id
      reusedGenerics++
    } else {
      genericId = uid()
      // Treat the generic placeholders ('Other' now, 'Ingredients' legacy) as
      // "no real category given" and infer a specific one from the name instead.
      const providedCategory = (p.category as string || '').trim()
      const isPlaceholder = !providedCategory || providedCategory === 'Ingredients' || providedCategory === 'Other'
      const category = isPlaceholder ? inferCategory(name) : providedCategory
      await c.env.DB.prepare(
        `INSERT INTO generic_products (id, name, category, sub_unit_name, sub_unit_qty, base_unit, org_id)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        genericId,
        name,
        category,
        (p.sub_unit_name as string) || '',
        p.sub_unit_qty ?? null,
        stockUnitFor(packUnit),
        org
      ).run()
      createdGenerics++
      // Only when WE guessed. A category the user picked in the review screen is
      // an instruction, not a gap to fill, and the model does not get to
      // overrule it.
      if (isPlaceholder) guessedCategories.push({ id: genericId, name })
    }

    // 2. Always add a new product_entry for this purchase
    const entryId = uid()
    const today   = new Date().toISOString().slice(0, 10)
    const cost        = parseFloat(p.cost as string) || 0
    const qtyOrdered  = parseFloat(p.qty  as string) || 1
    const costPerUnit = unitCostFrom(cost, packQty, qtyOrdered)

    // Calculate days_left from expiry_date
    let daysLeftVal: number | null = null
    if (p.expiry_date) {
      const exp = new Date(p.expiry_date as string)
      const now = new Date(); now.setHours(0, 0, 0, 0)
      daysLeftVal = Math.floor((exp.getTime() - now.getTime()) / 86400000)
    }

    // Use supplier from batch vendor_name; fall back to per-row supplier fields if provided
    const rowSupplierId   = (p.supplier_id   as string) || supplierId
    const rowSupplierName = (p.supplier_name as string) || supplierName

    await c.env.DB.prepare(
      `INSERT INTO product_entries
         (id, generic_product_id, generic_product_name, supplier_id, supplier_name,
          vendor_item_name, brand, sku, pack_qty, pack_unit, cost, cost_per_unit,
          purchase_date, expiry_date, days_left, invoice_ref,
          invoice_id, invoice_file_key, invoice_file_name, qty_ordered, org_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      entryId, genericId, canonicalName,
      rowSupplierId, rowSupplierName,
      (p.vendor_item_name as string) || name,
      // Already sent by both save paths and, until migration 0049, dropped on
      // arrival: the quick upload posts the parsed `brand`, and the invoice
      // detail screen posts `l.category`, which holds the brand despite its
      // name. A LABEL on the purchase — never part of product identity, or
      // grouping interchangeable items (the point of the two-level model) would
      // start splitting them.
      (p.brand as string) || '',
      (p.sku as string) || '',
      packQty, packUnit,
      cost, costPerUnit,
      (p.invoice_date as string) || (p.purchase_date as string) || today,
      (p.expiry_date as string) || '',
      daysLeftVal,
      (p.invoice_ref as string) || '',
      (p.invoice_id as string) || '',
      (p.invoice_file_key as string) || '',
      (p.invoice_file_name as string) || '',
      qtyOrdered,
      org
    ).run()

    // Tie the invoice line to the product this purchase was just filed under
    // (migration 0054) — resolved above by name or supplier alias, which is
    // exactly the step where the line's wording and the product's name part
    // ways. Scoped to the line's own invoice and business, so a stray id can
    // only miss, never re-point someone else's line.
    const invoiceLineId = String(p.invoice_line_id || '').trim()
    const invoiceIdForLine = String(p.invoice_id || '').trim()
    if (invoiceLineId && invoiceIdForLine) {
      await c.env.DB.prepare(
        `UPDATE invoice_lines SET generic_product_id = ? WHERE id = ? AND invoice_id = ? AND org_id IS ?`
      ).bind(genericId, invoiceLineId, invoiceIdForLine, org).run()
    }

    saved++
  }

  // ── Categorise the new products, once, in one call ───────────
  // Deliberately after every write above: the products already exist with their
  // keyword category, so if this throws, times out, or the key is dead, the save
  // still succeeded and the only cost is a rougher category the user can edit.
  // The alternative — categorising before the insert — would let a failing
  // Anthropic call block a customer from saving an invoice.
  let aiCategorized = 0
  if (guessedCategories.length) {
    const picked = await aiCategorizeProducts(c.env, org, guessedCategories.map(g => g.name))
    const updates = guessedCategories
      .map(g => ({ g, cat: picked.get(g.name.toLowerCase()) }))
      .filter(u => !!u.cat)
      .map(u => c.env.DB.prepare(
        `UPDATE generic_products SET category = ? WHERE id = ? AND org_id IS ?`,
      ).bind(u.cat, u.g.id, org))
    if (updates.length) {
      await c.env.DB.batch(updates)
      aiCategorized = updates.length
    }
  }

  return c.json({
    saved,
    created_generics:  createdGenerics,
    reused_generics:   reusedGenerics,
    ai_categorized:    aiCategorized,
    supplier_id:       supplierId,
    supplier_name:     supplierName,
    supplier_created:  supplierCreated,
  })
})

// ─── Unit conversion (backend) ────────────────────────────────
// Suppliers invoice the same item in different units — one bills potatoes in
// kg, another in lb (see migration 0032). Anything that COMPARES prices across
// purchases has to express them in one unit first, or a supplier switch reads
// as a ~120% price move.
//
// NOTE: this mirrors invConvertQty()'s factor table in public/static/utils.js.
// The worker bundle can't import from public/ (it's served as static assets,
// not bundled), so the table exists twice by necessity. Keep them in sync.
const UNIT_FACTORS: Record<string, { dim: 'weight' | 'volume'; factor: number }> = {
  kg:  { dim: 'weight', factor: 1 },
  g:   { dim: 'weight', factor: 0.001 },
  lb:  { dim: 'weight', factor: 0.45359237 },
  lbs: { dim: 'weight', factor: 0.45359237 },
  oz:  { dim: 'weight', factor: 0.0283495231 },   // WEIGHT ounce; fluid ounce is 'fl oz'
  l:   { dim: 'volume', factor: 1 },
  ml:  { dim: 'volume', factor: 0.001 },
  'fl oz': { dim: 'volume', factor: 0.0295735296 },
  gal: { dim: 'volume', factor: 3.78541178 },
}

function unitInfo(u: string) {
  return UNIT_FACTORS[String(u || '').trim().toLowerCase()] || null
}
function sameUnitName(a: string, b: string) {
  return String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase()
}
function isEachUnit(u: string) {
  const s = String(u || '').trim().toLowerCase()
  return s === 'each' || s === 'ea' || s === 'unit'
}

// Convert a PER-UNIT COST between units ($1.50/lb → $3.31/kg).
// Returns null when the units aren't comparable — callers must then skip the
// comparison rather than treating the raw numbers as equivalent.
function convertUnitCost(
  cost: number, fromUnit: string, toUnit: string, avgWeightKg: number | null, sub: SubUnit | null = null
): number | null {
  if (!(cost > 0)) return null
  if (sameUnitName(fromUnit, toUnit)) return cost

  const from = unitInfo(fromUnit)
  const to   = unitInfo(toUnit)

  // $/each → $/weight, via the product's average weight per each.
  if (isEachUnit(fromUnit) && to && to.dim === 'weight') {
    if (!avgWeightKg || avgWeightKg <= 0) return null
    return (cost / avgWeightKg) * to.factor
  }
  // $/weight → $/each.
  if (from && from.dim === 'weight' && isEachUnit(toUnit)) {
    if (!avgWeightKg || avgWeightKg <= 0) return null
    return (cost / from.factor) * avgWeightKg
  }
  // Same dimension: $/to = $/from × (from per to).
  if (from && to && from.dim === to.dim) {
    return cost * (to.factor / from.factor)
  }
  const viaSub = subUnitFactor(fromUnit, toUnit, avgWeightKg, sub)
  if (viaSub && viaSub.factor !== undefined) return cost / viaSub.factor
  return null
}

// A product's sub-unit facts: the piece inside a pack ("can") and how many a
// pack holds. null when the product doesn't have both.
type SubUnit = { name: string; qty: number }
type SubUnitBridge = { factor: number; error?: undefined } | { factor?: undefined; error: string }
function subUnitOf(p: { sub_unit_name?: unknown; sub_unit_qty?: unknown } | null | undefined): SubUnit | null {
  const name = String(p?.sub_unit_name || '').trim()
  const qty  = Number(p?.sub_unit_qty) || 0
  return name && qty > 0 ? { name, qty } : null
}

// Pack ↔ piece ↔ weight, for a product bought by a pack the unit table can't
// measure (a case of 6 cans). The server-side twin of invSubUnitFactor() in
// public/static/utils.js — KEEP THE TWO IN SYNC, for the reason given on
// convertQty below. Three kinds of unit can be bridged: the sub-unit itself; a
// weight, through the weight of ONE sub-unit (avg_weight_per_unit, read the way
// costing reads it for these products); and a pack, which is ANY unit that is
// not a measure, not "each" and not the sub-unit — case, box and carton all
// mean "units per pack" pieces, by decision (2026-10-06).
// { factor } where qty_to = qty_from × factor; { error } when the bridge exists
// but the weight is missing; null when the rule does not apply. Only reached
// after the ordinary conversions have refused, so nothing that converted
// before changes.
function subUnitFactor(
  fromUnit: string, toUnit: string, avgWeightKg: number | null, sub: SubUnit | null = null
): SubUnitBridge | null {
  const n    = Number(sub?.qty) || 0
  const name = String(sub?.name || '').trim().toLowerCase()
  if (!sub || !name || n <= 0) return null
  const w = Number(avgWeightKg) || 0
  let needsWeight = false
  // How many sub-units one of each unit is; null = not a unit this rule covers.
  const [a, b] = [fromUnit, toUnit].map((u) => {
    const key = String(u || '').trim().toLowerCase()
    if (!key) return null
    if (key === name) return 1
    const info = unitInfo(key)
    if (info) {
      if (info.dim !== 'weight') return null
      needsWeight = true
      return w > 0 ? info.factor / w : 0
    }
    return isEachUnit(key) ? null : n
  })
  if (a === null || b === null) return null
  if (needsWeight && !(w > 0)) {
    return { error: `stocked in ${toUnit} but this movement is in ${fromUnit} — add the weight of one ${sub.name} on the product` }
  }
  return { factor: a / b }
}

// Convert a QUANTITY between units — the reciprocal of convertUnitCost above,
// and the server-side twin of invConvertQty in public/static/utils.js. KEEP THE
// TWO IN SYNC: same table, same each↔weight rules, same refusals. The worker
// bundle cannot import from public/, which is why this pair exists at all (the
// same reason UNIT_FACTORS is duplicated).
//
// Returns { qty } or { error }. It never guesses: a pair it cannot bridge is an
// error, because silently treating 250 g as 250 kg would wreck a stock figure
// in a way nobody would spot until a stock take months later.
function convertQty(
  qty: number, fromUnit: string, toUnit: string, avgWeightKg: number | null, sub: SubUnit | null = null
): { qty: number; error?: undefined } | { qty?: undefined; error: string } {
  if (sameUnitName(fromUnit, toUnit)) return { qty }

  const from = unitInfo(fromUnit)
  const to   = unitInfo(toUnit)

  // each → weight, via the product's average weight per each (stored in kg).
  if (isEachUnit(fromUnit) && to && to.dim === 'weight') {
    if (!avgWeightKg || avgWeightKg <= 0) {
      return { error: `stocked in ${toUnit} but the recipe calls for ${fromUnit} — set an Average Weight per Unit on the product` }
    }
    return { qty: (qty * avgWeightKg) / to.factor }
  }
  // weight → each.
  if (from && from.dim === 'weight' && isEachUnit(toUnit)) {
    if (!avgWeightKg || avgWeightKg <= 0) {
      return { error: `stocked in ${toUnit} but the recipe calls for ${fromUnit} — set an Average Weight per Unit on the product` }
    }
    return { qty: (qty * from.factor) / avgWeightKg }
  }
  // Same dimension (kg↔g, L↔ml, …).
  if (from && to && from.dim === to.dim) {
    return { qty: qty * (from.factor / to.factor) }
  }
  // A case of cans: pack ↔ piece ↔ weight, when the product has a sub-unit.
  const viaSub = subUnitFactor(fromUnit, toUnit, avgWeightKg, sub)
  if (viaSub) return viaSub.factor !== undefined ? { qty: qty * viaSub.factor } : { error: viaSub.error }
  // Weight↔volume is deliberately not bridged: it needs a density this app does
  // not hold, and a wrong density is worse than a refusal.
  return { error: `cannot convert ${fromUnit} to ${toUnit}` }
}

// ─── Sales explosion (backflush) ──────────────────────────────
// Given "this menu item sold N times", work out what comes off the shelf.
//
// The bill of materials is exactly two levels deep and cannot be deeper:
// finished_product_items may reference a recipe or a product, but recipe_items
// has no item_type column, so a recipe holds only products. The depth guard
// below is therefore unreachable today — it exists so that if recipe_items ever
// gains an item_type, the failure is a loud error and not an infinite loop.
//
// Everything it needs is passed in, and units are left as the BOM wrote them —
// binding a deduction to the unit its inventory bin is actually held in happens
// later, against the bins themselves. The one exception, and it is deliberate:
// a batched line spends down ctx.batchRemaining, so calls within one import are
// ordered and NOT independent. See takeFromBatch.

type Deduction = {
  item_id: string
  item_type: 'raw_material' | 'batch' | 'finished_product'
  item_name: string
  qty: number
  unit: string
}

type ExplodeCtx = {
  recipes:     Map<string, { id: string; name: string; servings: number; yield_unit: string; production_mode: string }>
  recipeItems: Map<string, { product_id: string; product_name: string; quantity: number; unit: string }[]>
  fpItems:     Map<string, { item_type: string; ref_id: string; ref_name: string; quantity: number; unit: string }[]>
  // MUTABLE. How much of each batch bin is still unspent as this import is
  // planned — see takeFromBatch. It has to be a running balance and not a
  // per-sale lookup of the same figure: a tub holding 6 kg against ten sales of
  // 1 kg would otherwise satisfy all ten from a tub that ran dry at the sixth.
  batchRemaining: Map<string, { qty: number; unit: string }>
  // Every inventory row for the org, read once here so planPosDepletion does not
  // read the same table a second time to bind its movements.
  invRows: any[]
}

type FellThrough = { item_name: string; from_bin: number; from_raw: number; unit: string }

// One entry per batched line, whether or not the tub covered it. Only the
// recipes that ran short are worth telling anyone about, but the covered lines
// have to be counted too or the "came out of stock" half of the message reads
// as zero — the tub does its work on the early sales and runs dry on the late
// ones, so the shortfall lines alone know nothing about what it did cover.
type ExplodeOut = { deductions: Deduction[]; errors: string[]; notes: string[]; batchSplit: FellThrough[] }

// Split one sale's demand for a batched recipe between the batch bin and the
// raw ingredients underneath it.
//
// THE RULE: take it from the tub if the tub has it, otherwise take the
// ingredients. This is what makes Produce Batch optional rather than mandatory,
// and it is arithmetically safe in both directions — an empty tub means nobody
// ever declared that production, which means its raw materials never left the
// shelf, so taking them now is the only entry that ISN'T double-counting.
//
// Before this, a `batched` recipe always deducted the tub whether or not the tub
// existed. Whoever forgot to press Produce Batch got a bin running further and
// further negative while their ingredients never moved at all — food cost
// reading better than reality, silently, which is the failure this whole file
// is written to avoid.
//
// Mutates ctx.batchRemaining: the amount taken here must not be available to the
// next sale in the same import.
function takeFromBatch(
  recipeId: string, want: number, wantUnit: string, ctx: ExplodeCtx
): { fromBin: number; shortfall: number; unit: string } {
  const bin = ctx.batchRemaining.get(recipeId)

  // No bin at all — nothing was ever produced into it. Everything falls through.
  if (!bin) return { fromBin: 0, shortfall: want, unit: wantUnit }

  const unit = bin.unit || wantUnit
  const conv = convertQty(want, wantUnit || unit, unit, null)
  if (conv.error) {
    // The two can't be compared, so they can't be split. Fall back to the
    // behaviour that predates this function — the whole line on the tub — rather
    // than guessing a split. Deducting raw materials on a bad comparison would
    // be the double-count this is meant to prevent.
    return { fromBin: want, shortfall: 0, unit: wantUnit }
  }

  const need    = conv.qty as number
  const avail   = Math.max(0, Number(bin.qty) || 0)
  const fromBin = Math.min(avail, need)
  bin.qty = round6(avail - fromBin)

  return { fromBin: round6(fromBin), shortfall: round6(need - fromBin), unit }
}

function round6(n: number) {
  return Math.round((Number(n) || 0) * 1e6) / 1e6
}

function explodeRecipe(
  recipeId: string, amount: number, amountUnit: string,
  ctx: ExplodeCtx, depth: number, out: ExplodeOut
) {
  if (depth > 1) { out.errors.push('Recipe nesting deeper than two levels is not supported.'); return }
  const r = ctx.recipes.get(recipeId)
  if (!r) { out.errors.push('A recipe used by this item no longer exists.'); return }

  const yieldUnit = r.yield_unit || 'kg'
  const servings  = Number(r.servings) || 1

  // Same arithmetic as Produce Batch, inverted: sell N portions, then produce N
  // portions, and stock is back where it started.
  const conv = convertQty(amount, amountUnit || yieldUnit, yieldUnit, null)
  if (conv.error) { out.errors.push(`${r.name}: ${conv.error}`); return }
  const scale = (conv.qty as number) / servings

  const lines = ctx.recipeItems.get(recipeId) || []
  if (!lines.length) { out.notes.push(`${r.name} has no ingredients, so nothing came off stock for it.`); return }

  for (const ri of lines) {
    const q = (Number(ri.quantity) || 0) * scale
    if (!(q > 0)) continue
    out.deductions.push({
      item_id: ri.product_id, item_type: 'raw_material',
      item_name: ri.product_name, qty: q, unit: ri.unit || '',
    })
  }
}

// A sale always resolves to a finished product. `explodeRecipe` below is still
// very much in use — it is how a finished product made of recipes reaches its
// raw materials — but a POS item can no longer point straight at a recipe.
function explodeSale(
  target: { type: string; id: string },
  soldQty: number, qtyPerSale: number, ctx: ExplodeCtx
): ExplodeOut {
  const out: ExplodeOut = { deductions: [], errors: [], notes: [], batchSplit: [] }
  const units = (Number(soldQty) || 0) * (Number(qtyPerSale) || 1)
  if (!(units > 0)) return out

  if (target.type === 'finished_product') {
    const lines = ctx.fpItems.get(target.id) || []
    if (!lines.length) { out.notes.push('That finished product has no ingredients listed.'); return out }

    for (const line of lines) {
      const lineQty = (Number(line.quantity) || 0) * units
      if (!(lineQty > 0)) continue

      if (line.item_type === 'recipe') {
        const r = ctx.recipes.get(line.ref_id)
        const mode = r ? (r.production_mode || 'on_demand') : 'on_demand'
        if (mode === 'ignore') {
          out.notes.push(`${line.ref_name} is set to never come off stock.`)
        } else if (mode === 'batched') {
          // THE ANTI-DOUBLE-COUNT BRANCH. This recipe is produced ahead into a
          // batch bin, so the sale consumes that bin first. Produce Batch is what
          // turns raw ingredients into it, and exploding a covered portion here
          // as well would count every tomato twice.
          //
          // Whatever the bin CANNOT cover was never declared as produced, so its
          // raw materials are still on the shelf and have to come off now. See
          // takeFromBatch.
          const take = takeFromBatch(line.ref_id, lineQty, line.unit || '', ctx)

          if (take.fromBin > 0) {
            out.deductions.push({
              item_id: line.ref_id, item_type: 'batch',
              item_name: line.ref_name, qty: take.fromBin, unit: take.unit,
            })
          }
          if (take.shortfall > 0) {
            explodeRecipe(line.ref_id, take.shortfall, take.unit, ctx, 1, out)
          }
          // Recorded on every batched line, covered or not — see the note on
          // ExplodeOut. Reported, never silent: to anyone watching, a batch bin
          // and its ingredients both moving looks exactly like double-counting,
          // and a commissary needs the shortfall as the signal that production
          // went unrecorded.
          out.batchSplit.push({
            item_name: line.ref_name, from_bin: take.fromBin,
            from_raw: take.shortfall, unit: take.unit,
          })
        } else {
          explodeRecipe(line.ref_id, lineQty, line.unit || '', ctx, 1, out)
        }
      } else {
        // 'product' in finished_product_items is 'raw_material' in inventory —
        // two different namespaces for item_type. Pack Run maps them the same way.
        out.deductions.push({
          item_id: line.ref_id, item_type: 'raw_material',
          item_name: line.ref_name, qty: lineQty, unit: line.unit || '',
        })
      }
    }
    return out
  }

  // Anything else (notably a legacy `recipe` target) deducts nothing. It is
  // reported rather than silently skipped, because a line that looks mapped and
  // moves no stock is the failure mode this whole screen exists to prevent.
  if (target.type) {
    out.errors.push('This item is linked to a recipe. Re-link it to a finished product.')
  }
  return out
}

// What a counted thing is MADE OF, in raw materials, all the way down.
//
// Deliberately NOT explodeSale. That one answers "where should this stock come
// from", so it respects production_mode and takes a batched recipe out of its
// bin instead of exploding it. This answers "what is physically inside this",
// which has exactly one answer however the kitchen chose to make it — a tub of
// sauce on the shelf is worth its tomatoes whether or not anyone ever pressed
// Produce Batch.
//
// Used to value stock-take counts. Counting a packed product AND the batch it
// was made from is not double counting: they are two different things sitting on
// two different shelves, and both are stock on hand.
function explodeToRawMaterials(
  itemType: string, itemId: string, qty: number, unit: string, ctx: ExplodeCtx
): Deduction[] {
  const out: ExplodeOut = { deductions: [], errors: [], notes: [], batchSplit: [] }
  if (!(qty > 0)) return []

  if (itemType === 'batch') {
    explodeRecipe(itemId, qty, unit || '', ctx, 1, out)
  } else if (itemType === 'finished_product') {
    // qty is a count of units, as it is for a sale.
    for (const line of (ctx.fpItems.get(itemId) || [])) {
      const lineQty = (Number(line.quantity) || 0) * qty
      if (!(lineQty > 0)) continue
      if (line.item_type === 'recipe') {
        explodeRecipe(line.ref_id, lineQty, line.unit || '', ctx, 1, out)
      } else {
        out.deductions.push({
          item_id: line.ref_id, item_type: 'raw_material',
          item_name: line.ref_name, qty: lineQty, unit: line.unit || '',
        })
      }
    }
  }

  // A recipe or product that has since been deleted simply contributes nothing;
  // explodeRecipe records that in out.errors, which a valuation has no way to
  // show. Undervaluing one line beats failing a whole P&L.
  return out.deductions.filter(d => d.item_type === 'raw_material')
}

// Load every recipe, recipe line, finished-product line and inventory bin for
// one org, keyed for explodeSale. One read for the whole import rather than per
// sale line.
async function buildExplodeCtx(db: D1Database, org: string | null): Promise<ExplodeCtx> {
  const [recipeRows, recipeItemRows, fpItemRows, invRowsRes] = await Promise.all([
    db.prepare(`SELECT id, name, servings, yield_unit, production_mode FROM recipes WHERE org_id IS ?`).bind(org).all(),
    db.prepare(`SELECT recipe_id, product_id, product_name, quantity, unit FROM recipe_items WHERE org_id IS ?`).bind(org).all(),
    db.prepare(`SELECT finished_product_id, item_type, ref_id, ref_name, quantity, unit FROM finished_product_items WHERE org_id IS ?`).bind(org).all(),
    db.prepare(`SELECT id, item_id, item_type, item_name, quantity, unit, category FROM inventory WHERE org_id IS ?`).bind(org).all(),
  ])

  const recipes = new Map<string, any>()
  for (const r of (recipeRows.results || []) as any[]) recipes.set(r.id, r)

  const recipeItems = new Map<string, any[]>()
  for (const ri of (recipeItemRows.results || []) as any[]) {
    if (!recipeItems.has(ri.recipe_id)) recipeItems.set(ri.recipe_id, [])
    recipeItems.get(ri.recipe_id)!.push(ri)
  }

  const fpItems = new Map<string, any[]>()
  for (const fi of (fpItemRows.results || []) as any[]) {
    if (!fpItems.has(fi.finished_product_id)) fpItems.set(fi.finished_product_id, [])
    fpItems.get(fi.finished_product_id)!.push(fi)
  }

  // Opening balance of every batch bin, which takeFromBatch then spends down as
  // the import is planned. First match wins, as findInvRow does.
  const invRows = (invRowsRes.results || []) as any[]
  const batchRemaining = new Map<string, { qty: number; unit: string }>()
  for (const r of invRows) {
    if (r.item_type !== 'batch' || batchRemaining.has(r.item_id)) continue
    batchRemaining.set(r.item_id, { qty: Number(r.quantity) || 0, unit: r.unit || '' })
  }

  return { recipes, recipeItems, fpItems, batchRemaining, invRows }
}

// ─── Product combine helpers (shared by Merge and Group) ──────
// Combine one product's data into another: re-link purchase history, pool
// inventory, re-link recipes, cascade the surviving name to every denormalized
// copy, then soft-delete the absorbed product. Extracted so Merge (duplicates)
// and Group (interchangeable items) stay identical under the hood — including
// the full name cascade.
// `org` is threaded through rather than filtered at the call site: every
// statement below matches on id OR name, so an unscoped one would rewrite
// another business's history.
// `aliasName` (Group only) is the absorbed product's name, remembered so future
// invoices using that wording route into the survivor. It is written inside the
// same transaction as the merge, so an absorbed product can never end up live
// history-less AND un-aliased.
// A merge that cannot be done safely. Routes answer 409 with the message.
class MergeRefused extends Error {}

// What an absorbed product's stock is worth in the survivor's unit.
// Merging used to add the two bins' bare numbers: 10 lb of mozzarella merged
// into a bin counted in kg became 10 kg (found 2026-10-06 — 5.46 kg of stock
// that did not exist). It is now converted, with whichever product's facts
// bridge the two units (can weight, cans per case); and when nothing bridges
// them the merge is refused rather than guessed, because a wrong shelf number
// surfaces weeks later as a count nobody can explain. An empty bin merges
// freely — there is nothing to convert.
async function mergedStockIn(
  db: D1Database, merged: { id: string; name: string }, surviving: { id: string; name: string },
  mergedInv: { quantity: number; unit: string | null }, survivingUnit: string | null, org: string | null,
): Promise<{ qty: number; error?: undefined } | { qty?: undefined; error: string }> {
  const qty = Number(mergedInv.quantity) || 0
  const from = String(mergedInv.unit || '').trim(), to = String(survivingUnit || '').trim()
  if (qty === 0 || !from || !to || sameUnitName(from, to)) return { qty }
  const facts = await db.prepare(
    `SELECT id, avg_weight_per_unit, sub_unit_name, sub_unit_qty FROM generic_products WHERE id IN (?, ?) AND org_id IS ?`,
  ).bind(surviving.id, merged.id, org).all<{ id: string; avg_weight_per_unit: number | null; sub_unit_name: string | null; sub_unit_qty: number | null }>()
  const rows = facts.results ?? []
  for (const id of [surviving.id, merged.id]) {            // the survivor's facts first: they are the ones that stay
    const f = rows.find(r => r.id === id)
    const conv = convertQty(qty, from, to, f?.avg_weight_per_unit != null ? Number(f.avg_weight_per_unit) : null, subUnitOf(f))
    if (conv.qty !== undefined) return { qty: Math.round(conv.qty * 1e6) / 1e6 }
  }
  return {
    error: `"${merged.name}" is counted in ${from} and "${surviving.name}" in ${to}, and the app can't turn one into the other. ` +
           `Change the stocking unit of one of them so they match, then merge again.`,
  }
}

async function mergeInto(
  db: D1Database,
  merged: { id: string; name: string },
  surviving: { id: string; name: string },
  org: string | null,
  aliasName?: string | null
) {
  // Reads first, then every write in ONE db.batch(), which D1 runs as a single
  // transaction: a merge either lands in full or not at all. This used to be
  // five separate awaits, and when one failed the earlier ones had already
  // committed — the purchase history moved to the survivor while the absorbed
  // product stayed live, empty and un-aliased, with the user shown only a 500.
  const mergedInv = await db.prepare('SELECT id, quantity, unit FROM inventory WHERE item_id = ? AND org_id IS ?')
    .bind(merged.id, org).first<{ id: string; quantity: number; unit: string | null }>()
  const survivingInv = mergedInv
    ? await db.prepare('SELECT id, unit FROM inventory WHERE item_id = ? AND org_id IS ?')
        .bind(surviving.id, org).first<{ id: string; unit: string | null }>()
    : null
  // The absorbed bin's stock, expressed in the survivor's unit. Refused (before
  // any write) when the two units can't be bridged — see mergedStockIn().
  let pooled = 0
  if (mergedInv && survivingInv) {
    const moved = await mergedStockIn(db, merged, surviving, mergedInv, survivingInv.unit, org)
    if (moved.error !== undefined) throw new MergeRefused(moved.error)
    pooled = moved.qty
  }
  const alias    = (aliasName || '').trim()
  const aliasDup = alias
    ? await db.prepare(
        'SELECT id FROM product_aliases WHERE generic_product_id = ? AND LOWER(TRIM(alias_name)) = LOWER(TRIM(?)) AND supplier_id IS NULL AND org_id IS ?'
      ).bind(surviving.id, alias, org).first()
    : null

  const writes: D1PreparedStatement[] = []

  // 1. Re-link product_entries (the purchase/cost history)
  writes.push(db.prepare(
    'UPDATE product_entries SET generic_product_id = ?, generic_product_name = ? WHERE generic_product_id = ? AND org_id IS ?'
  ).bind(surviving.id, surviving.name, merged.id, org))

  // 2. Merge inventory rows (pool the stock into one bin)
  if (mergedInv && survivingInv) {
    writes.push(
      db.prepare('UPDATE inventory SET quantity = ROUND(quantity + ?, 6) WHERE item_id = ? AND org_id IS ?')
        .bind(pooled, surviving.id, org),
      db.prepare('DELETE FROM inventory WHERE item_id = ? AND org_id IS ?')
        .bind(merged.id, org),
    )
    // The survivor's shelf just changed, so its log gets a line saying why —
    // otherwise "Stock after" on every earlier line is off by this amount.
    if (pooled !== 0) {
      writes.push(db.prepare(
        `INSERT INTO stock_log
           (id, inventory_id, item_id, item_type, item_name, change, reason, reason_code, note, lot_number, moved_at, org_id)
         VALUES (?, ?, ?, 'raw_material', ?, ?, 'Merged product', 'correction', ?, '', ?, ?)`,
      ).bind(uid(), survivingInv.id, surviving.id, surviving.name, pooled,
             `Stock of "${merged.name}": ${Number(mergedInv.quantity) || 0} ${mergedInv.unit || ''}`.trim(),
             new Date().toISOString(), org))
    }
  } else if (mergedInv) {
    // No surviving inventory row — reassign the merged row
    writes.push(db.prepare('UPDATE inventory SET item_id = ?, item_name = ? WHERE item_id = ? AND org_id IS ?')
      .bind(surviving.id, surviving.name, merged.id, org))
  }

  // 3. Re-link recipe_items
  writes.push(db.prepare('UPDATE recipe_items SET product_id = ?, product_name = ? WHERE product_id = ? AND org_id IS ?')
    .bind(surviving.id, surviving.name, merged.id, org))

  // 3b. Cascade the surviving identity to the remaining tables where the merged
  // product's name/id is denormalized (invoice_lines, product_mappings, stock_log).
  // Without this the absorbed rows keep the old name and stock_log keeps pointing
  // at the now-deleted product id, so spending breakdown / stock history drift.
  //
  // invoice_lines carries the product id since migration 0054 — that re-point is
  // the exact link, and it is what the reports read first. The name rewrite is
  // kept for lines saved before 0054 that could not be linked (they still match
  // by name). An earlier version of this cascade wrote
  // `invoice_lines.generic_product_id` before any migration created it, which
  // 500'd every Merge and Group — so 0054 must be applied before this deploys.
  writes.push(
    db.prepare('UPDATE invoice_lines SET generic_product_id = ? WHERE generic_product_id = ? AND org_id IS ?')
      .bind(surviving.id, merged.id, org),
    db.prepare('UPDATE invoice_lines SET product_name = ? WHERE LOWER(TRIM(product_name)) = LOWER(TRIM(?)) AND org_id IS ?')
      .bind(surviving.name, merged.name, org),
    db.prepare('UPDATE product_mappings SET corrected_name = ? WHERE LOWER(TRIM(corrected_name)) = LOWER(TRIM(?)) AND org_id IS ?')
      .bind(surviving.name, merged.name, org),
    db.prepare('UPDATE stock_log SET item_id = ?, item_name = ? WHERE item_id = ? AND org_id IS ?')
      .bind(surviving.id, surviving.name, merged.id, org),
    // Past count lines too. A count is valued at read time from the purchases
    // of the product each line points at; those purchases have just moved, so a
    // line left on the absorbed product would be worth $0 from now on and the
    // count (and any month it opens or closes) would lose that stock. The line
    // keeps its own unit and quantity — the valuation converts per line.
    db.prepare("UPDATE stock_take_items SET item_id = ?, item_name = ? WHERE item_id = ? AND item_type = 'raw_material' AND org_id IS ?")
      .bind(surviving.id, surviving.name, merged.id, org),
  )

  // 4. Soft-delete the merged product
  writes.push(db.prepare("UPDATE generic_products SET deleted_at = datetime('now') WHERE id = ? AND org_id IS ?")
    .bind(merged.id, org))

  // 5. Group only: the alias for the absorbed name.
  if (alias && !aliasDup && alias.toLowerCase() !== surviving.name.trim().toLowerCase()) {
    writes.push(db.prepare(
      'INSERT INTO product_aliases (id, alias_name, generic_product_id, supplier_id, org_id) VALUES (?, ?, ?, NULL, ?)'
    ).bind(uid(), alias, surviving.id, org))
  }

  await db.batch(writes)
}

// Rename a product and cascade the new name to every denormalized copy. Name-only
// (does not touch category/units), used by Group when it renames the survivor to
// the umbrella name. Mirrors the cascade inside PUT /api/generic_products/:id.
async function cascadeRename(db: D1Database, id: string, oldName: string, newName: string, org: string | null) {
  await db.prepare('UPDATE generic_products SET name = ? WHERE id = ? AND org_id IS ?').bind(newName, id, org).run()
  await db.prepare("UPDATE inventory SET item_name = ? WHERE item_id = ? AND item_type = 'raw_material' AND org_id IS ?")
    .bind(newName, id, org).run()
  if (oldName.trim().toLowerCase() !== newName.trim().toLowerCase()) {
    await db.batch([
      db.prepare('UPDATE product_entries SET generic_product_name = ? WHERE (generic_product_id = ? OR LOWER(TRIM(generic_product_name)) = LOWER(TRIM(?))) AND org_id IS ?')
        .bind(newName, id, oldName, org),
      db.prepare('UPDATE invoice_lines SET product_name = ? WHERE LOWER(TRIM(product_name)) = LOWER(TRIM(?)) AND org_id IS ?')
        .bind(newName, oldName, org),
      db.prepare('UPDATE product_mappings SET corrected_name = ? WHERE LOWER(TRIM(corrected_name)) = LOWER(TRIM(?)) AND org_id IS ?')
        .bind(newName, oldName, org),
      db.prepare('UPDATE recipe_items SET product_name = ? WHERE product_id = ? AND org_id IS ?').bind(newName, id, org),
      db.prepare('UPDATE stock_log SET item_name = ? WHERE item_id = ? AND org_id IS ?').bind(newName, id, org),
    ])
  }
}

// ─── Product Merge (duplicates) ───────────────────────────────
// POST /api/products/merge  Body: { merged_id, surviving_id }
// Folds an accidental duplicate into another product (see mergeInto).
app.post('/api/products/merge', async (c) => {
  const body = await c.req.json() as { merged_id: string; surviving_id: string }
  const { merged_id, surviving_id } = body
  if (!merged_id || !surviving_id)
    return c.json({ error: 'merged_id and surviving_id required' }, 400)
  if (merged_id === surviving_id)
    return c.json({ error: 'Cannot merge a product with itself' }, 400)

  const org = orgOf(c)
  const merged = await c.env.DB.prepare(
    'SELECT id, name FROM generic_products WHERE id = ? AND deleted_at IS NULL AND org_id IS ?'
  ).bind(merged_id, org).first<{ id: string; name: string }>()
  const surviving = await c.env.DB.prepare(
    'SELECT id, name FROM generic_products WHERE id = ? AND deleted_at IS NULL AND org_id IS ?'
  ).bind(surviving_id, org).first<{ id: string; name: string }>()
  if (!merged)    return c.json({ error: 'Merged product not found' }, 404)
  if (!surviving) return c.json({ error: 'Surviving product not found' }, 404)

  // Both sides resolved within this business, so a cross-business merge is
  // impossible: one of them simply isn't found.
  try {
    await mergeInto(c.env.DB, merged, surviving, org)
  } catch (e) {
    if (e instanceof MergeRefused) return c.json({ error: e.message }, 409)
    throw e
  }
  return c.json({ ok: true, merged_name: merged.name, surviving_name: surviving.name })
})

// ─── Product Group (interchangeable items) ────────────────────
// POST /api/products/group  Body: { general_name: string, product_ids: string[] }
// Combines 2+ products you buy interchangeably (cherry/grape tomatoes) into one
// umbrella product named general_name, keeping every supplier's purchases as its
// own row (the "Basil" shape). Distinct in intent from Merge, same plumbing: one
// product survives (renamed to general_name), the rest are merged into it, and
// each absorbed name is remembered as a vendor alias so future invoices route in.
app.post('/api/products/group', async (c) => {
  const body = await c.req.json() as { general_name?: string; product_ids?: string[] }
  const generalName = (body.general_name || '').trim()
  const ids = Array.from(new Set((body.product_ids || []).map(s => String(s || '').trim()).filter(Boolean)))
  if (!generalName)    return c.json({ error: 'general_name required' }, 400)
  if (ids.length < 2)  return c.json({ error: 'Select at least two products to group' }, 400)

  // Load every selected product (active only).
  const org = orgOf(c)
  const products: { id: string; name: string }[] = []
  for (const id of ids) {
    const p = await c.env.DB.prepare('SELECT id, name FROM generic_products WHERE id = ? AND deleted_at IS NULL AND org_id IS ?')
      .bind(id, org).first<{ id: string; name: string }>()
    if (!p) return c.json({ error: `Product not found or archived: ${id}` }, 404)
    products.push(p)
  }

  // Survivor: prefer one already named general_name, else the first selected. It
  // is renamed to the umbrella name; the rest are merged into it.
  const survivor = products.find(p => p.name.trim().toLowerCase() === generalName.toLowerCase()) || products[0]

  // Check every bin BEFORE the first write. Each merge below is atomic, but the
  // group is not: a product whose stock can't be converted must stop the whole
  // group, not leave it half done with the survivor already renamed.
  {
    const binOf = (id: string) => c.env.DB.prepare('SELECT quantity, unit FROM inventory WHERE item_id = ? AND org_id IS ?')
      .bind(id, org).first<{ quantity: number; unit: string | null }>()
    let unit = (await binOf(survivor.id))?.unit ?? null     // null: no bin yet — the first absorbed bin becomes it
    for (const p of products) {
      if (p.id === survivor.id) continue
      const bin = await binOf(p.id)
      if (!bin) continue
      if (unit === null) { unit = bin.unit; continue }
      const moved = await mergedStockIn(c.env.DB, p, { id: survivor.id, name: generalName }, bin, unit, org)
      if (moved.error !== undefined) return c.json({ error: moved.error }, 409)
    }
  }

  if (survivor.name.trim().toLowerCase() !== generalName.toLowerCase()) {
    await cascadeRename(c.env.DB, survivor.id, survivor.name, generalName, org)
  }
  const surviving = { id: survivor.id, name: generalName }

  // One product at a time, each merge atomic in itself (mergeInto batches its
  // own writes, alias included). Deliberately NOT one batch for the whole group:
  // pooling inventory needs to see the row the previous merge just moved, and a
  // single up-front read would have two absorbed products each reassign their
  // bin to the survivor instead of adding to it.
  let grouped = 0
  for (const p of products) {
    if (p.id === survivor.id) continue
    await mergeInto(c.env.DB, p, surviving, org, p.name)
    grouped++
  }

  return c.json({ ok: true, survivor_id: survivor.id, survivor_name: generalName, grouped_count: grouped })
})

// ─── Price Movers ─────────────────────────────────────────────
// GET /api/price-movers?from=YYYY-MM-DD&to=YYYY-MM-DD
// Returns one row per generic_product that has purchases in the date range.
// Each row contains the last 10 purchases (newest first) and the % change
// between the two most recent purchases (null if fewer than 2 in range).
// Sorted by absolute % change descending, nulls last.
app.get('/api/price-movers', async (c) => {
  const org  = orgOf(c)
  const from = (c.req.query('from') || '').trim()
  const to   = (c.req.query('to')   || '').trim()

  // Ownership filter first, so it can never be dropped by a later branch that
  // appends to `sql`. The generic_products join carries the same org so a
  // product id colliding across tenants can't pull in a foreign row.
  let sql = `
    SELECT pe.generic_product_id AS product_id,
           pe.generic_product_name AS product_name,
           pe.supplier_name,
           pe.purchase_date,
           pe.pack_qty,
           pe.pack_unit,
           pe.cost,
           pe.cost_per_unit,
           pe.invoice_ref,
           pe.invoice_id,
           pe.vendor_item_name,
           gp.base_unit           AS stock_unit,
           gp.avg_weight_per_unit AS avg_weight
    FROM product_entries pe
    LEFT JOIN generic_products gp
      ON gp.id = pe.generic_product_id AND gp.org_id IS pe.org_id
    WHERE pe.org_id IS ?
      AND pe.purchase_date IS NOT NULL AND pe.purchase_date != ''
      AND pe.generic_product_id IS NOT NULL AND pe.generic_product_id != ''
      AND pe.voided_at IS NULL
  `
  const args: (string | null)[] = [org]
  if (from) { sql += ' AND pe.purchase_date >= ?'; args.push(from) }
  if (to)   { sql += ' AND pe.purchase_date <= ?'; args.push(to)   }
  // Same day → the purchase entered last is the later one (rowid), the rule every
  // costing page uses (purchasesOldestFirst in utils.js). created_at can't break
  // the tie: lines saved from one invoice share the same second.
  sql += ' ORDER BY pe.purchase_date DESC, pe.rowid DESC'

  const rows = await c.env.DB.prepare(sql).bind(...args).all()

  type Purchase = {
    date: string
    vendor: string
    pack_qty: number
    pack_unit: string
    cost: number
    cost_per_unit: number
    // cost_per_unit expressed in the product's declared stocking unit, so
    // purchases from suppliers billing in different units are comparable.
    // null when the units can't be reconciled (e.g. $/each with no average
    // weight set) — such purchases are shown but never compared.
    cost_per_stock_unit: number | null
    invoice_ref: string
    invoice_id: string
    // The supplier's own wording for this line. Two purchases of one product
    // under different vendor wording usually means a substitute arrived
    // (grape tomatoes instead of cherry), not that the price moved.
    vendor_item: string
  }
  type Group = {
    product_id: string
    product_name: string
    // The unit every purchase is priced into for comparison. Starts as the
    // declared stocking unit, but see the fallback below — it is a lens, not a
    // fact about the product.
    unit: string
    // Product-level, so the fallback can re-price each↔weight lines.
    avg_weight: number | null
    purchases: Purchase[]
  }

  const groups = new Map<string, Group>()
  for (const r of rows.results as Record<string, unknown>[]) {
    const pid = String(r.product_id || '')
    if (!pid) continue
    const packUnit  = String(r.pack_unit || '')
    // Fall back to the purchase's own unit for products predating migration
    // 0032; then everything in the group shares one unit and behaves as before.
    const stockUnit = String(r.stock_unit || '').trim() || packUnit
    const cpu   = Number(r.cost_per_unit || 0)
    const avgW  = r.avg_weight != null ? Number(r.avg_weight) : null
    let g = groups.get(pid)
    if (!g) {
      g = {
        product_id:   pid,
        product_name: String(r.product_name || ''),
        unit:         stockUnit,
        avg_weight:   avgW,
        purchases:    []
      }
      groups.set(pid, g)
    }
    g.purchases.push({
      date:                String(r.purchase_date || ''),
      vendor:              String(r.supplier_name || ''),
      pack_qty:            Number(r.pack_qty || 0),
      pack_unit:           packUnit,
      cost:                Number(r.cost || 0),
      cost_per_unit:       cpu,
      cost_per_stock_unit: convertUnitCost(cpu, packUnit, stockUnit, avgW),
      invoice_ref:         String(r.invoice_ref || ''),
      invoice_id:          String(r.invoice_id || ''),
      vendor_item:         String(r.vendor_item_name || ''),
    })
  }

  // ── Comparison unit fallback ──────────────────────────────────
  // The stocking unit is only the lens purchases are compared through. When it
  // cannot express what was actually bought, comparing through it discards
  // purchases that needed no conversion in the first place: napkins bought
  // twice by the `case` on a product stocked in kg produced a blank chart and
  // hid a real 12.5% rise, because case→kg has no answer.
  //
  // Two purchases already in the same unit are directly comparable — there is
  // nothing to convert. So when the declared unit yields fewer than two
  // comparable purchases, fall back to a unit at least two purchases share.
  // Strictly a fallback: a product that already compares keeps its declared
  // unit, so nothing that works today changes.
  for (const g of groups.values()) {
    const comparableIn = (unit: string) =>
      g.purchases.reduce(
        (n, p) => n + (convertUnitCost(p.cost_per_unit, p.pack_unit, unit, g.avg_weight) != null ? 1 : 0),
        0
      )
    const declaredCount = comparableIn(g.unit)
    if (declaredCount >= 2) continue

    // How many purchases were invoiced in each unit.
    const counts = new Map<string, number>()
    for (const p of g.purchases) {
      const u = p.pack_unit.trim().toLowerCase()
      if (u) counts.set(u, (counts.get(u) || 0) + 1)
    }
    // Best candidate = most-purchased unit, needing at least two purchases to be
    // a comparison at all. Scanning DESC means an equal count is broken toward
    // the most recent unit, so the trend follows what is being bought now.
    let best = ''
    let bestCount = 1
    for (const p of g.purchases) {
      const u = p.pack_unit.trim().toLowerCase()
      const n = counts.get(u) || 0
      if (n > bestCount) { best = u; bestCount = n }
    }
    if (!best || comparableIn(best) <= declaredCount) continue

    g.unit = best
    for (const p of g.purchases) {
      p.cost_per_stock_unit = convertUnitCost(p.cost_per_unit, p.pack_unit, best, g.avg_weight)
    }
  }

  const products = Array.from(groups.values()).map(g => {
    // Already DESC sorted by the query. Take at most the latest 10.
    const purchases = g.purchases.slice(0, 10)

    // ── Per-vendor aggregation over ALL in-range purchases (not just the
    // latest 10 the chart draws). Powers the Vendor Compare strip and the
    // dollar "you could save" figure, which must reflect real volume, so we
    // aggregate g.purchases in full here.
    type VendorAgg = {
      name: string
      latest_price: number | null   // most recent comparable $/stock-unit
      latest_date: string
      qty_stock: number             // total volume bought, in the stocking unit
      spend: number                 // total $ spent with this vendor in range
      buys: number
    }
    const vmap = new Map<string, VendorAgg>()
    for (const p of g.purchases) {          // DESC by date — first seen is latest
      const key = (p.vendor || '—').trim() || '—'
      let v = vmap.get(key)
      if (!v) {
        v = { name: key, latest_price: null, latest_date: '', qty_stock: 0, spend: 0, buys: 0 }
        vmap.set(key, v)
      }
      v.buys += 1
      v.spend += p.cost
      // First comparable purchase encountered (DESC order) is the latest price.
      if (v.latest_price == null && p.cost_per_stock_unit != null) {
        v.latest_price = p.cost_per_stock_unit
        v.latest_date  = p.date
      }
      // Volume in the stocking unit; only derivable when the line is comparable.
      if (p.cost_per_stock_unit && p.cost_per_stock_unit > 0) {
        v.qty_stock += p.cost / p.cost_per_stock_unit
      }
    }
    const vendors = Array.from(vmap.values()).sort((a, b) => {
      if (a.latest_price == null) return 1
      if (b.latest_price == null) return -1
      return a.latest_price - b.latest_price
    })
    // Cheapest current price across vendors with a comparable latest price.
    const priced   = vendors.filter(v => v.latest_price != null)
    const cheapest = priced.length ? priced[0] : null
    // "At today's prices, buying your same in-range volumes from the cheapest
    // vendor instead would save this much." Each vendor priced above the floor
    // contributes its own volume × the per-unit gap; the floor contributes 0.
    let overpay_est = 0
    if (cheapest && cheapest.latest_price != null) {
      for (const v of priced) {
        if ((v.latest_price as number) > cheapest.latest_price) {
          overpay_est += v.qty_stock * ((v.latest_price as number) - cheapest.latest_price)
        }
      }
    }
    overpay_est = Math.round(overpay_est * 100) / 100

    // Compare the two most recent purchases that can both be expressed in the
    // stocking unit. Comparing raw cost_per_unit across units is what made a
    // kg→lb supplier switch read as a ~120% price rise.
    const comparable = purchases.filter(p => p.cost_per_stock_unit != null)
    let pct_change: number | null = null
    if (comparable.length >= 2) {
      const latest = comparable[0].cost_per_stock_unit as number
      const prev   = comparable[1].cost_per_stock_unit as number
      if (prev > 0) {
        pct_change = Math.round(((latest - prev) / prev) * 1000) / 10
      }
    }
    // Surfaced so the UI can say "can't compare" rather than imply no movement.
    const uncomparable_count = purchases.length - comparable.length

    // What KIND of change is this? Comparing two purchases of the same product
    // is only a price move when it's the same thing from the same vendor. A
    // different supplier, or the same supplier shipping a substitute, is a
    // switch — reporting it as "prices rose 22%" sends you chasing a vendor
    // who never raised anything.
    let change_kind: 'price' | 'supplier' | 'item' = 'price'
    let change_from = ''
    let change_to   = ''
    if (comparable.length >= 2) {
      const latest = comparable[0]
      const prev   = comparable[1]
      const vLatest = latest.vendor.trim()
      const vPrev   = prev.vendor.trim()
      const iLatest = latest.vendor_item.trim().toLowerCase()
      const iPrev   = prev.vendor_item.trim().toLowerCase()

      if (vLatest && vPrev && vLatest.toLowerCase() !== vPrev.toLowerCase()) {
        change_kind = 'supplier'
        change_from = vPrev
        change_to   = vLatest
      } else if (iLatest && iPrev && iLatest !== iPrev) {
        change_kind = 'item'
        change_from = prev.vendor_item.trim()
        change_to   = latest.vendor_item.trim()
      }
    }

    return {
      product_id:     g.product_id,
      product_name:   g.product_name,
      unit:           g.unit,
      purchase_count: g.purchases.length,
      pct_change,
      uncomparable_count,
      change_kind,
      change_from,
      change_to,
      purchases,
      // Vendor comparison (over the full in-range history).
      vendors,
      vendor_count:    vmap.size,
      cheapest_vendor: cheapest ? cheapest.name : '',
      cheapest_price:  cheapest ? cheapest.latest_price : null,
      overpay_est,
    }
  })

  products.sort((a, b) => {
    const aAbs = a.pct_change === null ? -1 : Math.abs(a.pct_change)
    const bAbs = b.pct_change === null ? -1 : Math.abs(b.pct_change)
    return bAbs - aAbs
  })

  return c.json({ data: products })
})

// ─── Stock Take ───────────────────────────────────────────────
// GET /api/stock-take/active
// Returns the in-progress stock take (if any), with its items.
// If none exists, returns { active: null }.
app.get('/api/stock-take/active', async (c) => {
  const org = orgOf(c)
  // Per business: one restaurant's stock take in progress must not appear on
  // another's counting screen.
  const take = await c.env.DB.prepare(
    `SELECT * FROM stock_takes WHERE status = 'in_progress' AND org_id IS ? ORDER BY started_at DESC LIMIT 1`
  ).bind(org).first<Record<string, unknown>>()

  if (!take) return c.json({ active: null })

  const items = await c.env.DB.prepare(
    `SELECT * FROM stock_take_items WHERE stock_take_id = ? AND org_id IS ?`
  ).bind(take.id, org).all()

  return c.json({ active: take, items: items.results })
})

// ── Past counts (read only) ───────────────────────────────────
// A submitted count set the shelf to what was counted, and everything since —
// sales, deliveries, the next count, a month's true COGS — builds on those
// numbers. So a past count can be read and annotated, never re-opened: these
// routes only read, except the note, which changes no figure. A wrong count is
// put right by an adjustment on the Inventory page or by the next count.

// A count's day (0062) and how its lines compare with what was expected. A
// line is "short" or "over" only beyond a millionth, the precision bins hold.
const STOCK_TAKE_DAY = `COALESCE(count_date, date(submitted_at))`
// Food and drinks are each rounded to the cent and THEN added, because that is
// what the P&L prints side by side: adding first can land a cent away from the
// sum of the two figures a customer sees there.
const stockTotal = (v: { food: number; beverage: number }) => round2(round2(v.food) + round2(v.beverage))

// GET /api/stock-take/history  →  { data: [{ id, date, counted, short, over, value, note }] }
// Newest first. `value` is the count's food + drinks stock, by the very code
// the P&L's true COGS uses (stockValuer), so the two cannot disagree.
app.get('/api/stock-take/history', async (c) => {
  const org = orgOf(c)
  const takes = await c.env.DB.prepare(
    `SELECT id, kind, ${STOCK_TAKE_DAY} AS d, submitted_at, note FROM stock_takes
      WHERE status = 'submitted' AND submitted_at IS NOT NULL AND org_id IS ?
      ORDER BY d DESC, submitted_at DESC LIMIT 60`,
  ).bind(org).all<{ id: string; kind: string; d: string; submitted_at: string; note: string | null }>()

  const tallies = await c.env.DB.prepare(
    `SELECT stock_take_id,
            SUM(CASE WHEN counted_qty IS NOT NULL THEN 1 ELSE 0 END) AS counted,
            SUM(CASE WHEN counted_qty IS NOT NULL AND ROUND(counted_qty - expected_qty, 6) < 0 THEN 1 ELSE 0 END) AS short,
            SUM(CASE WHEN counted_qty IS NOT NULL AND ROUND(counted_qty - expected_qty, 6) > 0 THEN 1 ELSE 0 END) AS over,
            MAX(item_name) AS one_name
       FROM stock_take_items WHERE org_id IS ? GROUP BY stock_take_id`,
  ).bind(org).all<{ stock_take_id: string; counted: number; short: number; over: number; one_name: string }>()
  const tally = new Map((tallies.results ?? []).map(r => [r.stock_take_id, r]))

  const valuer = stockValuer(c.env.DB, org)
  const data = []
  for (const t of (takes.results ?? [])) {
    const n = tally.get(t.id)
    const recount = t.kind === 'recount'
    data.push({
      id: t.id, date: t.d, note: t.note || '', kind: recount ? 'recount' : 'full',
      // A recount is one line of the shelf: it names its item and has no
      // "stock value" — that figure means the whole count's.
      item_name: recount ? (n?.one_name || '') : '',
      counted: n?.counted ?? 0, short: n?.short ?? 0, over: n?.over ?? 0,
      value: recount ? null : stockTotal(await valuer.valueTake(t.id, t.d)),
    })
  }
  return c.json({ data })
})

// GET /api/stock-take/history/:id  →  one submitted count with every line, its
// value, and what its differences were worth (short and over, priced by the
// same rules as the count).
app.get('/api/stock-take/history/:id', async (c) => {
  const org = orgOf(c)
  const take = await c.env.DB.prepare(
    `SELECT id, kind, ${STOCK_TAKE_DAY} AS d, note FROM stock_takes
      WHERE id = ? AND status = 'submitted' AND submitted_at IS NOT NULL AND org_id IS ?`,
  ).bind(c.req.param('id'), org).first<{ id: string; kind: string; d: string; note: string | null }>()
  if (!take) return c.json({ error: 'That count was not found.' }, 404)

  const rows = await c.env.DB.prepare(
    `SELECT id, item_id, item_type, item_name, category, unit, expected_qty, counted_qty, reason, reason_code
       FROM stock_take_items WHERE stock_take_id = ? AND org_id IS ?
      ORDER BY item_name COLLATE NOCASE`,
  ).bind(take.id, org).all<{
    id: string; item_id: string; item_type: string; item_name: string; category: string; unit: string
    expected_qty: number; counted_qty: number | null; reason: string | null; reason_code: string | null
  }>()

  const items = (rows.results ?? []).filter(r => r.counted_qty !== null && r.counted_qty !== undefined).map(r => ({
    id: r.id, item_type: r.item_type, item_name: r.item_name, category: r.category || '', unit: r.unit || '',
    expected_qty: Number(r.expected_qty) || 0, counted_qty: Number(r.counted_qty) || 0,
    difference: Math.round(((Number(r.counted_qty) || 0) - (Number(r.expected_qty) || 0)) * 1e6) / 1e6,
    reason: r.reason || '',
    // kept for the valuation below, not sent on
    item_id: r.item_id,
  }))

  const valuer = stockValuer(c.env.DB, org)
  const whole = await valuer.valueTake(take.id, take.d)
  const priced = async (sign: 1 | -1) => {
    const v = await valuer.valueRows(
      items.filter(i => i.difference * sign > 0).map(i => ({
        item_id: i.item_id, item_type: i.item_type, category: i.category, unit: i.unit,
        counted_qty: Math.abs(i.difference),
      })), take.d)
    return stockTotal(v)
  }

  return c.json({
    id: take.id, date: take.d, note: take.note || '', kind: take.kind === 'recount' ? 'recount' : 'full',
    value: take.kind === 'recount' ? null : stockTotal(whole),
    short_value: await priced(-1),
    over_value: await priced(1),
    items: items.map(({ item_id, ...rest }) => rest),
  })
})

// POST /api/stock-take/history/:id/note  { note }
// The one thing that can be written on a past count. It explains; it changes
// no quantity, no stock and no value.
app.post('/api/stock-take/history/:id/note', async (c) => {
  const org = orgOf(c)
  const body = await c.req.json().catch(() => ({})) as Record<string, unknown>
  const note = String(body.note ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').trim().slice(0, 1000)
  const res = await c.env.DB.prepare(
    `UPDATE stock_takes SET note = ? WHERE id = ? AND status = 'submitted' AND org_id IS ?`,
  ).bind(note, c.req.param('id'), org).run()
  if (!res.meta.changes) return c.json({ error: 'That count was not found.' }, 404)
  return c.json({ ok: true, note })
})

// POST /api/stock-take/start
// Creates a new in-progress stock take and snapshots every inventory item
// as a stock_take_items row with counted_qty = NULL.
// If an in-progress stock take already exists, returns it instead.
app.post('/api/stock-take/start', async (c) => {
  const org = orgOf(c)
  const existing = await c.env.DB.prepare(
    `SELECT * FROM stock_takes WHERE status = 'in_progress' AND org_id IS ? ORDER BY started_at DESC LIMIT 1`
  ).bind(org).first<Record<string, unknown>>()

  if (existing) {
    const items = await c.env.DB.prepare(
      `SELECT * FROM stock_take_items WHERE stock_take_id = ? AND org_id IS ?`
    ).bind(existing.id, org).all()
    return c.json({ stock_take: existing, items: items.results, resumed: true })
  }

  const stockTakeId = uid()
  // The snapshot must cover only this business's inventory, or the count sheet
  // would list another restaurant's items.
  const inv = await c.env.DB.prepare(
    `SELECT id, item_id, item_type, item_name, category, quantity, unit FROM inventory WHERE org_id IS ?`
  ).bind(org).all<{ id: string; item_id: string; item_type: string; item_name: string; category: string; quantity: number; unit: string }>()

  const items = inv.results || []

  // Prep nobody recorded. The sheet used to be built from inventory rows alone,
  // so a kitchen that cooked a tub of ragù without pressing Produce Batch was
  // never asked to count it — and the beef inside that tub read as missing.
  // Every recipe without a batch bin is therefore offered too, at an expected
  // quantity of zero and in its own yield unit. These lines carry NO
  // inventory_id: nothing exists to adjust until one is counted above zero, at
  // which point submit creates the bin. A recipe marked 'to_order' (the
  // "made to order — never kept in stock" box on the recipe) is left off.
  const binned = new Set(items.filter(r => r.item_type === 'batch').map(r => r.item_id))
  const recipeRows = await c.env.DB.prepare(
    `SELECT id, name, yield_unit, production_mode FROM recipes WHERE org_id IS ?`
  ).bind(org).all<{ id: string; name: string; yield_unit: string; production_mode: string }>()
  const unrecordedPrep = (recipeRows.results || [])
    .filter(r => !binned.has(r.id) && (r.production_mode || '') !== 'to_order')

  // total_items stays the number of things actually in stock: an uncounted prep
  // line is not an item somebody skipped.
  await c.env.DB.prepare(
    `INSERT INTO stock_takes (id, status, total_items, counted_items, org_id) VALUES (?, 'in_progress', ?, 0, ?)`
  ).bind(stockTakeId, items.length, org).run()

  // Bulk-insert snapshot rows
  const statements = items.map(r =>
    c.env.DB.prepare(
      `INSERT INTO stock_take_items
         (id, stock_take_id, inventory_id, item_id, item_type, item_name, category, unit, expected_qty, org_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(uid(), stockTakeId, r.id, r.item_id, r.item_type, r.item_name, r.category || '', r.unit || '', r.quantity || 0, org)
  )
  for (const r of unrecordedPrep) {
    statements.push(
      c.env.DB.prepare(
        `INSERT INTO stock_take_items
           (id, stock_take_id, inventory_id, item_id, item_type, item_name, category, unit, expected_qty, org_id)
         VALUES (?, ?, '', ?, 'batch', ?, 'Batch', ?, 0, ?)`
      ).bind(uid(), stockTakeId, r.id, r.name, r.yield_unit || 'kg', org)
    )
  }
  if (statements.length) await c.env.DB.batch(statements)

  const created = await c.env.DB.prepare(
    `SELECT * FROM stock_takes WHERE id = ? AND org_id IS ?`
  ).bind(stockTakeId, org).first()
  const itemRows = await c.env.DB.prepare(
    `SELECT * FROM stock_take_items WHERE stock_take_id = ? AND org_id IS ?`
  ).bind(stockTakeId, org).all()

  return c.json({ stock_take: created, items: itemRows.results, resumed: false }, 201)
})

// POST /api/stock-take/:id/submit
// Body: { items: [{ stock_take_item_id, counted_qty (number|null), reason (string) }] }
// For each item with counted_qty != null:
//   - Update inventory.quantity to counted_qty
//   - Insert stock_log row with change = counted - expected, reason, stock_take_id
//   - Update stock_take_items row (counted_qty, variance, reason, counted_at)
// For each item with counted_qty == null: leave stock_take_items.counted_qty NULL.
// Finally mark the stock_takes row submitted.
// The date a count was made, on the restaurant's own clock (migration 0062).
// The browser sends it; it is believed only when it is a real date within a day
// of the server's own, which is as far as any timezone can put it. Anything
// else (a wrong clock, a hand-made request) is dropped, and the P&L falls back
// to the UTC date of submitted_at as it always did.
function localCountDate(sent: unknown, nowIso: string): string | null {
  const s = String(sent || '')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null
  const t = Date.parse(`${s}T00:00:00Z`)
  if (Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== s) return null
  const today = Date.parse(`${nowIso.slice(0, 10)}T00:00:00Z`)
  return Math.abs(t - today) <= 86400000 ? s : null
}

app.post('/api/stock-take/:id/submit', async (c) => {
  const stockTakeId = c.req.param('id')
  const body = await c.req.json() as {
    items: Array<{
      stock_take_item_id: string; counted_qty: number | null
      reason?: string; reason_code?: string
    }>
    count_date?: string
  }

  const org = orgOf(c)
  const take = await c.env.DB.prepare(`SELECT * FROM stock_takes WHERE id = ? AND org_id IS ?`)
    .bind(stockTakeId, org).first<Record<string, unknown>>()
  if (!take) return c.json({ error: 'Stock take not found' }, 404)
  if (take.status !== 'in_progress') return c.json({ error: 'Stock take is not in progress' }, 400)

  // Load all snapshot rows for this take, keyed by id
  const snapshotRows = await c.env.DB.prepare(
    `SELECT * FROM stock_take_items WHERE stock_take_id = ? AND org_id IS ?`
  ).bind(stockTakeId, org).all<{
    id: string; inventory_id: string; item_id: string; item_type: string
    item_name: string; expected_qty: number; unit: string
  }>()
  const snapshotById = new Map((snapshotRows.results || []).map(r => [r.id, r]))

  // Batch bins as they stand NOW, for the prep lines that had none when the
  // sheet was made (see /start). One may have appeared since — someone pressed
  // Produce Batch while the count was open — and then it is adjusted, not
  // duplicated.
  const batchBins = await c.env.DB.prepare(
    `SELECT id, item_id, quantity FROM inventory WHERE org_id IS ? AND item_type = 'batch'`
  ).bind(org).all<{ id: string; item_id: string; quantity: number }>()
  const binByRecipe = new Map((batchBins.results || []).map(b => [b.item_id, b]))

  const now = new Date().toISOString()
  let countedCount = 0
  const statements: D1PreparedStatement[] = []

  for (const it of (body.items || [])) {
    const snap = snapshotById.get(it.stock_take_item_id)
    if (!snap) continue
    if (it.counted_qty === null || it.counted_qty === undefined) continue

    const counted    = Number(it.counted_qty)
    const expected   = Number(snap.expected_qty) || 0
    const variance   = counted - expected
    const reason     = (it.reason || '').trim()
    const reasonCode = (it.reason_code || '').trim()
    countedCount++

    // Prep that had no bin when the sheet was made. Counted above zero, the tub
    // now exists: create its bin (or adjust one produced meanwhile), log where
    // it came from, and mark the recipe made-ahead so the next sales draw this
    // tub before raw ingredients — the same thing Produce Batch does. Counted
    // at zero, there is nothing to create; the count is only recorded.
    if (!snap.inventory_id) {
      const bin      = snap.item_type === 'batch' ? binByRecipe.get(snap.item_id) : undefined
      const binId    = bin ? bin.id : (counted > 0 ? uid() : '')
      const before   = bin ? (Number(bin.quantity) || 0) : 0
      const moved    = counted - before
      if (bin) {
        statements.push(
          c.env.DB.prepare(`UPDATE inventory SET quantity = ? WHERE id = ? AND org_id IS ?`).bind(counted, bin.id, org)
        )
      } else if (counted > 0) {
        statements.push(
          c.env.DB.prepare(
            `INSERT INTO inventory (id, item_id, item_type, item_name, category, quantity, unit, org_id)
             VALUES (?, ?, 'batch', ?, 'Batch', ?, ?, ?)`
          ).bind(binId, snap.item_id, snap.item_name, counted, snap.unit || '', org)
        )
      }
      statements.push(
        c.env.DB.prepare(
          `UPDATE stock_take_items
             SET inventory_id = ?, counted_qty = ?, variance = ?, reason = ?, reason_code = ?, counted_at = ?
           WHERE id = ? AND org_id IS ?`
        ).bind(binId, counted, variance, reason || (counted > 0 ? 'Production / batch' : ''),
               reasonCode || (counted > 0 ? 'production' : ''), now, snap.id, org)
      )
      if (binId && moved !== 0) {
        statements.push(
          c.env.DB.prepare(
            `INSERT INTO stock_log
               (id, inventory_id, item_id, item_type, item_name, change, reason, reason_code, note, lot_number, moved_at, stock_take_id, org_id)
             VALUES (?, ?, ?, 'batch', ?, ?, ?, ?, ?, '', ?, ?, ?)`
          ).bind(
            uid(), binId, snap.item_id, snap.item_name,
            moved, reason || 'Production / batch', reasonCode || 'production',
            `Stock take: prep counted that had not been recorded (expected ${before}, counted ${counted})`,
            now, stockTakeId, org
          )
        )
      }
      if (counted > 0 && snap.item_type === 'batch') {
        statements.push(
          c.env.DB.prepare(
            `UPDATE recipes SET production_mode = 'batched' WHERE id = ? AND org_id IS ? AND production_mode != 'batched'`
          ).bind(snap.item_id, org)
        )
      }
      continue
    }

    // 1. Update inventory quantity
    statements.push(
      c.env.DB.prepare(`UPDATE inventory SET quantity = ? WHERE id = ? AND org_id IS ?`).bind(counted, snap.inventory_id, org)
    )

    // 2. Update stock_take_items snapshot
    statements.push(
      c.env.DB.prepare(
        `UPDATE stock_take_items
           SET counted_qty = ?, variance = ?, reason = ?, reason_code = ?, counted_at = ?
         WHERE id = ? AND org_id IS ?`
      ).bind(counted, variance, reason, reasonCode, now, snap.id, org)
    )

    // 3. Log a stock movement (only if variance != 0).
    //    reason_code is what makes a stock-take variance show up in waste
    //    reporting alongside manual adjustments — 'stock_take' is the fallback
    //    when the user picked nothing, which the page allows: a reason is
    //    optional, so a difference nobody explained is filed as just that.
    if (variance !== 0) {
      statements.push(
        c.env.DB.prepare(
          `INSERT INTO stock_log
             (id, inventory_id, item_id, item_type, item_name, change, reason, reason_code, note, lot_number, moved_at, stock_take_id, org_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?)`
        ).bind(
          uid(), snap.inventory_id, snap.item_id, snap.item_type, snap.item_name,
          variance, reason || 'Stock take', reasonCode || 'stock_take',
          `Stock take: expected ${expected}, counted ${counted}`,
          now, stockTakeId, org
        )
      )
    }
  }

  // 4. Mark the stock take submitted
  statements.push(
    c.env.DB.prepare(
      `UPDATE stock_takes SET status = 'submitted', submitted_at = ?, count_date = ?, counted_items = ? WHERE id = ? AND org_id IS ?`
    ).bind(now, localCountDate(body.count_date, now), countedCount, stockTakeId, org)
  )

  if (statements.length) await c.env.DB.batch(statements)

  return c.json({ ok: true, counted: countedCount })
})

// PATCH /api/stock-take/items/:id
// Body: { counted_qty: number | null, reason_code?: string, reason?: string }
// Persists partial counts during an in-progress session so resume works.
// `reason_code` is the machine-readable bucket (migration 0031); `reason` is
// the human label. The client sends both from the shared STOCK_REASONS
// taxonomy, so the backend needs no copy of the list.
app.patch('/api/stock-take/items/:id', async (c) => {
  const itemId = c.req.param('id')
  const body = await c.req.json() as {
    counted_qty: number | null; reason?: string; reason_code?: string
  }
  await c.env.DB.prepare(
    `UPDATE stock_take_items
        SET counted_qty = ?, reason = ?, reason_code = ?,
            counted_at = CASE WHEN ? IS NULL THEN NULL ELSE CURRENT_TIMESTAMP END
      WHERE id = ? AND org_id IS ?`
  ).bind(
    body.counted_qty ?? null,
    body.reason ?? '',
    (body.reason_code || '').trim(),
    body.counted_qty ?? null,
    itemId,
    orgOf(c)
  ).run()
  return c.json({ ok: true })
})

// POST /api/stock-take/:id/cancel
app.post('/api/stock-take/:id/cancel', async (c) => {
  const stockTakeId = c.req.param('id')
  // Hard delete so the next "Start Stock Take" creates a fresh session.
  // stock_take_items cascade-deletes via the FK ON DELETE CASCADE.
  await c.env.DB.prepare(
    `DELETE FROM stock_takes WHERE id = ? AND status = 'in_progress' AND org_id IS ?`
  ).bind(stockTakeId, orgOf(c)).run()
  return c.json({ ok: true })
})

// GET /api/stock-take/latest-statuses
// Returns a map of { inventory_id: 'counted' | 'not_counted' } based on the
// MOST RECENTLY SUBMITTED stock take. Inventory rows with no record in that
// take (e.g. created after the take was submitted) are omitted.
app.get('/api/stock-take/latest-statuses', async (c) => {
  const org = orgOf(c)
  const latest = await c.env.DB.prepare(
    `SELECT id, submitted_at FROM stock_takes WHERE status = 'submitted' AND kind = 'full' AND org_id IS ? ORDER BY submitted_at DESC LIMIT 1`
  ).bind(org).first<{ id: string; submitted_at: string }>()

  if (!latest) return c.json({ stock_take_id: null, statuses: {} })

  const rows = await c.env.DB.prepare(
    `SELECT inventory_id, counted_qty FROM stock_take_items WHERE stock_take_id = ? AND org_id IS ?`
  ).bind(latest.id, org).all<{ inventory_id: string; counted_qty: number | null }>()

  const statuses: Record<string, 'counted' | 'not_counted'> = {}
  for (const r of (rows.results || [])) {
    statuses[r.inventory_id] = (r.counted_qty === null || r.counted_qty === undefined) ? 'not_counted' : 'counted'
  }

  return c.json({ stock_take_id: latest.id, submitted_at: latest.submitted_at, statuses })
})

// Static HTML + assets are served by Cloudflare Pages directly from the dist/ folder.
// The worker only needs to handle /api/* routes.

// ─── AI: Check if Claude key is configured ───────────────────
app.get('/api/ai/status', async (c) => {
  return c.json({ configured: !!c.env.ANTHROPIC_API_KEY })
})

// ─── Helper: base64-encode an ArrayBuffer (chunked, stack-safe) ─
function bufToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf)
  let binary = ''
  const CHUNK = 0x8000
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK))
  }
  return btoa(binary)
}

// What a customer is told when the AI service itself fails (dead key, overload,
// outage). Anthropic's own error text and our configuration names stay in the
// worker log; the customer gets plain words and a short reference they can quote
// (AI-401 = key rejected, AI-429/529 = busy, AI-0 = no key on this deployment).
// Sent as 503, never 502: on foodnance.com Cloudflare swaps a 502 for its own
// "Bad gateway" page and the message never arrives.
function aiUnavailable(c: any, what: 'invoice' | 'recipe', status: number, detail?: string) {
  console.error(`AI ${what} read failed: status ${status}`, detail || '')
  return c.json({
    error: `We couldn't read this ${what} right now. Please try again in a few minutes. ` +
           `If it keeps happening, email hello@foodnance.com. (Reference: AI-${status})`,
    ai_unavailable: true,
  }, 503)
}

// ─── AI: Parse invoice via Claude ────────────────────────────
// POST /api/ai/parse-invoice
// Accepts multipart/form-data with one or more "file" fields (PDF or image).
// Claude reads the document(s) directly (native PDF + vision) and returns
// structured JSON in a single pass — no separate OCR step.
app.post('/api/ai/parse-invoice', async (c) => {
  const apiKey = c.env.ANTHROPIC_API_KEY
  if (!apiKey) {
    return aiUnavailable(c, 'invoice', 0, 'ANTHROPIC_API_KEY is not set on this deployment')
  }

  // ── Monthly parse cap ────────────────────────────────────────
  // Checked BEFORE the Anthropic call, so a blocked parse costs nothing. The
  // refusal is logged: a hard block hides the demand it blocks, and that demand
  // is the evidence for whether paid overage is worth offering.
  const parseOrg = orgOf(c)
  const capRow = await c.env.DB.prepare(
    'SELECT plan, invoice_cap, created_at FROM organizations WHERE id = ?',
  ).bind(parseOrg).first<{ plan: string; invoice_cap: number | null; created_at: string | null }>()
  // No row means the NULL-org demo/super-admin account, which is uncapped.
  const cap = capRow ? effectiveInvoiceCap(capRow) : 0
  if (cap > 0) {
    const used = await monthlyInvoiceParses(c.env.DB, parseOrg)
    if (used >= cap) {
      await c.env.DB.prepare(
        `INSERT INTO ai_cap_blocks (id, org_id, cap, used) VALUES (?, ?, ?, ?)`,
      ).bind(uid(), parseOrg, cap, used).run()
      return c.json({
        error: `You've used all ${cap} AI invoice reads included this month. `
             + `They reset on the 1st. You can still add invoices by hand in the meantime — `
             + `or contact us to raise your limit.`,
        upgrade_required: true,
        cap,
        used,
      }, 403)
    }
  }

  // Shared JSON schema + extraction rules
  const jsonSchema = `{
  "vendor": "supplier/company name from the invoice header",
  "invoice_number": "invoice number or empty string",
  "invoice_date": "YYYY-MM-DD or empty string",
  "page_note": "any 'Page X of Y' text visible on the invoice, copied verbatim, or empty string",
  "page_current": 0,
  "page_total": 0,
  "total": 0.00,
  "payment_account": "A/P",
  "tax_gst": 0.00,
  "tax_pst": 0.00,
  "delivery": 0.00,
  "deposit": 0.00,  // total of all deposit charges (bottle deposits, can deposits, container deposits)
  "credit": 0.00,
  "other_cost": 0.00,
  "other_desc": "",
  "items": [
    {
      "name": "generic product name (e.g. Grana Padano, Olive Oil, Cardboard Box)",
      "original_ocr": "exact original OCR text for this line item — copy it character-for-character from the input, do not clean or modify it",
      "brand": "brand name if visible or empty string",
      "sku": "SKU/item code/barcode if visible or empty string",
      "pack_size": "weight or volume only e.g. '1 kg', '500 ml', '2 LB'. Use case count or Each only if no weight or volume is available",
      "qty": 1,
      "unit_price": 0.00,
      "cost": 0.00,
      "expiry_date": "YYYY-MM-DD or empty string"
    }
  ]
}`

  const rules = `Rules:
- Extract EVERY product line item in the text — do not skip any
- Ignore all handwritten text, annotations, or markings on the invoice (e.g. 'Short', 'Void', circled items, arrows, written notes). These are not invoice data. Do not let them affect column alignment, row parsing, or any extracted values. This applies to handwriting only — printed text on the invoice is always valid data.
- For 'original_ocr': copy the exact original OCR text for each product line item, character-for-character, without cleaning or modifying it. This is used for product matching.
- Do NOT include delivery fees, fuel surcharges, or taxes as items[] entries — put them in the dedicated fields (delivery, tax_gst, tax_pst) instead
- For 'name': use the generic product name, not the vendor-specific SKU description
- For 'qty': the quantity ordered (number of units, cases, bags, etc. as shown on the invoice). Must be a number, not text
- For 'unit_price': the price per single unit as shown on the invoice (e.g. $13.35 per bag). This is NOT the line total
- For 'cost': the line total (qty × unit_price). Verify the math: cost should equal qty × unit_price
- For 'pack_size': prioritize the unit weight or volume over the case count. For example, '20CS of 50KG' should be saved as '50KG'. Only use case count or 'Each' if there is no weight or volume available
- For 'tax_gst': GST, HST, or any federal/harmonized sales tax amount (dollar value, not %)
- For 'tax_pst': PST, QST, or any provincial sales tax amount (dollar value, not %)
- For 'delivery': the combined total of any delivery fee, freight charge, shipping cost, fuel surcharge, energy surcharge, or environmental fee that are actual charges applied to this specific invoice's total. Add them together into this single field. Do NOT extract amounts mentioned only in general policy text, terms and conditions, fine print, or minimum order notices (e.g. "Free delivery on orders over $X"). Only extract actual line item charges that affect the invoice total
- For 'deposit': sum the total dollar amount of all deposit charges on the invoice (lines with descriptions containing 'Deposit-', 'bottle deposit', 'can deposit', or product codes starting with 'DEP'). Do not include these lines in items[].
- For 'other_cost': also include the total of any ecology fee lines (descriptions containing 'Eco' or product codes starting with 'ECO'). Do not include these lines in items[].
- - For 'credit': only extract a credit/discount if the line item prices are at FULL (undiscounted) price and the discount is applied separately at the bottom of the invoice. If the line item prices already reflect the discounted price (i.e. the discounted unit price × qty = the line total shown), set credit to 0.00
- For 'other_cost': any other fee not covered above (handling fee, etc.)
- For 'other_desc': description of the other_cost if applicable
- For dates: convert any format to YYYY-MM-DD
- Pagination (IMPORTANT — used to detect missing pages): carefully inspect BOTH the header and the footer of the invoice for any page indicator, such as 'Page 1 of 2', 'Page 1/2', '1 of 2', 'Pg 1 of 2', or a bare 'Page 1'. Set 'page_current' and 'page_total' to the integers shown — e.g. 'Page 1 of 2' → page_current 1, page_total 2. If you can only read a fragment (e.g. just 'Page 1' with no total), fill what you can and set the unknown one to 0. Also copy the raw pagination text verbatim into 'page_note'. If there is genuinely no pagination text anywhere, set both to 0 and page_note to ''. Do not skip this — pagination is often small print in a corner.
- Use 0.00 for numeric fields you cannot find
- Use empty string '' for text fields you cannot find
- If any field is unclear or ambiguous, mark it as 'needs review' instead of guessing
- If any part of the invoice is in a language other than English, translate it to English
- When a tax, fee, or charge seems unusually high or low, cross-check it against the invoice total. For example, if the subtotal is $814.51 and the total is $814.66, the tax should be $0.15 not $15.00. Use the total as the source of truth to validate individual charges. If you correct a decimal error, add '(decimal corrected)' next to the field value
- Return ONLY the JSON object, nothing else`

  const contentType = c.req.header('content-type') || ''
  if (!contentType.includes('multipart/form-data')) {
    return c.json({ error: 'Send the invoice as multipart/form-data with one or more "file" fields.' }, 400)
  }

  const formData = await c.req.formData()
  const files = formData.getAll('file').filter((f): f is File => f instanceof File)
  if (!files.length) return c.json({ error: 'No file provided.' }, 400)

  // ── Build Claude content blocks: one per file (PDF → document, image → image) ──
  const fileBlocks: Array<Record<string, unknown>> = []
  for (const file of files) {
    const ab = await file.arrayBuffer()
    const sizeMB = ab.byteLength / (1024 * 1024)
    if (sizeMB > 30) {
      return c.json({ error: `File "${file.name}" is too large (${sizeMB.toFixed(1)} MB). Maximum is 30 MB per file.` }, 413)
    }
    const data = bufToBase64(ab)
    const mime = file.type || ''
    if (mime === 'application/pdf' || /\.pdf$/i.test(file.name)) {
      fileBlocks.push({
        type: 'document',
        source: { type: 'base64', media_type: 'application/pdf', data },
      })
    } else {
      const imgMime = mime.startsWith('image/') ? mime : 'image/jpeg'
      fileBlocks.push({
        type: 'image',
        source: { type: 'base64', media_type: imgMime, data },
      })
    }
  }

  const prompt = `You are an expert invoice parser. Read the attached invoice document(s) carefully — including the totals/charges section — and extract ALL line items AND all additional charges. Use the visual layout to correctly associate each amount with its label. If any value looks like a decimal error (e.g. a tax that is far too large relative to the total), correct it and add '(decimal corrected)' next to the value. If any field is unclear or ambiguous, mark it as 'needs review'.
Return ONLY a valid JSON object in this exact format (no markdown, no explanation, no code fences):
${jsonSchema}
${rules}`

  const content = [{ type: 'text', text: prompt }, ...fileBlocks]

  try {
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: 'claude-opus-4-8',
        // The ceiling covers adaptive-thinking tokens AND the JSON, so it has
        // to clear both — and output grows far faster than the invoice does.
        // Measured 2026-08-07: 9 line items produced 2,757 output tokens; 20
        // line items across two pages produced 13,477–16,000+, i.e. 2.2x the
        // content for 5.8x the output. At 16000 that 2-page invoice hit the
        // ceiling on 2 of 15 runs, at high AND at low effort, burning ~$0.46
        // per truncated call for nothing.
        //
        // 32000 is ~2.2x the largest run that completed (14,542), the same
        // headroom multiple as the 9→20 line jump. Billing is on tokens
        // actually generated, so the extra ceiling costs nothing when unused;
        // it is bounded rather than set to the model's 128k maximum because a
        // runaway generation would cost $3.20 there against $0.80 here.
        //
        // Do not raise this much further without switching to streaming: at
        // the ~95 tokens/sec measured across every run, 32000 tokens is a
        // ~5.5 minute single non-streaming request.
        max_tokens: 32000,
        thinking: { type: 'adaptive' },
        messages: [{ role: 'user', content }],
      }),
    })

    if (!response.ok) {
      const err = await response.json().catch(() => ({})) as { error?: { message?: string } }
      return aiUnavailable(c, 'invoice', response.status, err?.error?.message)
    }

    const data = await response.json() as {
      content: Array<{ type: string; text?: string }>
      usage?: { input_tokens?: number; output_tokens?: number }
      stop_reason?: string
      stop_details?: { category?: string | null } | null
    }
    const text = (data.content || []).find(b => b.type === 'text')?.text || ''

    // Claude Opus 4.8 pricing: $5/MTok input, $25/MTok output (output includes
    // adaptive-thinking tokens — there is no separate thinking rate).
    const inputTokens  = data.usage?.input_tokens  || 0
    const outputTokens = data.usage?.output_tokens || 0
    const cost = Math.round(((inputTokens / 1_000_000) * 5 + (outputTokens / 1_000_000) * 25) * 1_000_000) / 1_000_000

    // Record the call BEFORE parsing its output. Anthropic has already billed
    // for it at this point, so a malformed-JSON response must still count
    // against spend and quota — otherwise a customer whose invoices trip the
    // parser gets unlimited free retries and the cap protects nothing.
    await c.env.DB.prepare(
      `INSERT INTO ai_parse_log (id, org_id, kind, input_tokens, output_tokens, cost)
       VALUES (?, ?, 'invoice', ?, ?, ?)`,
    ).bind(uid(), parseOrg, inputTokens, outputTokens, cost).run()

    // Why the response stopped, checked BEFORE trying to read it. A call can
    // return HTTP 200 and still carry nothing usable, and both cases used to
    // fall through to JSON.parse and surface as a bare "AI parsing failed",
    // which says nothing about what went wrong or whether retrying would help.
    //
    // Deliberately after the spend log above: Anthropic has already billed for
    // the call either way, so it must still count against cost and the cap.
    if (data.stop_reason === 'max_tokens') {
      return c.json({
        error: 'This invoice was too long to read in one go — the response was cut off partway through. ' +
               'Try uploading it a page at a time.',
        truncated: true,
        output_tokens: outputTokens,
      }, 422)
    }
    if (data.stop_reason === 'refusal') {
      // The model declined the request. Vanishingly unlikely for an invoice,
      // but it arrives as a 200 with empty content, so without this it reads
      // as a parser bug rather than a refusal.
      return c.json({
        error: "We couldn't read this document. If it is a genuine invoice, email hello@foodnance.com and we'll look into it.",
        refused: true,
      }, 422)
    }

    // Strip markdown code fences if present
    const cleaned = text
      .replace(/^```json\s*/i, '')
      .replace(/^```\s*/i, '')
      .replace(/```\s*$/i, '')
      .trim()

    const parsed = JSON.parse(cleaned)

    // ── Account start date (migration 0058) ──────────────────────
    // A new account only takes invoices dated on or after its start line (7
    // days before the owner first signed in). Only the AI knows the date, so
    // this runs after the read — the call is already logged above and counts
    // toward the cap, exactly like any other read. Nothing is saved: the
    // upload page saves only after a successful parse.
    //
    // Not checked: undated invoices (accepted by decision — an unreadable date
    // is not evidence of an old invoice), a page added to an invoice that
    // already exists in this org (it was accepted when first uploaded), and a
    // super-admin, who is exempt from customer gates as everywhere else.
    const invDate = String(parsed?.invoice_date || '').trim()
    const me = c.get('user') as SessionUser | undefined
    if (/^\d{4}-\d{2}-\d{2}$/.test(invDate) && me?.role !== 'super_admin') {
      const startDate = await invoiceStartDate(c.env.DB, parseOrg)
      if (startDate && invDate < startDate) {
        const addingTo = String(formData.get('invoice_id') || '')
        const existing = addingTo
          ? await c.env.DB.prepare('SELECT id FROM invoices WHERE id = ? AND org_id IS ?')
              .bind(addingTo, parseOrg).first()
          : null
        if (!existing) {
          return c.json({
            error: `This invoice is dated ${invDate}, before your account's start date (${startDate}). `
                 + `Foodnance tracks invoices from ${startDate} onward, so it was not saved. `
                 + `If the date was read wrongly, or you need older invoices added, contact us.`,
            before_start_date: true,
            invoice_date: invDate,
            start_date: startDate,
          }, 422)
        }
      }
    }

    return c.json({
      success: true,
      result: parsed,
      rawText: cleaned,
      usage: { input_tokens: inputTokens, output_tokens: outputTokens, cost },
    })
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err)
    return c.json({ error: 'AI parsing failed: ' + message }, 500)
  }
})

// ─── AI: Parse a plain-English ingredient list into recipe lines ───
// POST /api/ai/parse-recipe   body: { text, products: [{ id, name, category }] }
// Claude reads the free text and matches each ingredient to one of the caller's
// products, returning quantity + unit + a match status (matched/ambiguous/not_found).
app.post('/api/ai/parse-recipe', async (c) => {
  const apiKey = c.env.ANTHROPIC_API_KEY
  if (!apiKey) {
    return aiUnavailable(c, 'recipe', 0, 'ANTHROPIC_API_KEY is not set on this deployment')
  }

  const body = await c.req.json().catch(() => null) as
    { text?: string; products?: Array<{ id: string; name: string; category?: string }> } | null
  const text = (body?.text || '').trim()
  const products = Array.isArray(body?.products) ? body!.products : []
  if (!text) return c.json({ error: 'No recipe text provided.' }, 400)
  if (!products.length) return c.json({ error: 'You have no products to match against yet.' }, 400)

  // Compact catalogue for the prompt: "id<TAB>name (category)"
  const catalogue = products
    .map(p => `${p.id}\t${p.name}${p.category ? ` (${p.category})` : ''}`)
    .join('\n')

  const prompt = `You convert a chef's plain-English ingredient list into structured recipe lines, matching each ingredient to a product from the catalogue below.

CATALOGUE (each line is: id<TAB>name (category)):
${catalogue}

INGREDIENT TEXT:
"""
${text}
"""

For EACH ingredient the chef listed, output one item object with:
- "input": the original text fragment for this ingredient, copied verbatim (e.g. "30 kg tomatoes")
- "ingredient": just the ingredient name, without the quantity or unit (e.g. "tomatoes")
- "quantity": the numeric amount as a number, or null if none was given
- "unit": the unit of measure, normalised to lowercase (e.g. "kg", "g", "lb", "l", "ml", "each"). Use "" if none was given
- "status": exactly one of "matched", "ambiguous", "not_found"
- "product_id": the matching catalogue id when status is "matched"; otherwise ""
- "candidate_ids": an array of catalogue ids when status is "ambiguous" (2 or more plausible products, most likely first); otherwise []

Matching rules:
- "matched": exactly one catalogue product clearly corresponds. Allow plurals, synonyms, word order and brand/pack differences (e.g. "tomatoes" matches a single "Tomato" product; "ground beef" matches "Beef, Ground").
- "ambiguous": two or more catalogue products plausibly match and you cannot confidently choose one (e.g. "tomatoes" when BOTH "Roma Tomato" and "Cherry Tomato" exist). Put those ids in candidate_ids.
- "not_found": no catalogue product reasonably corresponds.
- Only ever use ids that appear verbatim in the catalogue above. Never invent ids, names, or products.
- Preserve the chef's original order.

Return ONLY a JSON object of this exact shape (no markdown, no commentary, no code fences):
{"items":[{"input":"","ingredient":"","quantity":0,"unit":"","status":"","product_id":"","candidate_ids":[]}]}`

  try {
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: 'claude-opus-4-8',
        // Ceiling covers adaptive-thinking tokens AND the JSON, so it has to
        // clear both. At 4000 a long recipe could exhaust it mid-JSON, and the
        // truncated output failed JSON.parse below — surfacing to the user as a
        // bare "AI parsing failed" with no hint the recipe was simply too long.
        // Billing is on tokens actually used, so a higher ceiling costs nothing.
        // Left at 16000 while parse-invoice moved to 32000: this is a different
        // shape of job — a page of prose matched against a catalogue, not a
        // 20-line table — and nothing has been measured here. Raise it on
        // evidence (a real truncation, now visible thanks to the check below),
        // not by copying the invoice number across.
        max_tokens: 16000,
        thinking: { type: 'adaptive' },
        messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      }),
    })

    if (!response.ok) {
      const err = await response.json().catch(() => ({})) as { error?: { message?: string } }
      return aiUnavailable(c, 'recipe', response.status, err?.error?.message)
    }

    const data = await response.json() as {
      content: Array<{ type: string; text?: string }>
      stop_reason?: string
    }
    // Same reasoning as parse-invoice: a 200 can still carry nothing usable,
    // and "the recipe was too long" is a different problem from "the parser
    // broke" — the user can act on the first and not on the second.
    if (data.stop_reason === 'max_tokens') {
      return c.json({
        error: 'That recipe was too long to read in one go — the response was cut off partway through. ' +
               'Try splitting it into two.',
        truncated: true,
      }, 422)
    }
    if (data.stop_reason === 'refusal') {
      return c.json({ error: "We couldn't read that text. If it is a genuine recipe, email hello@foodnance.com and we'll look into it.", refused: true }, 422)
    }
    const raw = (data.content || []).find(b => b.type === 'text')?.text || ''
    const cleaned = raw
      .replace(/^```json\s*/i, '')
      .replace(/^```\s*/i, '')
      .replace(/```\s*$/i, '')
      .trim()

    const parsed = JSON.parse(cleaned) as { items?: Array<Record<string, unknown>> }

    // Validate every id against the real catalogue and coerce inconsistent states —
    // never trust the model to have kept status/ids self-consistent.
    const validIds = new Set(products.map(p => p.id))
    const nameById = new Map(products.map(p => [p.id, p.name]))

    const items = (Array.isArray(parsed.items) ? parsed.items : []).map((it) => {
      const candidate_ids = (Array.isArray(it.candidate_ids) ? it.candidate_ids : [])
        .filter((id): id is string => typeof id === 'string' && validIds.has(id))
      let status = String(it.status || '')
      let product_id = (typeof it.product_id === 'string' && validIds.has(it.product_id)) ? it.product_id : ''

      if (status === 'matched' && !product_id) status = candidate_ids.length ? 'ambiguous' : 'not_found'
      if (status === 'ambiguous') {
        if (candidate_ids.length === 1) { status = 'matched'; product_id = candidate_ids[0] }
        else if (candidate_ids.length === 0) status = 'not_found'
      }
      if (status !== 'matched' && status !== 'ambiguous' && status !== 'not_found') {
        status = product_id ? 'matched' : (candidate_ids.length ? 'ambiguous' : 'not_found')
      }

      const qtyNum = Number(it.quantity)
      return {
        input: String(it.input || ''),
        ingredient: String(it.ingredient || ''),
        quantity: (it.quantity === null || it.quantity === undefined || isNaN(qtyNum)) ? null : qtyNum,
        unit: String(it.unit || '').toLowerCase(),
        status,
        product_id,
        product_name: product_id ? (nameById.get(product_id) || '') : '',
        candidate_ids,
      }
    })

    return c.json({ success: true, items })
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err)
    return c.json({ error: 'Recipe parsing failed: ' + message }, 500)
  }
})


// ─── Product Mappings: lookup by vendor + raw text ─────────────
app.get('/api/product-mappings', async (c) => {
  const vendor = (c.req.query('vendor') || '').trim()
  if (!vendor) {
    // No vendor — return all mappings for client-side fuzzy matching
    const rows = await c.env.DB.prepare(
      'SELECT * FROM product_mappings WHERE org_id IS ? ORDER BY updated_at DESC'
    ).bind(orgOf(c)).all()
    return c.json({ data: rows.results })
  }
  const rows = await c.env.DB.prepare(
    'SELECT * FROM product_mappings WHERE LOWER(TRIM(vendor_name)) = LOWER(TRIM(?)) AND org_id IS ? ORDER BY updated_at DESC'
  ).bind(vendor, orgOf(c)).all()
  return c.json({ data: rows.results })
})

// ─── Product Mappings: upsert (create or update) ───────────────
app.post('/api/product-mappings', async (c) => {
  const body = await c.req.json() as {
    vendor_name: string
    raw_ocr_text: string
    corrected_name: string
    corrected_brand?: string
    corrected_sku?: string
    corrected_pack_size?: string
  }
  if (!body.vendor_name?.trim() || !body.raw_ocr_text?.trim() || !body.corrected_name?.trim()) {
    return c.json({ error: 'vendor_name, raw_ocr_text, and corrected_name are required' }, 400)
  }

  const org = orgOf(c)
  const now = new Date().toISOString()
  const existing = await c.env.DB.prepare(
    'SELECT id FROM product_mappings WHERE LOWER(TRIM(vendor_name)) = LOWER(TRIM(?)) AND LOWER(TRIM(raw_ocr_text)) = LOWER(TRIM(?)) AND org_id IS ?'
  ).bind(body.vendor_name.trim(), body.raw_ocr_text.trim(), org).first<{ id: string }>()

  if (existing) {
    await c.env.DB.prepare(
      'UPDATE product_mappings SET corrected_name=?, corrected_brand=?, corrected_sku=?, corrected_pack_size=?, updated_at=? WHERE id=? AND org_id IS ?'
    ).bind(
      body.corrected_name.trim(),
      body.corrected_brand?.trim() || '',
      body.corrected_sku?.trim() || '',
      body.corrected_pack_size?.trim() || '',
      now,
      existing.id,
      org
    ).run()
    return c.json({ id: existing.id, created: false })
  }

  const id = uid()
  await c.env.DB.prepare(
    'INSERT INTO product_mappings (id, vendor_name, raw_ocr_text, corrected_name, corrected_brand, corrected_sku, corrected_pack_size, created_at, updated_at, org_id) VALUES (?,?,?,?,?,?,?,?,?,?)'
  ).bind(
    id,
    body.vendor_name.trim(),
    body.raw_ocr_text.trim(),
    body.corrected_name.trim(),
    body.corrected_brand?.trim() || '',
    body.corrected_sku?.trim() || '',
    body.corrected_pack_size?.trim() || '',
    now, now, org
  ).run()
  return c.json({ id, created: true })
})

// ─── Units: delete with usage check ──────────────────────────────
// DELETE /api/units/:id
// Without ?force=true: returns { warning, count, message } if unit is in use.
// With ?force=true: deletes regardless of usage.
app.delete('/api/units/:id', async (c) => {
  const id    = c.req.param('id')
  const force = c.req.query('force') === 'true'
  const org   = orgOf(c)

  const unit = await c.env.DB.prepare(`SELECT * FROM units WHERE id = ? AND org_id IS ?`)
    .bind(id, org).first<{ id: number; name: string; sort_order: number }>()
  if (!unit) return c.json({ error: 'Not found' }, 404)

  if (!force) {
    const usage = await c.env.DB.prepare(
      `SELECT COUNT(*) as count FROM product_entries WHERE pack_unit = ? AND org_id IS ?`
    ).bind(unit.name, org).first<{ count: number }>()
    const count = usage?.count ?? 0
    if (count > 0) {
      return c.json({ warning: true, count, message: `Used by ${count} product entries` })
    }
  }

  await c.env.DB.prepare(`DELETE FROM units WHERE id = ? AND org_id IS ?`).bind(id, org).run()
  return c.body(null, 204)
})

// DELETE /api/categories/:id  (mirrors /api/units/:id)
// Without ?force=true: returns { warning, count, message } if the category is
// still assigned to products. With ?force=true: deletes the master-list row
// regardless. Products keep their (now free-text) category string either way —
// deleting from the master list only removes it from the picker, it does not
// re-categorize existing products.
app.delete('/api/categories/:id', async (c) => {
  const id    = c.req.param('id')
  const force = c.req.query('force') === 'true'
  const org   = orgOf(c)

  const cat = await c.env.DB.prepare(`SELECT * FROM categories WHERE id = ? AND org_id IS ?`)
    .bind(id, org).first<{ id: number; name: string; sort_order: number }>()
  if (!cat) return c.json({ error: 'Not found' }, 404)

  if (!force) {
    const usage = await c.env.DB.prepare(
      `SELECT COUNT(*) as count FROM generic_products
         WHERE deleted_at IS NULL AND LOWER(TRIM(category)) = LOWER(TRIM(?)) AND org_id IS ?`
    ).bind(cat.name, org).first<{ count: number }>()
    const count = usage?.count ?? 0
    if (count > 0) {
      return c.json({ warning: true, count, message: `Used by ${count} products` })
    }
  }

  await c.env.DB.prepare(`DELETE FROM categories WHERE id = ? AND org_id IS ?`).bind(id, org).run()
  return c.body(null, 204)
})

// ─── Spending Breakdown ───────────────────────────────────────
// GET /api/spending-breakdown?from=YYYY-MM-DD&to=YYYY-MM-DD
// Only includes invoices with status = 'Closed' (approved).
// Defaults: from = first day of current month, to = today.
app.get('/api/spending-breakdown', async (c) => {
  const now = new Date()
  const todayStr = now.toISOString().split('T')[0]
  const firstOfMonth = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-01`

  const isoDateRe = /^\d{4}-\d{2}-\d{2}$/
  const isValidIsoDate = (s: string) => isoDateRe.test(s) && !isNaN(Date.parse(s))

  const fromRaw = (c.req.query('from') || '').trim()
  const toRaw   = (c.req.query('to')   || '').trim()

  if (fromRaw && !isValidIsoDate(fromRaw))
    return c.json({ error: `Invalid 'from' date: "${fromRaw}". Use YYYY-MM-DD.` }, 400)
  if (toRaw && !isValidIsoDate(toRaw))
    return c.json({ error: `Invalid 'to' date: "${toRaw}". Use YYYY-MM-DD.` }, 400)

  const from = fromRaw || firstOfMonth
  const to   = toRaw   || todayStr
  const org  = orgOf(c)

  // Aggregate invoice-level totals and other charges
  const totalsRow = await c.env.DB.prepare(`
    SELECT
      COUNT(*)                                              AS invoice_count,
      SUM(COALESCE(total, 0))                              AS grand_total,
      SUM(COALESCE(tax_gst, 0) + COALESCE(tax_pst, 0))    AS taxes,
      SUM(COALESCE(deposit, 0))                            AS deposits,
      SUM(COALESCE(delivery, 0))                           AS delivery,
      SUM(COALESCE(fuel_surcharge, 0))                     AS fuel_surcharge
    FROM invoices
    WHERE status = 'Closed'
      AND voided_at IS NULL
      AND invoice_date >= ?
      AND invoice_date <= ?
      AND org_id IS ?
  `).bind(from, to, org).first<{
    invoice_count: number
    grand_total:   number
    taxes:         number
    deposits:      number
    delivery:      number
    fuel_surcharge: number
  }>()

  const total         = totalsRow?.grand_total    ?? 0
  const invoice_count = totalsRow?.invoice_count  ?? 0

  // By vendor: sum each invoice's total (line items + all charges) per vendor
  const vendorRows = await c.env.DB.prepare(`
    SELECT vendor, SUM(COALESCE(total, 0)) AS amount
    FROM invoices
    WHERE status = 'Closed'
      AND voided_at IS NULL
      AND invoice_date >= ?
      AND invoice_date <= ?
      AND org_id IS ?
    GROUP BY vendor
    ORDER BY amount DESC
  `).bind(from, to, org).all<{ vendor: string; amount: number }>()

  // By category: the line's own product (by id, migration 0054) first, then —
  // only for lines with no id — the old name match via product_entries and
  // generic_products. A name that matches nothing is 'Uncategorized'.
  const categoryRows = await c.env.DB.prepare(`
    WITH line_cats AS (
      SELECT
        il.line_total,
        COALESCE(
          (SELECT gp.category FROM generic_products gp
            WHERE gp.id = il.generic_product_id AND gp.org_id IS ?),
          (SELECT gp.category
           FROM product_entries pe
           JOIN generic_products gp ON gp.id = pe.generic_product_id
           WHERE LOWER(TRIM(pe.generic_product_name)) = LOWER(TRIM(il.product_name))
             AND pe.org_id IS ? AND gp.org_id IS ?
           LIMIT 1),
          (SELECT gp.category
           FROM generic_products gp
           WHERE LOWER(TRIM(gp.name)) = LOWER(TRIM(il.product_name))
             AND gp.org_id IS ?
           LIMIT 1),
          'Uncategorized'
        ) AS category
      FROM invoice_lines il
      JOIN invoices i ON il.invoice_id = i.id
      WHERE i.status = 'Closed'
        AND i.voided_at IS NULL
        AND i.invoice_date >= ?
        AND i.invoice_date <= ?
        AND i.org_id IS ? AND il.org_id IS ?
    )
    SELECT category, SUM(COALESCE(line_total, 0)) AS amount
    FROM line_cats
    GROUP BY category
    ORDER BY amount DESC
  `).bind(org, org, org, org, from, to, org, org).all<{ category: string; amount: number }>()

  const round2 = (n: number) => Math.round(n * 100) / 100
  const pct    = (n: number) => total > 0 ? Math.round((n / total) * 1000) / 10 : 0

  const by_vendor = (vendorRows.results ?? []).map((r: { vendor: string; amount: number }) => ({
    vendor:     r.vendor ?? '',
    amount:     round2(r.amount ?? 0),
    percentage: pct(r.amount ?? 0),
  }))

  const by_category = (categoryRows.results ?? []).map((r: { category: string; amount: number }) => ({
    category:   r.category ?? '',
    amount:     round2(r.amount ?? 0),
    percentage: pct(r.amount ?? 0),
  }))

  return c.json({
    date_range: { from, to },
    total:         round2(total),
    invoice_count,
    by_category,
    by_vendor,
    other_charges_breakdown: {
      taxes:          round2(totalsRow?.taxes          ?? 0),
      deposits:       round2(totalsRow?.deposits       ?? 0),
      delivery:       round2(totalsRow?.delivery       ?? 0),
      fuel_surcharge: round2(totalsRow?.fuel_surcharge ?? 0),
    },
  })
})

// ─── Waste report ─────────────────────────────────────────────
// Two lists for a period, each priced by the rules that value a stock count
// (stockValuer), at the purchase price current on the day it happened:
//   · waste   — stock taken off with a waste reason (WASTE_REASONS): from Record
//               waste, from a recount, or from a line of a full count where a
//               reason was picked
//   · missing — lines of a submitted count that came up short with NO reason.
//               Nobody said it was waste, so it is not shown as waste; it is
//               shown as what it is, stock that is gone and unexplained.
// A count's lines belong to the count's own day (0062, else the day it was
// submitted) — the same day the P&L files the count under; a hand-recorded
// waste entry has only its UTC timestamp. Lines counted OVER are in neither list.
async function wasteReport(
  db: D1Database, org: string | null, valuer: ReturnType<typeof stockValuer>, periodStart: string, periodEnd: string,
  // The days whose COUNTS belong to the period. The P&L passes them one day on,
  // because it takes a count to be made before opening.
  countStart: string = periodStart, countEnd: string = periodEnd,
) {
  const codes = Object.keys(WASTE_REASONS)
  const logRows = await db.prepare(
    `SELECT l.item_id, l.item_type, l.item_name, l.change, l.reason_code, l.note,
            COALESCE(st.count_date, date(st.submitted_at), date(l.moved_at)) AS d, inv.unit AS unit, inv.category AS category
       FROM stock_log l
       LEFT JOIN stock_takes st ON st.id = l.stock_take_id AND st.org_id IS ?1
       LEFT JOIN inventory inv ON inv.id = l.inventory_id AND inv.org_id IS ?1
      WHERE l.org_id IS ?1 AND l.change < 0
        AND l.reason_code IN (${codes.map((_, i) => `?${i + 6}`).join(',')})
        AND ((st.id IS NULL     AND COALESCE(st.count_date, date(st.submitted_at), date(l.moved_at)) BETWEEN ?2 AND ?3)
          OR (st.id IS NOT NULL AND COALESCE(st.count_date, date(st.submitted_at), date(l.moved_at)) BETWEEN ?4 AND ?5))
      ORDER BY d DESC, l.moved_at DESC LIMIT 500`,
  ).bind(org, periodStart, periodEnd, countStart, countEnd, ...codes).all<{
    item_id: string; item_type: string; item_name: string; change: number; reason_code: string; note: string | null
    d: string; unit: string | null; category: string | null
  }>()

  const worth = async (r: { item_id: string; item_type: string; category: string | null; unit: string | null }, qty: number, day: string) => {
    const v = await valuer.valueRows([{
      item_id: r.item_id, item_type: r.item_type, category: r.category || '', unit: r.unit || '', counted_qty: qty,
    }], day)
    return round2(v.food + v.beverage)
  }

  const entries = []
  const byReason = new Map<string, { code: string; label: string; value: number; count: number }>()
  for (const r of (logRows.results ?? [])) {
    const qty = Math.abs(Number(r.change) || 0)
    const value = await worth(r, qty, r.d)
    entries.push({ date: r.d, item_name: r.item_name, qty, unit: r.unit || '', reason: WASTE_REASONS[r.reason_code], value, note: r.note || '' })
    const g = byReason.get(r.reason_code) ?? { code: r.reason_code, label: WASTE_REASONS[r.reason_code], value: 0, count: 0 }
    g.value = round2(g.value + value); g.count += 1
    byReason.set(r.reason_code, g)
  }

  const shortRows = await db.prepare(
    `SELECT i.item_id, i.item_type, i.item_name, i.category, i.unit, i.expected_qty, i.counted_qty,
            COALESCE(t.count_date, date(t.submitted_at)) AS d
       FROM stock_take_items i
       JOIN stock_takes t ON t.id = i.stock_take_id AND t.org_id IS ?1
      WHERE i.org_id IS ?1 AND t.status = 'submitted' AND t.submitted_at IS NOT NULL
        AND i.counted_qty IS NOT NULL AND ROUND(i.counted_qty - i.expected_qty, 6) < 0
        AND COALESCE(i.reason_code, '') = ''
        AND COALESCE(t.count_date, date(t.submitted_at)) BETWEEN ?2 AND ?3
      ORDER BY d DESC, i.item_name COLLATE NOCASE LIMIT 500`,
  ).bind(org, countStart, countEnd).all<{
    item_id: string; item_type: string; item_name: string; category: string | null; unit: string | null
    expected_qty: number; counted_qty: number; d: string
  }>()
  const missing = []
  for (const r of (shortRows.results ?? [])) {
    const qty = Math.round(((Number(r.expected_qty) || 0) - (Number(r.counted_qty) || 0)) * 1e6) / 1e6
    missing.push({
      date: r.d, item_name: r.item_name, unit: r.unit || '',
      expected_qty: Number(r.expected_qty) || 0, counted_qty: Number(r.counted_qty) || 0, qty,
      value: await worth(r, qty, r.d),
    })
  }

  const sum = (list: { value: number }[]) => round2(list.reduce((s, e) => s + e.value, 0))
  return {
    total: sum(entries),
    by_reason: [...byReason.values()].sort((a, b) => b.value - a.value),
    entries,
    missing: { total: sum(missing), entries: missing },
  }
}

// ─── Valuing counted stock ────────────────────────────────────
// What a stock count (or any list of counted quantities) is worth. One
// implementation for the P&L's true COGS and for the count history on the
// Stock Take page, so the two can never show different values for the same
// shelf. Lifted out of /api/pnl unchanged; everything is fetched lazily and
// once per request.
type StockQtyRow = { item_id: string; item_type: string; category: string; unit: string; counted_qty: number }
function stockValuer(db: D1Database, org: string | null) {
  // Everything needed to price a count, fetched once per request and shared by
  // the opening and closing takes. Lazy, so a P&L that never reaches the COGS
  // branch pays nothing for it.
  let _pricing: Promise<{
    catType: Map<string, string>
    entries: Map<string, { cost_per_unit: number; pack_unit: string; purchase_date: string; created_at: string }[]>
    avgWeight: Map<string, number | null>
    subUnit: Map<string, SubUnit | null>
    prodCat: Map<string, string>
  }> | null = null
  const pricingCtx = () => (_pricing ??= (async () => {
    const [catRows, entryRows, prodRows] = await Promise.all([
      db.prepare(`SELECT name, type FROM categories WHERE org_id IS ?`).bind(org).all<{ name: string; type: string }>(),
      db.prepare(
        `SELECT generic_product_id, cost_per_unit, pack_unit, purchase_date, created_at
           FROM product_entries WHERE org_id IS ? AND voided_at IS NULL
          ORDER BY rowid DESC`
      ).bind(org).all<{ generic_product_id: string; cost_per_unit: number; pack_unit: string; purchase_date: string; created_at: string }>(),
      db.prepare(`SELECT id, avg_weight_per_unit, sub_unit_name, sub_unit_qty, category FROM generic_products WHERE org_id IS ?`)
        .bind(org).all<{ id: string; avg_weight_per_unit: number | null; sub_unit_name: string | null; sub_unit_qty: number | null; category: string | null }>(),
    ])

    const catType = new Map<string, string>()
    for (const r of (catRows.results ?? [])) catType.set(String(r.name || '').trim().toLowerCase(), r.type || 'food')

    // Newest purchase first, so "latest on or before a date" is the first match.
    const entries = new Map<string, any[]>()
    for (const e of (entryRows.results ?? [])) {
      if (!entries.has(e.generic_product_id)) entries.set(e.generic_product_id, [])
      entries.get(e.generic_product_id)!.push(e)
    }
    for (const list of entries.values()) {
      // Rows arrive most recently entered first and the sort is stable, so two
      // purchases on the same day stay in that order: entered last = latest.
      list.sort((a, b) => (b.purchase_date || '').localeCompare(a.purchase_date || ''))
    }

    const avgWeight = new Map<string, number | null>()
    const subUnit = new Map<string, SubUnit | null>()
    // Raw materials reached by exploding a batch or a packed product arrive with
    // no category of their own — a stock_take_items row carries one, a recipe
    // line does not — so food/beverage has to come from the product itself.
    const prodCat = new Map<string, string>()
    for (const p of (prodRows.results ?? [])) {
      avgWeight.set(p.id, p.avg_weight_per_unit != null ? Number(p.avg_weight_per_unit) : null)
      subUnit.set(p.id, subUnitOf(p))
      prodCat.set(p.id, String(p.category || ''))
    }
    return { catType, entries, avgWeight, subUnit, prodCat }
  })())

  // Recipes and finished-product BOMs, for valuing counted prep. Lazy and
  // memoized like pricingCtx — a P&L with no prep counted never reads them.
  let _explode: Promise<ExplodeCtx> | null = null
  const explodeCtx = () => (_explode ??= buildExplodeCtx(db, org))

  // Value one stock take's raw-material counts, grouped into food/beverage.
  // asOfDate prices each product at its most recent purchase on/before that date.
  //
  // The count and the price are in DIFFERENT UNITS and must be reconciled before
  // multiplying: counted_qty is in the bin's unit, cost_per_unit is per the
  // *pack* unit it was invoiced in. Potatoes invoiced at $1.65/lb and counted as
  // 50 kg in the walk-in are worth $181.50, not the $82.50 a straight multiply
  // gives — and unlike prepped stock, this error does not cancel between the
  // opening and closing takes, because it scales with what is on hand. The
  // Inventory page has always converted here (invConvertUnitCost); this valuation
  // did not, so the two disagreed about the same shelf.
  const valueTake = async (takeId: string, asOfDate: string) => {
    const rows = await db.prepare(
      `SELECT item_id, item_type, category, unit, counted_qty
         FROM stock_take_items
        WHERE stock_take_id = ? AND counted_qty IS NOT NULL AND org_id IS ?`
    ).bind(takeId, org).all<StockQtyRow>()
    return valueRows(rows.results ?? [], asOfDate)
  }

  // The same valuation for any list of quantities, not only a whole count —
  // the count history uses it to say what a count's differences were worth, by
  // the rules that value the count itself.
  const valueRows = async (rowList: StockQtyRow[], asOfDate: string) => {
    const { catType, entries, avgWeight, subUnit, prodCat } = await pricingCtx()

    let f = 0, b = 0

    // Price one raw-material quantity into the food/beverage totals. Shared by
    // the counted raw materials and by the raw materials found inside counted
    // prep, so both are valued by identical rules.
    const priceInto = (productId: string, qty: number, unit: string, category: string) => {
      if (!(qty > 0)) return

      const list = entries.get(productId) || []
      // Same precedence the SQL used: newest purchase on or before the take's
      // date, else the newest known purchase at all.
      const dated = list.find(e => e.purchase_date && e.purchase_date <= asOfDate)
      const entry = dated || list[0]
      if (!entry) return

      const rate = Number(entry.cost_per_unit) || 0
      if (!(rate > 0)) return

      const binUnit = String(unit || '').trim()
      const packUnit = String(entry.pack_unit || '').trim()
      // A pair that cannot be bridged (a 'case' price against a kg count) keeps
      // the unconverted figure rather than dropping to zero — no worse than
      // before, and zeroing it would understate closing stock and overstate COGS.
      const converted = (binUnit && packUnit)
        ? convertUnitCost(rate, packUnit, binUnit, avgWeight.get(productId) ?? null, subUnit.get(productId) ?? null)
        : null
      const val = qty * (converted ?? rate)

      const type = catType.get(String(category || '').trim().toLowerCase()) || 'food'
      if (type === 'beverage') b += val
      else if (type === 'supplies') { /* supplies aren't part of COGS */ }
      else f += val
    }

    const counted = rowList.filter(r => (Number(r.counted_qty) || 0) > 0)

    // Prep and packed stock are valued by what went INTO them, because nobody
    // ever invoiced a tub of sauce. Before this they were counted and then
    // priced at zero, so every kilo of prep in the walk-in was invisible to
    // closing stock and inflated COGS by its whole value.
    const hasPrep = counted.some(r => r.item_type !== 'raw_material')
    const ctx = hasPrep ? await explodeCtx() : null

    for (const r of counted) {
      const qty = Number(r.counted_qty) || 0

      if (r.item_type === 'raw_material') {
        priceInto(r.item_id, qty, r.unit, r.category)
        continue
      }

      for (const d of explodeToRawMaterials(r.item_type, r.item_id, qty, r.unit, ctx!)) {
        priceInto(d.item_id, d.qty, d.unit, prodCat.get(d.item_id) || '')
      }
    }

    return { food: f, beverage: b }
  }

  return { valueTake, valueRows }
}

// Are the till sales imported for every day a..b? True when the days sit inside
// one run of committed, un-voided imports that took stock off day by day. Two
// files up to two days apart count as one run (a day the restaurant is closed
// has no sales, so a file starts after it). An import that moved no stock, or a
// very large one whose movements were collapsed into one line for the whole
// file, says nothing about a given day and is left out.
async function salesCover(db: D1Database, org: string | null, a: string, b: string): Promise<boolean> {
  const rows = await db.prepare(
    `SELECT i.period_start AS s, i.period_end AS e FROM pos_imports i
      WHERE i.org_id IS ?1 AND i.status = 'Closed' AND i.voided_at IS NULL
        AND i.period_start != '' AND i.period_end >= ?2 AND i.period_start <= ?3
        AND EXISTS (SELECT 1 FROM stock_log l
                     WHERE l.pos_import_id = i.id AND l.org_id IS ?1 AND l.note LIKE 'Sold on %')
      ORDER BY i.period_start`,
  ).bind(org, shiftDay(a, -40), shiftDay(b, 3)).all<{ s: string; e: string }>()
  let runStart = '', runEnd = ''
  for (const r of (rows.results ?? [])) {
    if (runEnd && r.s <= shiftDay(runEnd, 3)) { if (r.e > runEnd) runEnd = r.e }
    else {
      if (runStart && runStart <= a && runEnd >= b) return true
      runStart = r.s; runEnd = r.e
    }
  }
  return !!runStart && runStart <= a && runEnd >= b
}

// Stock recorded as leaving the shelf on the days a..b, per bin, as positive
// quantities ready for stockValuer().valueRows: what committed sales imports
// took off, and waste recorded by hand. Count lines are not in it (a count is
// where the estimate starts from, or what will correct it).
async function stockUsedBetween(db: D1Database, org: string | null, a: string, b: string) {
  const codes = Object.keys(WASTE_REASONS)
  const rows = await db.prepare(
    `SELECT l.item_id, l.item_type, inv.unit AS unit, inv.category AS category, SUM(l.change) AS chg
       FROM stock_log l
       LEFT JOIN pos_imports i ON i.id = l.pos_import_id AND i.org_id IS ?1
       LEFT JOIN inventory inv ON inv.id = l.inventory_id AND inv.org_id IS ?1
      WHERE l.org_id IS ?1 AND date(l.moved_at) BETWEEN ?2 AND ?3
        AND ((COALESCE(l.pos_import_id, '') != '' AND i.status = 'Closed' AND i.voided_at IS NULL)
          OR (COALESCE(l.pos_import_id, '') = '' AND COALESCE(l.stock_take_id, '') = '' AND l.change < 0
              AND l.reason_code IN (${codes.map((_, n) => `?${n + 4}`).join(',')})))
      GROUP BY l.item_id, l.item_type, inv.unit, inv.category`,
  ).bind(org, a, b, ...codes).all<{ item_id: string; item_type: string; unit: string | null; category: string | null; chg: number }>()
  return (rows.results ?? []).map(r => ({
    item_id: r.item_id, item_type: r.item_type, category: r.category || '', unit: r.unit || '',
    counted_qty: -(Number(r.chg) || 0),
  }))
}

// A real calendar day written YYYY-MM-DD (2026-02-30 is not one).
function isRealDay(v: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false
  const t = Date.parse(`${v}T00:00:00Z`)
  return !isNaN(t) && new Date(t).toISOString().slice(0, 10) === v
}

// A YYYY-MM-DD day moved by n days.
function shiftDay(ymd: string, n: number): string {
  return new Date(Date.parse(`${ymd}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10)
}

// GET /api/pnl/count-days  →  { data: ['2026-09-14', '2026-09-07', …] }
// The days of the submitted FULL counts, newest first: what the P&L page builds
// its "Between counts" list from. Days only, so nothing is valued here.
app.get('/api/pnl/count-days', async (c) => {
  const org = orgOf(c)
  const rows = await c.env.DB.prepare(
    `SELECT DISTINCT ${STOCK_TAKE_DAY} AS d FROM stock_takes
      WHERE status = 'submitted' AND kind = 'full' AND submitted_at IS NOT NULL AND org_id IS ?
      ORDER BY d DESC LIMIT 120`,
  ).bind(org).all<{ d: string }>()
  return c.json({ data: (rows.results ?? []).map(r => r.d).filter(Boolean) })
})

// ─── P&L: invoice-derived cost side for a period ──────────────
// Returns the cost figures the app can compute from data it owns (invoices),
// split by category TYPE (food / beverage / supplies via the categories table).
// Sales + manual overheads live in sales_monthly / operating_expenses and are
// loaded by the frontend via generic CRUD — this endpoint is only the costs.
//
// Cost model (Phase 1): "cost = what you purchased in the period" — line totals
// of Closed, non-voided invoices dated in it. Not stock-take-adjusted COGS.
app.get('/api/pnl', async (c) => {
  const org = orgOf(c)
  const now = new Date()
  const currentMonth = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`
  const monthRaw = (c.req.query('month') || '').trim()
  const fromRaw  = (c.req.query('from')  || '').trim()
  const toRaw    = (c.req.query('to')    || '').trim()

  // The period is an inclusive range of WHOLE months (YYYY-MM..YYYY-MM). Whole
  // months because sales and one-off overheads are stored per month — a partial
  // month could only be prorated, which would invent precision. `month=` (a
  // single month) is still accepted: the Home tile uses it.
  const from = fromRaw || toRaw || monthRaw || currentMonth
  const to   = toRaw   || fromRaw || monthRaw || currentMonth
  // Exact dates (YYYY-MM-DD for BOTH ends) are the one exception, added
  // 2026-10-12 for the P&L's short view: a week between two stock counts, or any
  // two dates. Only what has its own day is exact there (invoices, imported till
  // sales, counts), and the page shows only that: the per-month figures (typed
  // sales, fixed and one-off costs) are never split into days.
  const byDay = isRealDay(from) && isRealDay(to)
  for (const [name, value] of [['from', from], ['to', to]] as const) {
    if (!byDay && !/^\d{4}-\d{2}$/.test(value))
      return c.json({ error: `Invalid '${name}': "${value}". Use YYYY-MM, or YYYY-MM-DD for both.` }, 400)
  }
  // How much of a stored date the period is compared against: the month, or the day.
  const dLen = byDay ? 10 : 7
  // 'YYYY-MM' sorts lexicographically, so a plain string compare orders months.
  if (to < from)
    return c.json({ error: `'to' (${to}) is before 'from' (${from}).` }, 400)

  // Cost by category TYPE. Resolve each invoice line's real category from
  // generic_products (the line's own product id first — migration 0054 — then,
  // for lines with no id, the product_entries name match, then direct name
  // match, then the line's own category), map that category → its type,
  // defaulting an unknown/unmatched category to 'food' (same convention as the
  // Inventory buckets). Only Closed, non-voided invoices dated in the month.
  const costRowsFor = (len: number, a: string, b: string) => c.env.DB.prepare(`
    WITH line_cats AS (
      SELECT
        il.line_total AS amt,
        COALESCE(
          (SELECT gp.category FROM generic_products gp
            WHERE gp.id = il.generic_product_id AND gp.org_id IS ?),
          (SELECT gp.category FROM product_entries pe
             JOIN generic_products gp ON gp.id = pe.generic_product_id
            WHERE LOWER(TRIM(pe.generic_product_name)) = LOWER(TRIM(il.product_name))
              AND pe.org_id IS ? AND gp.org_id IS ? LIMIT 1),
          (SELECT gp.category FROM generic_products gp
            WHERE LOWER(TRIM(gp.name)) = LOWER(TRIM(il.product_name))
              AND gp.org_id IS ? LIMIT 1),
          il.category,
          ''
        ) AS category
      FROM invoice_lines il
      JOIN invoices i ON il.invoice_id = i.id
      WHERE i.status = 'Closed'
        AND i.voided_at IS NULL
        AND substr(i.invoice_date, 1, ${len}) BETWEEN ? AND ?
        AND i.org_id IS ? AND il.org_id IS ?
    )
    SELECT
      COALESCE(
        (SELECT c.type FROM categories c
          WHERE LOWER(TRIM(c.name)) = LOWER(TRIM(line_cats.category))
            AND c.org_id IS ? LIMIT 1),
        'food'
      ) AS type,
      TRIM(line_cats.category) AS category,
      SUM(COALESCE(amt, 0)) AS amount
    FROM line_cats
    GROUP BY type, category
  `).bind(org, org, org, org, a, b, org, org, org).all<{ type: string; category: string; amount: number }>()
  const typeRows = await costRowsFor(dLen, from, to)

  // Grouped by category as well as type so the statement can break the supplies
  // line down. Six built-in categories roll into it — packaging, disposables,
  // cleaning chemicals, linen, smallwares, office — and a single line labelled
  // for two of them reads as though the other four are missing from the P&L.
  // The type totals are unchanged: they are these rows summed.
  let food = 0, beverage = 0, supplies = 0
  const suppliesByCat = new Map<string, number>()
  // How much food cost is not really classified. Unmatched categories default to
  // 'food' (below and in the SQL), so a half-categorised invoice run shows up as
  // an alarming food-cost percentage with nothing on screen explaining why.
  //
  // Blank is NOT the only case, and it is not even the common one: inferCategory
  // returns 'Other' for every invoice line its keyword rules can't identify, so
  // 'Other' is where unrecognised items actually collect — a mop and a box of
  // gloves land there and are then counted as food. Counting blank alone made
  // the note miss exactly the population it exists to describe. 'Ingredients' is
  // the retired legacy value. Same placeholder set as the invoice import path
  // treats as "not really answered".
  //
  // Note this only widens what is REPORTED. Where the money lands is unchanged —
  // 'Other' still counts as food. Re-bucketing it would silently restate every
  // month a customer has already read.
  const PLACEHOLDER_CATEGORIES = new Set(['', 'other', 'ingredients'])
  let foodUncategorized = 0
  for (const r of (typeRows.results ?? [])) {
    const amt = r.amount ?? 0
    const cat = String(r.category || '').trim()
    if (r.type === 'beverage') beverage += amt
    else if (r.type === 'supplies') {
      supplies += amt
      const key = cat || 'Uncategorized'
      suppliesByCat.set(key, (suppliesByCat.get(key) ?? 0) + amt)
    } else {
      food += amt
      if (PLACEHOLDER_CATEGORIES.has(cat.toLowerCase())) foodUncategorized += amt
    }
  }

  // Invoice-level surcharges that are real running costs (delivery + fuel).
  // Refundable deposits are intentionally excluded from the P&L, and so is
  // GST/HST, which a business claims back. PST is a cost — see pstRow below.
  const feeRow = await c.env.DB.prepare(`
    SELECT SUM(COALESCE(delivery, 0) + COALESCE(fuel_surcharge, 0)) AS fees
    FROM invoices
    WHERE status = 'Closed' AND voided_at IS NULL
      AND substr(invoice_date, 1, ${dLen}) BETWEEN ? AND ?
      AND org_id IS ?
  `).bind(from, to, org).first<{ fees: number }>()

  // Expense invoices (utilities, rent, insurance…): total by expense_category
  // for the month. These are operating costs, not COGS, and have no line items.
  const expRows = await c.env.DB.prepare(`
    SELECT COALESCE(NULLIF(TRIM(expense_category), ''), 'Other') AS category,
           -- The bill's total less its GST/HST (2026-10-12): that tax is claimed
           -- back, so it is not a cost. Any PST on the bill stays in, being one.
           -- Never below zero, whatever was typed in the GST box.
           SUM(COALESCE(total, 0) - MIN(MAX(COALESCE(tax_gst, 0), 0), MAX(COALESCE(total, 0), 0))) AS amount
    FROM invoices
    WHERE invoice_kind = 'expense' AND status = 'Closed' AND voided_at IS NULL
      AND substr(invoice_date, 1, ${dLen}) BETWEEN ? AND ?
      AND org_id IS ?
    GROUP BY category
    ORDER BY amount DESC
  `).bind(from, to, org).all<{ category: string; amount: number }>()

  // Provincial sales tax on purchases (2026-10-12, the user's decision). Unlike
  // GST/HST it is not claimed back, so it is money spent: its own line under the
  // running costs, never inside food cost (ingredients mostly carry none, and
  // it would move the food cost % for a reason that is not food). Supplier
  // invoices only: an expense bill's PST is already inside that bill's amount.
  // Known limit: the invoice reader files Quebec's QST in the same box, and QST
  // IS claimed back — a Quebec account would need a switch to leave this out.
  const pstRow = await c.env.DB.prepare(`
    SELECT SUM(COALESCE(tax_pst, 0)) AS pst
    FROM invoices
    WHERE status = 'Closed' AND voided_at IS NULL
      AND COALESCE(invoice_kind, '') != 'expense'
      AND substr(invoice_date, 1, ${dLen}) BETWEEN ? AND ?
      AND org_id IS ?
  `).bind(from, to, org).first<{ pst: number }>()

  // Invoices dated in the period that are NOT yet Closed. Every cost query above
  // filters status='Closed', so these are silently absent from the statement —
  // and their absence makes the P&L look BETTER than reality (costs missing,
  // profit overstated). That is the wrong direction to be quiet about, so the
  // count comes back and the page says so. Voided invoices are genuinely
  // excluded and are not counted here.
  const pendingRow = await c.env.DB.prepare(`
    SELECT COUNT(*) AS n, SUM(COALESCE(total, 0)) AS amount
    FROM invoices
    WHERE status <> 'Closed' AND voided_at IS NULL
      AND substr(invoice_date, 1, ${dLen}) BETWEEN ? AND ?
      AND org_id IS ?
  `).bind(from, to, org).first<{ n: number; amount: number }>()

  const round2 = (n: number) => Math.round((n || 0) * 100) / 100

  // ── True COGS (stock-take adjusted) ──────────────────────────
  // Optional, "accurate mode" cost basis. Classic retail formula, per category
  // type: COGS = opening stock + purchases − closing stock. Turns lumpy
  // purchases into the cost of what was actually consumed.
  //   opening = value of the latest submitted stock take on or before the first day
  //   closing = value of the latest submitted stock take on or before the day after the last
  //   (a count is the shelf before opening that day — see below)
  // A snapshot is valued from counted quantities × each product's cost per unit
  // as of that take's date (falling back to the latest known cost), with the
  // count converted into the unit that cost is quoted in — see valueTake.
  // Counted prep (a batch) and packed stock (a finished product) are valued by
  // what went INTO them, via explodeToRawMaterials, because nobody ever invoiced
  // a tub of sauce. They used to be counted and then priced at zero. If either
  // bracketing take is missing, `cogs.available` is false and the frontend stays
  // on the purchases basis.
  //
  // This is computed at READ time and nothing is stored, so the change re-values
  // every historical period the moment it ships. Accepted deliberately (2026-08-03,
  // user's call): every account carrying stock takes today is a test account, and
  // a cutoff date would be permanent complexity guarding history that does not
  // exist. If real customers ever need their reported months frozen, the answer
  // is to store the valuation at submit time, not to special-case a date here.
  const periodStart = byDay ? from : `${from}-01`              // first day of first month
  const [ty, tm] = to.split('-').map(Number)
  const periodEnd = byDay ? to : `${to}-${String(new Date(Date.UTC(ty, tm, 0)).getUTCDate()).padStart(2, '0')}`  // last day of last month

  // Which counts bracket the period. A count is taken to be made BEFORE OPENING
  // (the user's decision, 2026-10-12: a Monday count, then a Monday to Sunday
  // week): the count of a day is the shelf at the START of that day. So the
  // latest count on or before the FIRST day opens the period, and the latest
  // count on or before the day AFTER the last day closes it. Counts on 7 and
  // 14 Sep bracket 7..13 Sep exactly; a count on 1 Oct closes September and
  // opens October. One rule for whole months and exact dates. (Until that day
  // whole months took a count as the END of its day, which only differed for a
  // count dated the 1st: it sat inside its month instead of opening it.)
  const openBefore = shiftDay(periodStart, 1)
  const closeLimit = shiftDay(periodEnd, 1)

  // Only FULL counts bracket a period (kind, 0063): a one-item recount from the
  // Inventory page is a count too, but of one shelf line, not of the stock.
  // A count belongs to the day on the restaurant's own clock (count_date, 0062),
  // not the UTC day of submitted_at: an evening count on the 30th in Vancouver
  // is already the 1st in UTC. Counts from before 0062 have only the UTC day.
  const closingTake = await c.env.DB.prepare(`
    SELECT id, COALESCE(count_date, date(submitted_at)) AS d FROM stock_takes
    WHERE status = 'submitted' AND kind = 'full' AND submitted_at IS NOT NULL AND COALESCE(count_date, date(submitted_at)) <= ?
      AND org_id IS ?
    ORDER BY d DESC, submitted_at DESC LIMIT 1
  `).bind(closeLimit, org).first<{ id: string; d: string }>()

  const openingTake = await c.env.DB.prepare(`
    SELECT id, COALESCE(count_date, date(submitted_at)) AS d FROM stock_takes
    WHERE status = 'submitted' AND kind = 'full' AND submitted_at IS NOT NULL AND COALESCE(count_date, date(submitted_at)) < ?
      AND org_id IS ?
    ORDER BY d DESC, submitted_at DESC LIMIT 1
  `).bind(openBefore, org).first<{ id: string; d: string }>()

  const valuer = stockValuer(c.env.DB, org)
  const { valueTake } = valuer

  // True COGS is a Pro feature. An Essential account normally has no stock takes
  // to bracket the period anyway, but one that was downgraded from Pro still has
  // its history — so gate explicitly rather than relying on the data being
  // absent. Reported as its own reason so the UI can offer an upgrade instead of
  // "go and do a stock take", which they cannot do on this plan.
  const pnlUser = c.get('user') as SessionUser | undefined
  const trueCogsAllowed = !pnlUser
    || pnlUser.role === 'super_admin'
    || planFeatures(pnlUser.org_plan).has('true_cogs')

  // Available only when we have a beginning count (before the period) AND an
  // ending count that actually falls inside the period (not one from before it).
  // (The closing count must be a later one than the opening count.)
  const closingInPeriod = !!closingTake && closingTake.d > periodStart
  const cogsAvailable = trueCogsAllowed
    && !!openingTake && closingInPeriod
  let cogs: Record<string, unknown> = {
    available: false,
    reason: !trueCogsAllowed
      ? 'upgrade_required'                      // Pro feature, not a missing count
      : !closingInPeriod
      ? 'no_closing_take'                       // no stock take within the period
      : !openingTake ? 'no_opening_take'        // none before the period start
      : 'ok',
  }
  if (cogsAvailable) {
    const opening = await valueTake(openingTake!.id, openingTake!.d)
    const closing = await valueTake(closingTake!.id, closingTake!.d)

    // ── Carrying a count forward to the edge of the period (2026-10-12) ──
    // A restaurant that counts on Mondays has no count on the 1st, so the month
    // used to close on its last Monday while carrying ALL its purchases: food
    // delivered after that count read as used (26.6% one month, 9.4% the next).
    // When a count is not on the edge, the shelf there is estimated:
    //     the count + what was bought since − what was recorded as used since
    // "used" being the stock a sales import took off and waste recorded by hand.
    // Only when the till sales for every one of those days are imported
    // (salesCover): without them nothing says what was used, and the estimate
    // would read every delivery as still on the shelf. Then the count stands as
    // it is, as before, and `*_gap` tells the page to say so. Both ends follow
    // the same rule, so one month's closing figure is the next month's opening.
    // What it cannot see: stock lost with no record, until the next count.
    const carry = async (take: { d: string }, value: { food: number; beverage: number }, edge: string) => {
      if (take.d >= edge) return { value, estimate: null, gap: null }
      const a = take.d, b = shiftDay(edge, -1)
      if (!await salesCover(c.env.DB, org, a, b)) return { value, estimate: null, gap: { from: a, to: b } }
      let boughtFood = 0, boughtBev = 0
      for (const r of ((await costRowsFor(10, a, b)).results ?? [])) {
        if (r.type === 'beverage') boughtBev += r.amount ?? 0
        else if (r.type !== 'supplies') boughtFood += r.amount ?? 0
      }
      const used = await valuer.valueRows(await stockUsedBetween(c.env.DB, org, a, b), b)
      return {
        value: { food: value.food + boughtFood - used.food, beverage: value.beverage + boughtBev - used.beverage },
        estimate: { from: a, to: b, bought: round2(boughtFood + boughtBev), used: round2(used.food + used.beverage) },
        gap: null,
      }
    }
    let open = { value: opening, estimate: null as any, gap: null as any }
    let close = { value: closing, estimate: null as any, gap: null as any }
    // Fail-soft: a statement on the counts as they stand is still a statement.
    try {
      open  = await carry(openingTake!, opening, periodStart)
      close = await carry(closingTake!, closing, shiftDay(periodEnd, 1))
    } catch (e) { console.error('count carry-forward failed', e); open = { value: opening, estimate: null, gap: null }; close = { value: closing, estimate: null, gap: null } }

    cogs = {
      available:     true,
      opening_date:  openingTake!.d,
      closing_date:  closingTake!.d,
      opening_food:     round2(open.value.food),
      opening_beverage: round2(open.value.beverage),
      closing_food:     round2(close.value.food),
      closing_beverage: round2(close.value.beverage),
      food_cogs:     round2(food + open.value.food - close.value.food),
      beverage_cogs: round2(beverage + open.value.beverage - close.value.beverage),
      // { from, to, bought, used } when that end was carried forward from its count.
      opening_estimate: open.estimate,
      closing_estimate: close.estimate,
      // { from, to } when the count is not on the edge and could not be carried.
      opening_gap: open.gap,
      closing_gap: close.gap,
    }
  }

  // ── Waste, and stock that went missing with no reason ────────
  // Explains part of the cost above; it is never added to it. Stock lost is
  // already inside true COGS (the closing count found less), so charging it
  // again would count it twice. Fail-soft: a P&L without this block is still a
  // P&L, a P&L that 500s because of it is not.
  let waste: Awaited<ReturnType<typeof wasteReport>> | null = null
  // A count made before opening on the day after the period is the one that
  // found what went missing during it, so its lines belong here, and the count
  // that opened the period belongs to the days before: counts are read one day on.
  if (trueCogsAllowed) {
    try { waste = await wasteReport(c.env.DB, org, valuer, periodStart, periodEnd, shiftDay(periodStart, 1), shiftDay(periodEnd, 1)) }
    catch (e) { console.error('waste report failed', e) }
  }

  // ── Imported POS revenue, per month ──────────────────────────
  // DERIVED, never written into sales_monthly. Two writers of one number is the
  // bug: sales_monthly stays purely the hand-typed figure, and this is purely
  // what the till reported. Which of the two the P&L shows is decided in the
  // frontend from revenue_source, so voiding an import flips a month back to
  // the typed figure on its own — this query simply stops returning it.
  //
  // The category join is the first real use of the food/beverage split reserved
  // in 0022. Unmatched categories fall to food, which is what /api/pnl already
  // does for invoice lines.
  const impRows = await c.env.DB.prepare(`
    SELECT substr(l.sold_date, 1, 7) AS period,
           SUM(l.net_sales)          AS net,
           SUM(l.gross_sales)        AS gross,
           l.pos_category            AS pos_category,
           cat.type                  AS cat_type,
           COUNT(*)                  AS lines
      FROM pos_sale_lines l
      JOIN pos_imports i ON i.id = l.import_id
      LEFT JOIN categories cat
             ON LOWER(TRIM(cat.name)) = LOWER(TRIM(l.pos_category))
            AND cat.org_id IS ?
     WHERE l.voided_at IS NULL
       AND i.status = 'Closed'
       AND i.voided_at IS NULL
       AND substr(l.sold_date, 1, ${dLen}) BETWEEN ? AND ?
       AND l.org_id IS ?
       AND i.org_id IS ?
     GROUP BY period, l.pos_category, cat.type
  `).bind(org, from, to, org, org).all()

  const salesByMonth: Record<string, any> = {}
  let importedTotal = 0
  for (const r of (impRows.results ?? []) as any[]) {
    // One row per till category now, so add up rather than assign.
    const m = (salesByMonth[r.period] ??= { imported_net: 0, imported_gross: 0, food: 0, beverage: 0, lines: 0 })
    const net = Number(r.net) || 0
    m.imported_net   += net
    m.imported_gross += Number(r.gross) || 0
    m.lines          += Number(r.lines) || 0
    if (isDrinkSale(r.cat_type, r.pos_category)) m.beverage += net
    else m.food += net
    importedTotal += net
  }
  for (const m of Object.values(salesByMonth)) {
    for (const k of ['imported_net', 'imported_gross', 'food', 'beverage']) m[k] = round2(m[k])
  }

  return c.json({
    from,
    to,
    month: (!byDay && from === to) ? from : undefined,
    by_day: byDay,
    sales: { by_month: salesByMonth, imported_total: round2(importedTotal) },
    food_cost:     round2(food),
    beverage_cost: round2(beverage),
    supplies_cost: round2(supplies),
    // Biggest first — the breakdown is there to answer "what IS this?", and the
    // largest contributor answers it fastest.
    supplies_breakdown: [...suppliesByCat.entries()]
      .map(([category, amount]) => ({ category, amount: round2(amount) }))
      .filter(r => r.amount !== 0)
      .sort((a, b) => b.amount - a.amount),
    food_uncategorized: round2(foodUncategorized),
    pending_invoices: {
      count:  Number(pendingRow?.n ?? 0),
      amount: round2(pendingRow?.amount ?? 0),
    },
    invoice_fees:  round2(feeRow?.fees ?? 0),
    purchase_pst:  round2(pstRow?.pst ?? 0),
    expense_invoices: (expRows.results ?? []).map(r => ({
      category: r.category ?? 'Other',
      amount:   round2(r.amount ?? 0),
    })),
    cogs,
    waste,
  })
})

export default app