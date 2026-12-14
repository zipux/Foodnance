# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

Foodnance — a business-management app for food/product businesses (products, suppliers, recipes, finished products, inventory, invoices, staff certifications). Runs on **Cloudflare Pages + Workers** with a **Hono** edge API, **D1** (SQLite) for structured data, and **R2** for file storage (invoice PDFs, certificates). Being built to sell commercially, so favor robust/professional choices over quick hacks.

## Read the right note first

This file holds only what every task needs. The detail, and the reasons behind it, is in `docs/notes/`.
**Before you change one of these areas, read its file:**

| Working on | Read first |
|---|---|
| Deploys, staging, secrets, migrations, anything on the live database | `docs/notes/deploy-and-environments.md` |
| Sign-in, sign-up, password reset, invites, terms, team roles, plan or account-type gating, nav and account chip | `docs/notes/accounts-and-access.md` |
| Invoices: upload, AI reading, caps, status, operator check, duplicates, pack sizes, "Same as…?", photos, fees | `docs/notes/invoices.md` |
| Paddle, the card step, Settings → Billing | `docs/notes/billing.md` |
| Inventory, units and packs, merge and group, waste, recount, stock counts, stock log, true COGS | `docs/notes/stock.md` |
| Profit and loss, exact dates, estimates, taxes, tax names by province | `docs/notes/pnl.md` |
| Sales import from the till | `docs/notes/pos-sales.md` |
| Categories, recipe and dish costs | `docs/notes/catalog-and-costing.md` |
| Landing page, calculators, SEO pages, login page | `docs/notes/public-site.md` |
| Integration tests, deleting an account for good | `docs/notes/testing.md` |

Write up new features in those files, not here. Never put notes under `public/`: the build
publishes everything in that folder.

## Never do this

**Live data and deploys**
- **Never run `npm run db:migrate:prod`.** Production's `d1_migrations` stops at `0023`, so it would replay
  everything after that. Apply one migration file at a time (by `--file` or `--command`), on staging first, and
  back up any table the migration rebuilds. `migrations/` runs to `0069`; most were applied by hand and are not recorded.
- Apply a migration **before** deploying the code that reads it.
- `npm run deploy` and `npm run db:wipe:prod` act on real customers.
- Every `https://<hash>.webapp-g5y.pages.dev` URL runs on the **live** database. Compare behaviour on staging only.
  A `Preview` label does not prove staging data: check the commit.
- Staging database commands need `--env preview`.
- Pages binds secrets at deploy time: after changing one, run `secret list`, check the whole set, then redeploy.
- Never return 502 from a route: Cloudflare replaces it with its own error page.
- Changing a static file means bumping its `?v=` on **every** page that loads it.

**Data rules**
- Every statement on a tenant table must filter by `org_id` (`tests/org-scoping.test.mjs`).
- D1 allows 100 bound values per statement: cut any `IN` list with `D1_IN_CHUNK`.
- Costs come from `buildLiveCostIndex()`, never from the stored `total_cost` columns. A cost whose units can't be
  bridged is `null`, never `0`. Voided purchases never price anything.
- The P&L sum lives once, in `periodProfitSummary()` in `utils.js`. PST is a cost; GST/HST is not.
- `stock_log` is history: add lines, never change or delete them. Submitted stock counts are read only.
- The server decides invoice status (`guardInvoiceWrite()`). A Closed invoice is voided, never deleted.
- Recipes hold only products, never other recipes (the two-level BOM limit).
- Only the Paddle webhook writes subscription data.
- Sign-in, password-reset and invite replies must never reveal whether an address has an account elsewhere.

**Copies that must stay in step**
- `invSubUnitFactor()` in `utils.js` and `subUnitFactor()` in `src/index.ts`.
- The category list, in four places (see `catalog-and-costing.md`).
- `PLAN_GATED_PAGES` in `utils.js`, the list in `nav-gate.js` and `featureForPath()` in `src/index.ts`.
- `rememberedProductFor()` and the import's own lookup in `/api/bulk/upsert-products`.

## Commands

```bash
npm run deploy           # ⚠️ LIVE — build + deploy to production (real customers)
npm run deploy:staging   # same build to staging.webapp-g5y.pages.dev (staging data)
npm run dev:sandbox      # wrangler pages dev against dist/, local D1, port 3000

# Database (D1) — migrations live in migrations/, numbered NNNN_name.sql
npm run db:migrate:local   # apply migrations to local SQLite
npm run db:migrate:staging # apply to the staging D1 — rehearse here first
npm run db:migrate:prod    # ⚠️ DO NOT RUN — see "Never do this" above
npm run db:reset           # wipe local D1 and re-apply all migrations
npm run db:wipe:local      # run wipe-data.sql (clears data, keeps schema) — local
npm run db:wipe:staging    # same against staging — safe, it holds no real data
npm run db:wipe:prod       # ⚠️ same against LIVE customer data
```

