# Sales import from the till

> Moved word for word from `CLAUDE.md` on 2026-12-14, so "above" and "below" may point to another file in `docs/notes/`.

### POS sales import & inventory backflush
Sales are imported from a POS CSV export (Square first) and deduct ingredients
from stock. `public/sales.html` ↔ `static/sales.js`, parser in
`static/pos-parse.js`, schema in migrations `0042`/`0043`. **Pro only**
(`pos_sales`), gated by the `/api/pos-` prefix in `featureForPath`.

Flow mirrors invoices exactly: parse in the browser → save a draft
(`pos_imports.status='Action Required'`, whole payload in `parsed_data`) → review
and map each POS item to a **finished product** → commit, which clears
`parsed_data` and writes `pos_sale_lines`. Learned mappings live in
`pos_item_map`, keyed `lower(item)|lower(price point)`; a key ending in `|` is
the "any size" fallback. `target_type='ignore'` is how gift cards and bottled
drinks stop lighting the unmapped warning.

**A sale maps to a finished product only — never straight to a recipe.** A POS
line is a thing sold over the counter, which is what a finished product models;
the recipes behind it are reached through `finished_product_items` when the sale
is exploded. `target_type` is therefore `finished_product` or `ignore`, enforced
in three places: the picker in `sales.js` loads only `finished_products`,
`sanitizePosTargets()` scrubs anything else off whatever the review screen posts
to `/preview` and `/commit`, and `explodeSale` has no top-level recipe branch.
Legacy `target_type='recipe'` rows are **not** migrated — they fail the `nameOf`
lookup at draft creation and demote to unmapped (`match_source='stale'`), so the
reviewer re-links them once and the upsert overwrites the old rule. Committed
`pos_sale_lines` are history, left alone.

**The two-level BOM limit is load-bearing.** `finished_product_items` may
reference a recipe or a product, but `recipe_items` has no `item_type` — a recipe
holds only products. `explodeSale`/`explodeRecipe` in `src/index.ts` rely on that;
if `recipe_items` ever gains an `item_type`, the depth guard turns a silent
infinite loop into a loud error. `explodeRecipe` is still very much in use — it is
how a finished product made of recipes reaches its raw materials.

**`recipes.production_mode` prevents double-counting** and must not be bypassed.
It is read where a finished product's line references a recipe: `on_demand`
(default) explodes that line into raw materials; `batched` deducts the recipe's
`batch` bin instead and leaves Produce Batch to refill it. Doing both would count
the same flour twice. Migration `0043` backfills `batched` for any recipe already
holding batch stock.

**A `batched` line falls through to raw materials when the bin can't cover it**
(`takeFromBatch`). Press Produce Batch and the ingredients leave at prep time and
the sale draws the bin down; skip it and the bin is empty, so the sale takes the
ingredients instead. Either way **every ingredient is charged exactly once**,
which is what makes Produce Batch optional — the old always-deduct-the-bin
behaviour meant a kitchen that forgot the button never moved its ingredients at
all, and food cost read better than reality, silently.

Three things this depends on. `ctx.batchRemaining` is a **running balance** that
`takeFromBatch` spends down — a per-sale re-read of the same opening figure would
let a 6 kg tub satisfy ten 1 kg sales. `planPosDepletion` therefore iterates
**oldest sale first**, or file order decides which day a tub ran dry. And when the
two units can't be bridged the whole line stays on the bin (pre-existing
behaviour) rather than guessing a split — a bad comparison must never manufacture
a raw-material deduction. The split is surfaced as `fell_through` on `/preview`
and `/commit`, and `sales.js` explains it, because a bin **and** its ingredients
both moving looks exactly like the double-count it isn't.

**Idempotency is three layers**: `pos_imports.content_hash` (same file re-uploaded
→ 409, overridable with `force`), the partial unique index on
`pos_sale_lines.external_ref` (the real guard — overlapping date ranges), and the
`status='Action Required'` gate on commit. The commit route **pre-queries**
existing refs and skips those lines; letting the index throw would roll back the
whole `DB.batch()`.

`planPosDepletion()` is shared by `/preview` and `/commit`, so the panel a user
approves is produced by the code that writes. Movements aggregate per ingredient
**per business day** (per import above `POS_MAX_MOVEMENTS`), write
`stock_log.reason_code='usage'` and carry `pos_import_id` — which is what lets
`/void` reverse exactly its own movements. Inventory updates are **relative**
(`quantity = ROUND(quantity - ?, 6)`), never absolute, so they don't race a
concurrent Produce Batch. A unit that won't convert drops that one deduction and
warns; it never aborts the import. Negative stock is allowed and reported.

P&L revenue is **derived**, never written into `sales_monthly`: `/api/pnl` returns
`sales.by_month` from `pos_sale_lines`, and `sales_monthly.revenue_source`
(`'auto'`|`'manual'`) decides which figure `pnl.js` shows. Voiding an import flips
the month back to the typed figure on its own.

Known gap: a recipe left on `on_demand` can still be sent through Produce Batch,
creating batch stock nothing draws down.

**Two bugs found by the first realistic week of sales (2026-10-06), both invisible to
every earlier test.** (1) *Any file of 100+ lines 500'd on Confirm & Import:* the duplicate
pre-query put 200 refs in one `IN (…)` and D1 allows 100 bound values per statement
("too many SQL variables"); local SQLite allows 32,766, and every test file had under 100
lines. Lists are now cut with `D1_IN_CHUNK` (90) — use it for any `IN` built from a list.
(2) *A product used in two units on the same day was under-deducted:* `planPosDepletion`
tried to convert the second unit onto the first with no product facts (so can ↔ kg always
failed) and stored the failure with `agg.set(...)`, each later amount replacing the one
before. Deductions are now totalled per ingredient, day **and unit**, converted into the
bin's unit with the product's sub-unit and can weight, then folded into one movement per
ingredient per day. `tests/sub-unit-stock.test.mjs` pins both; the sandbox test sells one
product by the can and twice by weight on the same day.

**A refund takes its money off sales and moves no stock (2026-10-13, no migration).** The
reader used to drop refund rows and the page never showed its own "Ignored 1 row" message,
so sales read higher than the till's net sales. Now a row whose Event Type is `Refund`
becomes a line with **quantity 0** and every amount **negative** (`posAsRefund()` in
`pos-parse.js`, whichever sign the till wrote). Quantity 0 is what keeps stock out of it:
`explodeSale` returns nothing for it, with no server change. The user's rule: a refunded
dish was already made, so its ingredients stay used. The review screen says "N refunds in
this file ($X)", an item's row carries a "1 refund" tag, and an item with only a refund in
the file is a "Refund only" row with nothing to link (`posItemState` → `'refund'`); the
linked / not-linked percentages are worked out from the items that sold. A refund lands in
the month of the refund, not of the sale, as the till reports it. Other event types and
non-item lines are still dropped; a file with no sale at all is still refused.
`tests/pos-parse.test.mjs` + `npm run test:pos`.

**The Void confirmation says the stock stays** (same day): voiding an invoice never touches
the shelf (a count since the delivery may already have corrected it), and the prompt now
says so and points at Recount, except on Essential. Taking the stock back was considered
and left out by decision: the user never voided an invoice in seven years.
