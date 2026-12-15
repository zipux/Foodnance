# Accounts, sign-in, invites, roles and plans

> Moved word for word from `CLAUDE.md` on 2026-12-14, so "above" and "below" may point to another file in `docs/notes/`.

### Forgotten password (added 2026-09-21, migration `0051`)

Sign-in page → **Forgot password?** emails a single-use link to `/reset-password`;
the **fifth consecutive wrong password** emails one automatically
(`users.failed_logins`, reset by any successful login or reset). Both go through
`issuePasswordReset()`; three public endpoints (`forgot-password`, `reset-lookup`,
`reset-password`) are in `PUBLIC_API`. Read before touching it: every answer is
identical for known and unknown addresses (login too — the wrong-password and
unknown-address messages must stay word-for-word equal); links are capped at 3 per
user per hour and an *automatic* one only fires when none went out in the last hour,
so wrong passwords typed at someone else's address cost them at most one email an
hour and never lock them out; only the token's SHA-256 is stored and the link is
never returned by the API (no operator handoff, unlike invites); the email is sent
via `waitUntil` so a known address isn't slower. `noteFailedLogin` is fail-soft so a
missing column can never break sign-in — but **apply `0051` before deploying**.
`tests/password-reset.test.mjs` (static) + `npm run test:reset` (needs the sandbox).
Known limit: sessions are stateless signed cookies, so a reset does not sign out a
session already open on another device.

### Emailed teammate invites (added 2026-09-22, migration `0052`)

Settings → Team → **Invite someone** always **emails** the link — there is no link-only
mode (removed 2026-09-22: name and email are required anyway, so a bare link had no
use). The invite row is created first and kept if the send fails, so a refused or failed
email never loses the invite: the reply carries `emailed` + `email_error`, and only then
does the modal reveal the link as a fallback (it also stays in the pending list, with
Resend). **Name and email are both required** (the link is bound to that address when
accepted). `POST /api/team/invites/:id/resend` re-sends and restarts the 7 days.

**Duplicates are refused inside the organization only** (409, before anything is created or
an email slot is spent): an address already on the team (or deactivated — its `users.email`
is still taken, so an invite could never be accepted) or already holding a pending invite,
expired ones included (Resend is the way back). It must **never** ask whether an address has
an account *anywhere* — that would tell one customer who else is a customer; an address
belonging to another business goes through and is simply refused at accept time, as before.
Consequence for tests: reaching the email cap from one business now means invite → revoke →
invite again, which is exactly the loop the ledger exists for.

