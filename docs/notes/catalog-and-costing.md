# Categories and costing

> Moved word for word from `CLAUDE.md` on 2026-12-14, so "above" and "below" may point to another file in `docs/notes/`.

### Costing is derived, never stored
Cost flows one way — `product_entries` → product → recipe → finished product —
and every level is computed **at read time** from current invoice prices.
`buildLiveCostIndex()` in `public/static/utils.js` does the whole pass in one
call; `recipes.js`, `finished-products.js` and `inventory.js` all display from it.
A supplier price rise therefore moves menu costs **on its own**: the FIFO layer
follows what's left in the bin (`fifoActiveEntryIn`), so when the cheap stock runs
out the price rolls over with no staff action.

**Costing basis (`plan` argument to `buildLiveCostIndex`).** FIFO only means
anything when the app knows how much has been used — it picks the price layer by
comparing purchases against stock on hand. With no consumption ever recorded those
are equal, so FIFO pins every cost to the **first invoice ever uploaded** and it
never moves again, however many deliveries arrive. Two rules: **Essential** always
prices from the latest invoice (stock tracking isn't in the plan); **Pro** uses
FIFO but falls back per-product when that product has no consumption recorded. The
Pro fallback matters most just after an upgrade — a plain plan check would swap a
working latest-invoice cost for a FIFO one anchored months back, right after the
customer paid more. It switches itself off when real usage lands.
`fifoActiveEntryWithBasis()` returns which basis was used; `costBasisNote()`
surfaces it in the detail modals, only for the fallback.

The plan reaches the browser via `publicUser()` → `window.__accountPlan`, and that
bootstrap **races the pages' own catalogue loads**. `utils.js` dispatches
`dm:plan-known` when it lands and both pages rebuild + repaint on it — listeners
registered *before* their `Promise.all`, or an event firing during the loads is
missed. An unknown plan behaves like Pro, so the worst case is a repaint rather
than a silently wrong basis for a paying account.

`recipes.total_cost` and `finished_products.total_cost` still exist and are still
*written* on save, but **nothing reads them for display**. Treat them as a
last-known value, not the truth — they freeze at the last Save and go stale the
moment a price moves. Anything new that needs a cost must go through
`buildLiveCostIndex()`, never these columns.

**Voided invoice lines must never price anything.** Voiding sets `voided_at` on
the `product_entries` the invoice created, so every catalogue that derives a price
filters `!e.voided_at`. Leaving them in is doubly wrong: a cancelled invoice can
become the active layer, *and* it inflates the purchased total, which shifts FIFO
onto the wrong layer even when the voided row isn't the one picked.
`tests/voided-entries.test.mjs` is a static audit that fails the build if a
costing page reintroduces an unfiltered filter. The one deliberate exception is
`renderEntriesTable()` in `products.js` — the entries table inside the product
modal still lists voided rows so they can be seen and restored.

Pack facts come from `entryPackFacts()` (also `utils.js`): `product_entries`
stores `pack_qty` + `pack_unit` as columns and has **no `pack_size`** — parsing
that non-existent field gave every product a pack unit of `'unit'`. Note `cost` is
the **line total**, so unit price is `cost ÷ (pack_qty × qty_ordered)`;
`cost_per_unit` is stored and wins when present. A line whose units can't be
bridged is **uncostable (null)**, never `0` — a silent zero reads as a free
ingredient and understates every margin above it.

### Product categories
Categories are **free-text** on `generic_products.category`. The managed master list is the **`categories` table** (migration `0018`, same shape as `units`: `id`/`name`/`sort_order`, integer PK), edited through the **Manage Categories** modal (`public/static/utils.js`, mirrors Manage Units) and picked in the product form, with "+ New category…" for inline adds. Deleting one only removes it from the picker — products keep their label (the DELETE is usage-checked, `?force=true` to override).

**A new product's category is chosen by Claude, not by keywords.**
`aiCategorizeProducts()` runs from `POST /api/bulk/upsert-products` for products
being created for the **first time** — a repeat purchase matches an existing
`generic_product` and keeps whatever category it has, so a hand correction is
permanent and the model never gets a second vote. That is also what makes it
affordable: one batched call per invoice that introduces new products (measured
$0.0044 for four), never a per-invoice tax. It is logged to `ai_parse_log` as
`kind='category'`, which keeps it **out** of the monthly invoice cap
(`monthlyInvoiceParses` filters `kind='invoice'`) while still counting in the
admin spend totals.

The model may answer **only** with one of the org's own categories: the prompt
lists them and the answer is re-checked against the `categories` table on the way
back, because a prompt is a request and a whitelist is a guarantee. An invented
category would have no `type` and no `.cat-<slug>` badge, so it would land money
in no P&L bucket at all. It runs **after** every write and fails soft in every
direction — no key, HTTP error, truncation, bad JSON, off-list answer — leaving
`inferCategory()`'s keyword guess in place. A dead Anthropic key must never block
a customer from saving an invoice. A category the user picked in the review
screen is an instruction, not a gap, and is never overruled.

`inferCategory()` is the **fallback**. Its keywords match on **word boundaries**
(`keywordHit`), not substrings: matching raw substrings filed "Extra Vir**gin**
White Truffle Oil" as Alcohol and "Aspa**rag**us" as Linen & Uniforms, which are
typed `beverage` and `supplies` — so both left food COGS silently. The `(e?s)`
tail in that regex is load-bearing: without it `tomato` stops matching
"Tomatoes with Basil". `tests/infer-category.test.mjs` pins both halves, and its
boundary cases are deliberately chosen to match *no* legitimate keyword, because
several obvious-looking pins pass even with the bug restored.

The built-in taxonomy (grouped food-COGS / beverage / operating-supplies) is seeded by `0018` and **duplicated in four places that must stay in sync**: `DEFAULT_CATEGORIES` in `public/static/utils.js` (frontend fallback + seed reference), `DEFAULT_CATEGORIES` in `src/index.ts` (seeded into every new org at creation, with its `type`), the stat-chip/badge CSS in `public/static/style.css` (`.cat-<slug>` + `.cat-chip.cat-<slug>`, slug via `slugify`), and the `inferCategory` keyword rules in `src/index.ts` (auto-classifies invoice imports; unmatched → `Other`). The live picker reads the `categories` table at runtime, not `DEFAULT_CATEGORIES`. `Ingredients` is a retired legacy value kept for back-compat.

Category names are unique **per organization** via the expression index `idx_categories_org_name` on `COALESCE(org_id, '')` + `name` (migration `0038`) — deliberately not a plain `UNIQUE(org_id, name)`, since SQLite treats NULLs as distinct and the NULL-org demo account would collect duplicates. `0040` does the same for `units` (`idx_units_org_name`, also over `LOWER(name)`, since `normalizeUnit` lower-cases everything except `L`); it only *records* a fix production already had by hand, after prod's `units` lost its global `UNIQUE` in the 2026-07-29 seeding work — without it any database rebuilt from these files fails on its second account creation.

**New organizations are seeded** with both master lists (`DEFAULT_UNITS` and `DEFAULT_CATEGORIES`) in the same `DB.batch()` as the org and owner row, in `POST /api/admin/organizations`. Without this a new account's pickers read "No units defined yet", which first bites during invoice import. `storage_sections`, `certification_types` and `vendor_fee_templates` are still not seeded.
