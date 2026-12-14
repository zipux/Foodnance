# Deploys, environments, secrets and migrations

> Moved word for word from `CLAUDE.md` on 2026-12-14, so "above" and "below" may point to another file in `docs/notes/`.

### Environments — production and staging (set up 2026-08-06)

| | Production | Staging |
|---|---|---|
| URL | `webapp-g5y.pages.dev` | `staging.webapp-g5y.pages.dev` |
| Deploy | `npm run deploy` | `npm run deploy:staging` |
| D1 | `invoicedb-production` | `invoicedb-staging` |
| R2 | `invoicedb-files` | `invoicedb-files-staging` |
| Data | **real customers** | throwaway |

Cloudflare Pages has exactly two environments, **production** and **preview**.
`deploy:staging` passes `--branch staging`, which makes it a *preview*
deployment, and preview deployments pick up the `env.preview` bindings in
`wrangler.jsonc`. The binding **names are identical on both sides** (`DB`,
`FILES`) — `src/index.ts` never learns which environment it is in, so there is
no branch in the code that could be wrong.

**Every per-deploy URL is live.** `https://<hash>.webapp-g5y.pages.dev` is
different *code* wired to the *same live database*, so "just checking what the
old version did" could void a real customer's invoice. When comparing behaviour,
use staging, never an old hash URL.

**A `Preview` label does not mean staging data.** Pages snapshots bindings at
deploy time, so a preview built *before* `7181423` (2026-08-06, the commit that
added `env.preview`) carries the top-level **production** bindings despite the
label. Three such deployments were found and deleted 2026-08-08
(`fix/product-form-and-costing-bugs`, `pos-sales-import`,
`paused-account-write-gating`). Only previews built after that commit are safe.

**The staging site wears a banner.** `public/static/env-banner.js` (loaded by
every page, including `login.html`, so it works before sign-in) asks
`GET /api/env` and paints a hazard-striped bar plus a `[STAGING]` tab title when
the answer is `staging`. The answer comes from the `APP_ENV` var in
`wrangler.jsonc`, set per environment. **Anything other than the literal
`'staging'` means production**, so a missing or misspelt var hides the banner on
staging (harmless — you stay careful) rather than promising "nothing here is
real" over live customer data. Bump the `?v=` when editing it, like any static
JS: the CDN caches by full URL and will happily keep serving the old copy.

**Staging has one super-admin (`staging-admin@doughmeter.test`) and zero
organizations** (2026-08-08). A super-admin has no org, so it lands on the admin
screen and every org-scoped feature — invoice upload, products, P&L — has nothing
to file against. Create an org + owner there before treating staging as a test of
anything but the schema and the admin screens.

Staging D1 lives under `env.preview`, so direct `wrangler d1` commands against
it need `--env preview` or wrangler cannot find the database:

```bash
npx wrangler d1 execute invoicedb-staging --env preview --remote --command "SELECT ..."
```

**Rehearse migrations here.** `npm run db:migrate:staging` works normally — the
staging database was built by applying `0001`→`0046` to an empty D1, all 46
cleanly, which is the first end-to-end proof that the migration files produce a
working schema, and the dress rehearsal production has never had.

### Secrets — per environment, bound at deploy time

Secrets are per environment and **none are copied over**. Staging's
`SESSION_SECRET` is deliberately different, so a staging cookie can never be a
credential against production. Staging has had its own `ANTHROPIC_API_KEY` since
2026-08-08, verified end-to-end with a live `parse-recipe` call — so parses there
spend real money (~$0.15 an invoice).

Each environment should hold `ANTHROPIC_API_KEY` + `SESSION_SECRET` (plus `RESEND_API_KEY` once email is set up)
(preview also carries `APP_ENV`, managed from `wrangler.jsonc`). **Editing a
dashboard row renames it**, so adding a key by editing the existing row replaces
`SESSION_SECRET` instead of adding beside it — that happened on 2026-08-08 and
would have locked everyone out of staging at the next deploy, invisibly, because
the live deployment kept serving the secrets it was built with. After any secret
change, `secret list` and check the whole set, not just the one you touched.