This makes the app email strangers on a customer's behalf from foodnance.com, so:
**10 emails per organization per hour and 3 per recipient address per day across every
organization**, counted in `invite_emails` — *not* on `invites`, because revoke
hard-deletes those and create → email → revoke would reset the count. The slot is
reserved by one `INSERT ... SELECT ... WHERE counts < limits` (two simultaneous requests
can't both squeeze under), **before** the send, so a failed send still spends it, and it
**fails closed**: unreadable ledger = nothing sent. The body is fixed text (no free-form
message), typed names go through `cleanLabel`, and the inviter's verified address is shown
beside their typed name. **Apply `0052` before deploying**, by file, never `db:migrate:prod`.
`tests/team-invite-email.test.mjs` (static) + `npm run test:invite-email` (needs the sandbox).
**Settings → Plan & usage** (`GET /api/account/plan`, org-scoped, deliberately not
plan-gated) shows the plan label (`planLabel`, so a commissary reads "Production"),
this month's invoice reads against the cap, the reset date and — on Essential — what Pro
adds, with an "Ask about Pro" mailto to `hello@` (no self-serve upgrade or billing exists
yet). It calls the very helpers the parse cap uses (`effectiveInvoiceCap`,
`monthlyInvoiceParses`), so the card can never disagree with the block; cap `0` = no limit.
The local sandbox has no `RESEND_API_KEY`, so it only proves the caps; a real send was checked on staging 2026-09-22 (staging *does* hold `RESEND_API_KEY`): the email arrived in the inbox, not spam, and the link resolved.

### Terms acceptance record (added 2026-10-06, migration `0061`)

Who agreed to the Terms and Privacy Policy, which version, and when:
`users.terms_version` + `users.terms_accepted_at`, per person (owner and every teammate).
**New accounts:** `accept-invite.html` has a required tick box and
`POST /api/auth/accept-invite` refuses without `agree: true` (400) before anything is
written — tests that accept an invite must send it. **Accounts from before:** `/api/auth/me`
adds `terms_due`, and `renderTermsGate()` in `utils.js` covers the app with a one-time
"I agree" panel; `POST /api/auth/accept-terms` records it, keeps the first record, and is in
`SUSPEND_EXEMPT` so a paused account isn't stuck behind the panel. Asked **once**: `TERMS_VERSION`
(`src/index.ts`) must equal the "Last updated" date on `terms.html`
(`tests/terms-acceptance.test.mjs` fails if they drift), but bumping it does not ask anyone
again — Terms §17 covers changes by notice. Super-admins are never asked, so neither is an
operator viewing as a customer. The panel is presentation only (like plan gating): the API
keeps answering behind it; what is guaranteed is the record. `terms_due` is read in its own
fail-soft query, **not** in `SESSION_USER_COLUMNS`, so a database without the columns can't
break sign-in — but sign-up and the admin list (the Owner cell shows "Terms agreed <date>")
do need them: **apply `0061` before deploying** (applied to staging and production 2026-10-06 by `--command`, not recorded in `d1_migrations`; pre-change production bookmark `000005e0-00000000-000050fb-926265df95b6de1ab06a88092e1ac12b`). Times are UTC. `npm run test:terms` (needs
the sandbox).

### Team roles: Owner / Manager / Kitchen staff (added 2026-10-21, migration `0067`)

Before this every teammate was stored as `owner` with full access. Now `users.role` and
`invites.role` are `owner` (one per business), `manager` or `kitchen`; an invite carries the
role (never above the inviter's own) and accept-invite gives it. **Nine switches**
(`ROLE_PERMISSIONS`, defaults in `ROLE_DEFAULTS`, the user's approved table): prices,
invoice_upload, invoice_approve, invoice_void, pnl, catalog, stock, pos, invite. Each business
may change them (`organizations.role_permissions`, JSON, read by `roleSettings()`); the owner
changes either role, a manager only kitchen staff's and only while `managers_edit_kitchen`
(owner's switch, default on). Owner-only, never a switch: billing/card, roles and switches,
closing the account. Roles change with `POST /api/team/:id/role` (owner only, never the owner).

**Enforced in the `/api/*` middleware** after plan gating: `roleNeedFor()` maps the request to
the switches that allow it. Unlike plan gating it covers READS where the switch is about
seeing (P&L and its input tables, spending breakdown, price movers, till sales, stock counts).
**Anything no switch names is closed to kitchen staff and open to managers**, so a new route
is never handed to kitchen staff by accident (`KITCHEN_OPEN_WRITES` lists the harmless ones).
The invoice detail is in `guardInvoiceWrite`: approving or changing a saved invoice needs
`invoice_approve`, deleting needs `invoice_void`, turning a photo needs nothing more; the
line-replace route needs `invoice_approve` on a saved invoice. Produce Batch's
`production_mode`-only PATCH on recipes is allowed with `stock`. Refusals are 403
`{ permission_required }`. `SESSION_USER_COLUMNS` reads `o.role_permissions`, so **apply
0067 before deploying or nobody can sign in**.

**Screens** (presentation only): `publicUser()` sends `team_role` + `permissions`;
`nav-gate.js` hides role-gated nav pages (`DM_NAV_ROLE_GATED`) and buttons by id
(`DM_ROLE_CONTROLS`) before first paint from `localStorage['dm_role_perms']`; `utils.js`
`roleAllows()`, `applyRoleGating()` (a "Not part of your role" panel for a page reached by
URL). **Prices are screen-only**: `fmt()` / `fmtUnitCost()` print "—" without `prices`; the
invoice screens still show amounts (they are the supplier's paper). The browser still holds
the purchase records costing needs, so hiding prices server-side is a later step. Settings →
Team shows roles, a role picker on invite, and the switch table.
`npm run test:roles` (needs the sandbox and 0067 applied locally). `dev:sandbox` now blanks
`PADDLE_CLIENT_TOKEN`: the live Paddle vars in `wrangler.jsonc` would otherwise put every
local test account behind the card step.

### The owner gives the restaurant's address at sign-up (2026-12-12, migration `0069`)

The operator often doesn't know where a new customer is, and the province names the taxes (0068).
`accept-invite.html` now shows the **owner** (`/api/invites/lookup` answers `owner: true` for an
invite with role `owner`) a "Your restaurant" block: name (pre-filled, theirs to correct), street,
city, province, postal code. `signupBusiness()` in `src/index.ts` checks them and
`POST /api/auth/accept-invite` refuses (400) before anything is written; the answers go to
`organizations.name / street_address / city / province / postal_code` in the same batch as the user.
"Your name" is required for everyone (page and server, 2026-12-13). A teammate is not asked, and those fields are **ignored** on their invite, so nobody but the owner
can rename or move the business by joining. The province is **never pre-chosen** on the page, and
it replaces the BC every new account starts with. Quebec is not offered (hint: write to hello@).
The admin list shows the address under the name (fail-soft read). Nobody can edit the address
after sign-up yet (the admin can still change the province). The privacy policy lists it (§2.1).
Tests that accept an OWNER's invite must send `ownerAddress(name)` (`tests/helpers/signup.mjs`).
**Apply `0069` before deploying** (by file / `--command`), or no owner can sign up.
`tests/signup-address.test.mjs` + `npm run test:signup-address` (needs the sandbox, 0069 locally).

### Settings → Your data: download everything (added 2026-12-15, no migration)
A "Your data" box in Settings for the **owner and managers** (and the operator while viewing as a
customer). Kitchen staff never see it. It works while an account is paused (it only reads).
- **One Excel file** (`public/static/export.js`, built in the browser, no library): a first tab
  "About this file", then Products, Price history, Suppliers, Invoices, Invoice lines, Recipes,
  Dishes, P&L by month, Stock, Stock counts, Stock history, Sales, Till sales, Expenses, Staff.
  It reads the same lists the pages read, so **the server's role and plan rules decide what is in
  it**: a list refused with 403 drops its tab and the first tab says why ("Not part of your
  role / plan"). An Essential account gets no Stock counts, Till sales or Staff. Without "See
  prices and costs" the price and cost columns go (invoice amounts stay, as on the invoice
  screens). Recipe and dish costs come from `buildLiveCostIndex()` (today's prices); each P&L
  month is `periodProfitSummary([month], …)` with the P&L page's remembered basis
  (`localStorage pnlBasis`), for at most the last 36 months. Price history comes from
  `product_entries`, which the API serves without voided rows; voided invoices show in
  Invoices / Invoice lines, marked. The Stock tab has quantities only: the stock value lives in
  `inventory.js`'s own price map and was not copied.
- **Invoice photos and PDFs, one ZIP per month**: `GET /api/export/invoice-files` lists every page
  of every invoice (`file_key` plus `parsed_data.pages`) with sizes from one R2 listing of the
  business's folder. It refuses kitchen staff itself (GET routes are otherwise open to every
  role) and keeps only keys where `orgFromKey(key) === orgOf(c)`. The browser then fetches each
  file through `/api/files/…`, with its own ownership check, and zips them without compression, so the worker
  does no heavy work. Names: `2026-11-24 Sysco 5520318.pdf`, `… (page 2 of 3)`, `… VOID`,
  `(no number)`, `(2)` for a repeat; the Excel file's Invoices tab carries the same names.
- Tests: `tests/export.test.mjs` (ZIP and Excel writers, names, tabs, markup, the route's rules),
  `tests/integration/export-data.test.mjs` (needs the sandbox).

### Plan tiers (Essential / Pro)
`organizations.plan` (migration `0039`) is enforced in the **same `/api/*` middleware chokepoint** as auth and suspension. `PRO_FEATURES` lists what Pro adds (`inventory_tools`, `stock_takes`, `storage_layout`, `staff`, `true_cogs`); `featureForPath()` maps a request to a feature, `PRO_ONLY_TABLES` does the same for the generic table routes. The map lists **only what Pro adds**, so an unlisted/new endpoint is open by default — a missing gate costs a little revenue, a wrong gate breaks a customer's shift. Refusals are 403 `{ upgrade_required: true, feature, plan }`. Super-admins are exempt, as with suspension.

**`inventory` and `stock_log` are deliberately NOT gated.** Essential tracks stock silently — packing a Finished Product writes both — and `recipes.js`, `finished-products.js` and `products.js` all *read* `inventory` to cost and convert. Gating those tables would break Essential features and turn an upgrade into a data backfill instead of a column flip. What *is* gated on inventory is the Pro action: `POST /api/inventory/:id/adjust`.

Client side, `publicUser()` returns `plan` + `features`, and `applyPlanGating()` in `public/static/utils.js` hides nav links and swaps a gated page's `.container` for an upgrade panel (`PLAN_GATED_PAGES` — keep in step with `featureForPath`). This is presentation only: `_routes.json` sends only `/api/*` to the worker, so static pages cannot be gated server-side. The server's guarantee is that Pro **actions** are refused, not that Pro **pages** are unreachable. True COGS is gated inside `/api/pnl`, which returns `cogs.reason = 'upgrade_required'` so the UI can offer an upgrade instead of "go do a stock take" they can't do.

### Account type gating (restaurant / commissary)
`organizations.account_type` reaches the browser as `window.__accountType`
(alongside `__accountPlan`) and `applyBatchWorkflowGating()` in
`public/static/utils.js` hides the controls it makes no sense to offer:

|                    | How is this made? | Produce Batch | Pack Run |
|--------------------|-------------------|---------------|----------|
| restaurant · Essential | hidden        | hidden        | hidden   |
| restaurant · Pro       | hidden        | **shown**     | hidden   |
| commissary · any       | shown         | shown         | shown    |

The dropdown goes for **every** restaurant because Produce Batch now records the
answer itself and a stale answer self-corrects — see the fall-through note under
POS sales import. That is what makes hiding it safe; doing it earlier would have
stranded every recipe migration `0043` backfilled to `batched`. Produce Batch
survives on Pro because it is the only way to see prep mid-week and forgetting it
now costs nothing; on Essential nothing would ever draw the bin down. A
commissary keeps everything — pressing those buttons by hand *is* their stock
workflow, and the dropdown is their only way to set a recipe back to `on_demand`.

The supplier-entry form's **SKU** box is also hidden for every restaurant, Essential and Pro
(the user's decision, 2026-10-12; Expiry and Invoice Ref stay Essential-only). The value is
kept on save; a commissary still sees it.

Unknown account type shows everything: the session bootstrap is async, and
showing a control that is then hidden is recoverable where the reverse is not.
Presentation only, with the same limit as plan gating.
`tests/account-type-gating.test.mjs` pins the whole matrix.

**Nav tabs are hidden before first paint, from a remembered list** (`static/nav-gate.js`,
loaded synchronously in every app page's `<head>`). Each page is its own document with
the full nav in its HTML, and the plan is only learnt from `/api/auth/me` — so without
this an Essential customer saw the Pro tabs flash on every click. `utils.js` writes the
feature list to `localStorage['dm_nav_features']` after each `/me` (login.html seeds it
too, sign-out clears it); the head script injects a `<style>` hiding the matching links;
`applyPlanGating()` removes that style when the server answers, so the server always
wins. It **fails open** (nothing remembered or unreadable = every tab shows). Its list of
gated paths must equal `PLAN_GATED_PAGES` in utils.js (`tests/nav-gate.test.mjs`). Nav
links only: a gated page reached by URL still swaps in its upgrade panel after `/me`.
Adding a nav page means adding the `<script>` line to its `<head>` (the test checks).

**The nav must not move when the account chip arrives.** `renderSessionChip()` inserts the
chip only after `/me` answers, and the tabs are pushed right by the room it leaves
(`.nav-links{margin-left:auto}`). The chip *also* had `margin-left:auto`, so the two split the
free space and the tabs jumped ~300px on every page load. Now the chip takes no auto margin
when it follows the tabs, `.navbar:not(.has-chip)::after` reserves a box of `--dm-chip-w`
until utils.js adds `.has-chip`, and nav-gate.js sets that width from `localStorage['dm_chip_w']`
(measured last load, per layout, cleared at sign-out). Measured in a browser: 0px movement.
Fallbacks are 240px desktop / 107px phone (first visit only).

**The account chip is drawn from memory too, so it doesn't pop in late.** It used to be built
only after `/me` answered — the right-hand end of the bar (business name, gear, Sign
out) flashed in on every page. utils.js now calls `drawSessionChipFromMemory()` the moment it
loads (the nav is already parsed), from `localStorage['dm_chip_id']` = `{label, sa}` — the
business name (or "Admin") only, **never the email**, and nothing at all for someone whose
label would be their email. The chip carries `data-draft`; `renderSessionChip()` (timing of the
server call deliberately unchanged — pages register listeners around it) confirms or corrects it
**in place** (same element, so no flicker), removes it and forgets everything if `/me` says
signed out, and keeps it if the request merely failed. `buildSessionChip` / `updateSessionChip`
are the pieces. Pinned by `tests/nav-gate.test.mjs`.