### Tests

```bash
npm test                 # unit: auto-discovers every tests/*.test.mjs
npm run test:<name>      # integration: needs `npm run dev:sandbox` running and `npm run db:migrate:local` applied
```

What each integration test covers: `docs/notes/testing.md`.

Plain Node, no framework, no dependencies. `tests/helpers/browser-module.mjs`
evaluates `public/static/*.js` so unit tests exercise the *shipped* frontend
source rather than a copy. Two unit tests are static audits that fail `npm test`
on their own: `org-scoping.test.mjs` parses every `DB.prepare()` in `src/index.ts`
and rejects any tenant-table statement missing `org_id`; `dom-ids.test.mjs`
cross-checks each page's `getElementById` calls against the ids in its HTML.
There is **no linter and no typecheck script** — `tsc` is in tsconfig but not
wired up (and not installed), so type errors only surface at runtime. Verify
changes by running the app.

**Nothing runs the tests for you.** `npm run build` is bare `vite build`, and
`deploy` is `build && wrangler pages deploy` — neither touches `tests/`. A
failing suite will not stop a deploy, so run `npm test` yourself first.

Local dev uses a local SQLite file under `.wrangler/state/v3/d1/`. The `ecosystem.config.cjs` pm2 file has a stale `cwd` (`/home/user/webapp`) from another machine — prefer `npm run dev` / `npm run dev:sandbox` locally.

## Architecture

**Backend is a single file: `src/index.ts` (about 9,000 lines).** One Hono app, `export default app`. Bindings (`src/index.ts` top): `DB` (D1), `FILES` (R2), `ANTHROPIC_API_KEY` (secret via `.dev.vars` locally / `wrangler secret` in prod).

**Frontend is static, not part of the worker bundle.** `public/*.html` are standalone pages; `public/static/*.js` are matching vanilla-JS controllers (e.g. `invoices.html` ↔ `static/invoices.js`); styling is TailwindCSS via CDN + FontAwesome. `public/_routes.json` sets `include: ["/api/*"]`, so Cloudflare Pages routes **only** `/api/*` to the Hono worker and serves everything else as static assets. The frontend talks to the backend purely through `fetch` against `/api/*`. `public/static/utils.js` holds shared client helpers.


### Generic table CRUD
Most data access goes through one generic REST layer: `/api/tables/:table` (+ `/:id`) supporting GET/POST/PUT/PATCH/DELETE. Tables must be in the `ALLOWED_TABLES` allowlist (defense against SQL injection via the `:table` param — column/table names are interpolated, values are always bound). Primary keys: string `uid()` is generated on insert **unless** the table is in `INTEGER_PK_TABLES` (`units` and `categories`), which use autoincrement.

### Route ordering matters
Specific routes that **override** the generic CRUD must be declared **before** the generic `/api/tables/:table/*` handlers, because Hono matches in registration order. Examples already doing this: `DELETE /api/tables/generic_products/:id` (soft-delete override) and `PUT /api/generic_products/:id` (rename cascade). Add new overrides in the same position.

### Soft-delete / void, never hard-delete history
This is a core invariant for anything with financial or stock history:
- **Products** archive via `generic_products.deleted_at`; active lists filter `deleted_at IS NULL`. Delete clears live state (`inventory`, `product_aliases`) but keeps `product_entries`, `recipe_items`, `stock_log`.
- **Invoices** void via `invoices.voided_at` (+ `void_reason`), excluded from P&L/spending; `product_entries` created by the invoice get their own `voided_at` so they stop counting toward pricing. Restore reverses it. Only drafts use plain DELETE.
- When adding features that consume this data, filter out voided/archived rows (`voided_at IS NULL`, `deleted_at IS NULL`).

### Denormalized names cascade on rename
Product names are copied into `product_entries`, `invoice_lines`, `product_mappings`, `inventory`, `recipe_items`, `stock_log` (some features join by name, not id). `PUT /api/generic_products/:id` cascades a name change to all of these. If you add another place a product name is stored, add it to that cascade. `invoice_lines` also carries `generic_product_id` (migration `0054`) — anything that needs a line's product should use that, not the name.

### Data model (two-level product design)
`generic_products` (the abstract item) + `product_entries` (per-supplier purchase records with FIFO pricing) is the central pattern. `recipes`/`recipe_items` cost from products; `finished_products`/`finished_product_items` cost from recipes; producing/packing deducts `inventory` and writes `stock_log`. Stock takes (`stock_takes`/`stock_take_items`) reconcile counted vs system stock.