**Email (Resend) — optional, added 2026-09-21.** `RESEND_API_KEY` is a third,
*optional* secret. It sends two messages today: the owner-invite email from
**Add a restaurant** (`sendOwnerInviteEmail`) and the password-reset link
(`sendPasswordResetEmail`, below). Sender is `MAIL_FROM` (default
`Foodnance <hello@foodnance.com>`; the domain must be verified in Resend), links use
`PUBLIC_URL` (production var, so they never point at pages.dev; unset on staging so
staging links stay on staging; add `PUBLIC_URL=http://localhost:3000` to `.dev.vars`
for local runs). **With no key nothing breaks**: the organization and invite are
still created and the API returns `invite_url` for the operator to send by hand —
the link comes back **only** when the email failed. Like every Pages secret it binds
at deploy time, so redeploy after `wrangler pages secret put RESEND_API_KEY`.

**Pages binds secrets at DEPLOY time, not runtime** — setting one does nothing to
already-live deployments; ship a new deployment after. This has caused two
outages. Dashboard route: Workers & Pages → webapp → Settings → Variables and
Secrets, environment selector set correctly, type **Secret** — plaintext vars do
not show in `secret list` and have not reached direct-upload deploys. Or:

```bash
npx wrangler pages secret put  ANTHROPIC_API_KEY --project-name webapp [--env preview]
npx wrangler pages secret list --project-name webapp [--env preview]   # a put has silently failed before
```

After deploying, the alias (`staging.webapp-g5y.pages.dev`) can serve the *previous*
build for a minute — check `https://<new-hash>.webapp-g5y.pages.dev` to test the
deploy you just shipped. A rotated `SESSION_SECRET` makes the switchover obvious:
existing cookies start returning "Not signed in".

**`ANTHROPIC_API_KEY` has been revoked three times** (2026-07-19, 08-07, 08-08),
twice mid-session, each surfacing as "API key is invalid" on invoice upload. Since
2026-10-04 the customer no longer sees Anthropic's text: `aiUnavailable()` answers 503 with
plain words and a reference (**AI-401** = key rejected, AI-429/529 = busy, **AI-0** = no key
on that deployment); the real message goes to the worker log only. Never return 502 from a
route: on foodnance.com Cloudflare replaces it with its own "Bad gateway" page.
`.dev.vars` is gitignored and untracked, so the leak is not git. Diagnose with a
raw `curl` to `api.anthropic.com/v1/messages/count_tokens`, outside the app, to
separate a dead key from a code bug. `/api/ai/status` only checks the key
**exists**, so it reports "AI ready" throughout an outage — a real health check
is still TODO. Production should hold `ANTHROPIC_API_KEY`,
`SESSION_SECRET`, `RESEND_API_KEY`, `PADDLE_WEBHOOK_SECRET` and `PADDLE_API_KEY`
(confirm with `secret list`); a stray misspelled `WebApp ANTROPHIC` was deleted
2026-08-08.

### ✅ Old deployment URLs — DELETED 2026-08-09

**Closed.** 306 deployments existed (the CLI lists only 25; the API pages
25-at-a-time to the real total). **285 were deleted**, leaving **21**: the 12 most
recent production builds as rollback targets, and the 9 staging previews built
after `7181423`. All 285 deletes returned 200; a 25-deployment random sample of
the deleted set now returns `404`.

What this closed: **250 of them predated authentication entirely** — built before
2026-07-27, when there was no login screen — and each was publicly reachable at
`https://<hash>.webapp-g5y.pages.dev` wired to the **current live D1 and R2**.
Re-proved immediately before deletion, anonymous and cookieless, against the 6
April build `d8f782f1`: `GET /api/tables/invoices` → `200` with 19 real rows
(vendor `YEN BROS`, total `1149.84`, `file_key` set). Two *previews* also went:
`ad12a023` and `f1f4f12f`, both commit `d4ef033` — built minutes before
`7181423`, so they wore a `staging` branch label while carrying **production**
bindings. That is the trap described under "Environments"; check the commit, not
the label.

**Residual, and it is not zero.** `d8f782f1` still answers `200` on exactly the
**8 `/api/tables/*` paths probed during the audits** — `invoices`, `suppliers`,
`recipes`, `generic_products`, `stock_log`, `inventory`, `product_entries`,
`invoice_lines`. These are **stale Cloudflare edge-cache entries, not a live
deployment**: the control plane returns `404` for the deployment ID, and any
cache-key variation (`?x=1`, a trailing slash, a different case, any unprobed
path) returns `500` from the dead origin. So the snapshots are frozen at their
2026-08-08 contents, cannot refresh, and cannot be enumerated further. They
expire on Cloudflare's own TTL — **`pages.dev` is Cloudflare's zone, not ours, so
there is no purge API available to us.** Re-check before real customer data
lands; it should be long gone.

**Deletion was the only fix, and the custom domain would not have been one:**
Cloudflare keeps serving `pages.dev` alongside a custom domain
(`public/robots.txt` notes the missing 301), and no guard added today can reach
old worker code.

**Keep it closed.** Deploys accumulate — 306 built up in four months. Prune
periodically to ~12 production + current previews, and always check
`environment` *and* the commit hash before trusting a "preview" label.

### ⚠️ Production migration state — read before any prod DB work

**Never run `npm run db:migrate:prod`.** Production's `d1_migrations` table
records only up to **`0023_adjust_reasons_table.sql`** (29 rows), while the real
schema was at **0043** when verified against live D1 on 2026-07-31. Everything
from 0024 on — org scoping, plans, suspension, the invoice cap, POS sales import
— was applied **by hand and never recorded**, so the command would try to replay
0024 onward.

**`migrations/` now runs to `0069_org_address.sql`** (0069 applied to staging and production by `--command` on 2026-12-12, unrecorded; pre-change production bookmark `0000062e-00000000-0000513f-44eb373e52cc23fff67660c1ab59fd89`). Before it, `0068_org_province.sql` (0068 applied to staging and production by `--command` on 2026-10-22, unrecorded; pre-change production bookmark `00000618-00000000-0000510c-3f0bfe8276464eaf0eebcfd12540370a`) (0067 applied to staging and production by `--command` on 2026-10-21, unrecorded; pre-change production bookmark `0000060d-00000000-0000510b-76306f2b976073c9d1f3366e46e837f3`; 0061 applied to production by `--command` on 2026-10-06, unrecorded; 0058–0060 applied to production by `--command` on 2026-10-03, not recorded in `d1_migrations`; pre-change bookmark `000005b6-00000000-000050f9-0d0604a1c3a13f5c20f25018fe83498b`). Earlier it ran to `0052_invite_emails.sql` (0047–0051 landed after this note was written; 0052 is not on prod yet). It first ran to `0046_recurring_expense_dates.sql`: 0044–0046
landed after that audit: 0044 is recorded as applied on 2026-08-04, 0045 and 0046
are unconfirmed either way. Re-verify against live D1 — do not read the 0043
figure as current.

**Traced 2026-08-02 — the danger is real but not what it looks like.** The run
halts on the first error, and `0025_expense_invoices.sql` adds columns that
already exist (SQLite has no `ADD COLUMN IF NOT EXISTS`), so it dies well before
`0042_sales_monthly_per_org.sql` and its `DROP TABLE sales_monthly`. That
protection is **accidental** — the realistic failure is someone clearing errors
one by one until the run "works", walking into 0042 on the way. Even then 0042
would not lose rows (it `INSERT ... SELECT`s them into the rebuild table, and the
new shape is a superset). What it silently drops is **`revenue_source`**, missing
from the INSERT column list — every row reverts to `'auto'`, so any month whose
revenue was typed by hand flips to the imported figure in the P&L. Corruption,
not loss, and the quiet kind.

**Apply one file at a time instead**, and **back up any table a migration
rebuilds first** — 0042 was done this way, its three `sales_monthly` rows dumped
to JSON and verified after:
```bash
npx wrangler d1 execute invoicedb-production --remote --file=./migrations/0044_x.sql
```

**The fix, when there's time** (~15 min, deferred 2026-08-02): apply `0001`→the
highest migration on disk to a throwaway SQLite file, diff production against it
(read-only), fix the gaps, and *only then* insert the missing `d1_migrations`
rows from 0024 on. **The diff is the point, not the replay protection** — twenty
migrations were hand-applied and nobody has confirmed they landed completely.
Recording them without the diff would permanently hide a partially-applied
migration, exactly what had happened locally (0033 had its column but not its
index, 0035 was half-applied; neither noticed for weeks). Local has since been
repaired and `npm run db:migrate:local` works normally.
