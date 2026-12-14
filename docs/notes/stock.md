# Stock, counts, waste and the stock log

> Moved word for word from `CLAUDE.md` on 2026-12-14, so "above" and "below" may point to another file in `docs/notes/`.

### Stock for a product bought by the pack (added 2026-10-06, no migration)

A case of 6 cans, 0.8 kg a can. Costing has bridged this since `subUnitWeightRate()`;
**stock** did not, and each path failed differently: Produce Batch stopped, the sales import
skipped the ingredient, the stock take valued 12 cans as 12 cases, and Pack Run took the bare
number (20 cans left the shelf as 20 cases, silently). Now `invSubUnitFactor()` (`utils.js`)
and its twin `subUnitFactor()` (`src/index.ts`, **keep in sync** —
`tests/sub-unit-stock.test.mjs` compares them pair by pair) bridge three kinds of unit for a
product with `sub_unit_name` + `sub_unit_qty`: the sub-unit; a **weight**, through
`avg_weight_per_unit` read as the weight of ONE sub-unit; and a **pack**, which is *any*
unit that is not a measure, not "each" and not the sub-unit — case, box and carton all mean
"units per pack" pieces (the user's decision; wrong only if two suppliers' packs differ).
Volume stays out. It is the **last** branch of `invConvertQty` / `invConvertUnitCost` /
`convertQty` / `convertUnitCost` and runs only when the caller passes the product's sub-unit
(`invSubOf(product)` / `subUnitOf(row)`), so nothing that converted before changes and
recipe costing (`liveProductLineCost`) is untouched. Callers that pass it: `upsertInventory`
(every browser stock movement), `_reconcileInventoryUnit` (so the stocking unit can be
changed case → can and the quantity follows), the FIFO layer (`opts.sub`), the Inventory
page's bin value, `planPosDepletion`, and `valueTake`'s `priceInto`. A weight with no can
weight is refused with "add the weight of one can". **Pack Run** now computes every line
through `prLineDeduction()` (preview and run share it) and writes nothing if any line can't
be converted — the old `?? 1` fallback is gone. **Produce Batch** does the same: it builds
one list of movements (ingredients out, batch in), runs `invHelpers.planInventoryMove()` on
all of them — the no-write first half of `upsertInventory`, so the check and the write can't
disagree — and only then marks the recipe made-ahead and writes; before, a line that
couldn't convert stopped it *after* the ingredients above it had left the shelf. Known and
left alone: the rule assumes one pack = `sub_unit_qty` pieces, which costing only
agrees with when the purchase's `pack_qty` is 1. `npm run test:sub-unit-stock` (needs the
sandbox). `npm run test:integration` has skipped since sign-in was added (it never logs in).

### Merging or grouping products converts the stock (2026-10-06)

`mergeInto()` used to pool two bins with `quantity = quantity + ?`: 10 lb of mozzarella
merged into a bin counted in kg became 10 kg. `mergedStockIn()` now converts the absorbed
bin into the survivor's unit (`convertQty`, trying the survivor's weight / sub-unit facts
first, then the absorbed product's) and the survivor gets one `stock_log` line
(`reason='Merged product'`, `reason_code='correction'`) so "Stock after" still adds up.
When nothing bridges the units the merge is **refused with 409** (`MergeRefused`) before
any write; an empty bin merges freely. Group checks every bin up front, because the group
as a whole is not one transaction and must not stop half-way with the survivor renamed.
A merge also re-points **past count lines** (`stock_take_items`) to the survivor: a count is
valued at read time from the purchases of the product each line points at, so a line left on
the absorbed product was worth $0 once its purchases had moved (a $6,197 count read $6,145).
The line keeps its own unit and quantity. Not retroactive: lines orphaned by a merge made
before this still point at the archived product. `npm run test:merge`.

### Record waste and Recount replace Adjust Stock (added 2026-10-06, migration `0063`)

On a **restaurant** account each Inventory row has two buttons, **Record waste** and **Recount**,
instead of the three-way Adjust Stock window. The old window let a restaurant add stock by hand
("Received / delivery" raises the shelf with no invoice behind it, so the P&L never sees the
purchase and food cost reads low), remove "Kitchen usage" that a sales import had already taken,
and type an exact amount that overwrote the bin and left no record. Now:

- **Record waste** — `POST /api/inventory/:id/waste { qty, reason_code, note }`. Remove only,
  and **relative** (`quantity = ROUND(quantity - ?, 6)`), so it cannot overwrite a sales import
  landing at the same moment. Only the reasons in `WASTE_REASONS` (server) =
  `WASTE_REASON_CODES` (`utils.js`): spillage, breakage, staff meal, sample/comp, **menu
  testing** (the user's addition: a test dish has no sale behind it), theft/loss, other.
  `tests/waste-recount.test.mjs` fails if the two lists drift. The page refuses waste larger
  than the shelf and points at Recount, so a wrong shelf number is never filed as waste.
- **Recount** — `POST /api/inventory/:id/recount { counted_qty, reason_code?, note?, count_date? }`.
  Sets one bin to what was counted (0 allowed) and saves it as a one-item count:
  `stock_takes.kind = 'recount'` (0063), which shows in Past Counts with a "Recount" tag, the
  item's name and no stock value. **Only `kind = 'full'` counts bracket a period in `/api/pnl`**
  or drive the Inventory page's counted marks — otherwise recounting one cheese on the 20th
  would close the month on a shelf of one cheese. **Apply `0063` before deploying.** (Applied to staging and
  production 2026-10-06 by `--command`, unrecorded; pre-change production bookmark
  `000005ee-00000000-000050fc-caae2647afa67bef6bff5a1c371537e4`.)

One modal, three modes (`adjustMode` in `inventory.js`). A **commissary keeps the old Adjust
Stock** (`/adjust`) by decision — moving stock by hand is their workflow, and there are no
commissary customers to ask yet; `stockButtonsHtml()` picks by `window.__accountType`, drawing
an unknown type as a restaurant and redrawing on `dm:plan-known`. `/adjust` itself is unchanged
and still trusts the browser's total. `npm run test:waste` (needs the sandbox).

**The P&L shows where it went** (`wasteReport()`, returned as `waste` on `/api/pnl`, Pro only,
fail-soft). Two blocks under the cost lines, each opening to its entries: **Waste** — every
stock-log line with a waste reason, by reason, from Record waste, a recount, or a full-count
line where a reason was picked; and **Missing at the count, no reason given** — lines of a
submitted count that came up short with an empty reason. Both are priced through
`stockValuer().valueRows` at the price current on the day. A count's lines are dated by the
count's own day (`count_date`, else its `submitted_at`), the day the P&L files the count under. **They explain the cost and are
never added to it**: lost stock is already inside true COGS because the closing count found
less, so gross profit is untouched (`tests/waste-recount.test.mjs` pins that). Known limits: a
count line given a non-waste reason (kitchen usage, correction, transfer — the count sheet
still offers those) appears in neither block; lines counted *over* are not netted off; a
hand-recorded waste entry is dated by its UTC timestamp, while a count's lines use the count's
own day (0062).

### The stock movement log (redone 2026-10-06, no migration)

Inventory → **Stock Log**, and the clock icon on each row opens it on that one item. It reads
`GET /api/stock-log` (`from`/`to` as instants, `inventory_id`, `q`, `kind`, `offset`; 200 a
page, `has_more`), which **filters on the server** — the old window loaded the latest 500
lines and filtered those in the browser, so an older date range answered "No movements found"
for movements that existed. Opens on the last 30 days; the one button under the table loads
more lines inside the dates shown, or else the 30 days before. `kind` is derived per line by
`STOCK_LOG_KIND_SQL` (sales, waste, count, production, delivery, other; a count line with a
waste reason is *waste*, so the filter matches the P&L's waste block). A line links to its
invoice (`?open=`, resolved from the number in "Invoice stock-in: N" only when that number is
one invoice's alone), its count (`/stock-take.html?history=1&open=<id>`) or the Sales page.

**"Stock after" is not stored.** It is the bin's quantity now less every change **recorded**
after the line (a window `SUM` per `inventory_id` ordered by `rowid`, computed before the
filters so a filtered line keeps its true figure). **Recording order, never `moved_at`:** a
sales import is dated by the day of the sale but takes its stock off the day it is uploaded,
often after that week's deliveries and counts. The first version walked back by date and, on
production, put Tuesday's sales before a count that had already absorbed them and showed a
shelf of −1.4 kg. The list is in the same order, so the column reads as one story; the Date
column says which day a line is about, and so can look out of order. NULL when the bin is
gone.
It is only as true as the log is complete: a quantity changed with no log line (the generic
`PATCH` on `inventory`) shifts every figure before it, and lines from before a bin's unit was
changed are shown in today's unit.

**The log is history: add, never change or delete.** The P&L's waste totals, undoing a sales
import and "Stock after" are all read back from it. So "Clear All Log" is gone, removing an
item from inventory keeps its lines, and the generic table routes refuse `PUT`/`PATCH`/`DELETE`
on `stock_log` (`stockLogIsHistory`, 409). `POST` stays open — the pages write lines through
it. Gone by decision: the "Lot #" column (nothing ever filled it; maybe for commissaries
later) and any dollar value on a line. `tests/stock-log.test.mjs` + `npm run test:stock-log`
(needs the sandbox).

### Past stock counts are read only (added 2026-10-06, no migration)

The Stock Take page lists every submitted count under the start panel (date, items counted,
short/over, stock value); opening one shows each line (expected, counted, difference, reason),
what the differences were worth, and a **note** box. That note is the only thing that can be
written on a past count (`stock_takes.note`, a column that existed since `0015` and was never
used). It is reached from the **Past Counts** button on the Inventory page
(`/stock-take.html?history=1`, which shows the list even while a count is in progress); the
only other link there, Start Stock Take, opens a count, so without the button nobody could
find the list. There is deliberately **no re-open, edit or delete**: submitting a count set the shelf,
and every movement since and each month's true COGS were built on it. A wrong count is put
right on the Inventory page or by the next count. Routes: `GET /api/stock-take/history`,
`GET /api/stock-take/history/:id`, `POST /api/stock-take/history/:id/note` (list declared
before `:id`). Values come from **`stockValuer(db, org)`**, the valuation lifted out of
`/api/pnl` so the history and the P&L share one copy (`valueTake` for a whole count,
`valueRows` for any list of quantities — the differences). Counts are dated by
`STOCK_TAKE_DAY` (0062). Known limits: who submitted a count is not recorded; and "read only"
is the screen's and these routes' promise — the generic `/api/tables/stock_takes` routes can
still PATCH a count (the integration tests backdate takes that way).
**A reason for a difference is optional** (the user's decision, same day): the page used to
refuse to submit until every line that differed had one, which on a real sheet is nearly every
line. An unexplained difference is logged by the server as `'Stock take'` / `stock_take`.
`tests/stock-take-history.test.mjs` + `npm run test:history` (needs the sandbox).

### A stock count's day, and which till sales are drinks (added 2026-10-06, migration `0062`)

Both found running a full October on Pro Test Account. **Count day:** `/api/pnl` chose the
opening and closing takes by `date(submitted_at)`, a UTC day — so a count made in Vancouver
on the 30th at 9 pm (already the 1st in UTC) opened no month, and true COGS either vanished
or used the wrong take. The Stock Take page now sends `count_date`, the day on the device's
own clock; `localCountDate()` keeps it only if it is a real date within one day of the
server's (a wrong clock or a hand-made request is dropped), and the P&L uses
`COALESCE(count_date, date(submitted_at))`. Takes from before `0062` have only the UTC day.
**Apply `0062` before deploying** — the submit `UPDATE` and the P&L queries name the column. (Applied to staging and production 2026-10-06 by `--command`, unrecorded; pre-change production bookmark `000005e8-00000000-000050fb-e7d657780aba4abe8c781de9e71804b9`.)
**Drinks:** imported sales split food/drinks by joining the till's category to the account's
own category names, so "Drinks", "Beer" and "Wine" all counted as food. `isDrinkSale()` now
keeps that match when there is one (the category's own type wins, drink or not) and otherwise
reads the name for a whole drink word (`DRINK_WORDS`; the list is the user's, a guess by
design). It moves money between the two sales lines only; the total cannot change.
`tests/count-date-and-drinks.test.mjs` + `npm run test:count-date` (needs the sandbox).

### Stock-take valuation (true COGS)
`valueTake()` inside `/api/pnl` prices a submitted stock take. Two things about it
are easy to get wrong:

**The count and the price are in different units.** `stock_take_items.counted_qty`
is in the *bin's* unit; `product_entries.cost_per_unit` is per the *pack* unit the
product was invoiced in. They must be reconciled with `convertUnitCost()` before
multiplying — potatoes invoiced at $1.65/lb and counted as 50 kg are worth
$181.88, not $82.50. This error does **not** cancel between the opening and
closing takes (it scales with stock on hand), unlike the prepped-stock gap below.
A pair that can't be bridged keeps the unconverted figure rather than dropping to
zero, which would understate closing stock and overstate COGS.

**Counted prep is valued by what went into it.** Batch and finished-product counts
used to be collected and then priced at zero — the price lookup matches against
`product_entries`, and nobody ever invoiced a tub of sauce — so prep and packed
stock were invisible to COGS. `explodeToRawMaterials()` now breaks those lines
down and `priceInto()` values the result by the same rules as a counted raw
material.

`explodeToRawMaterials` is deliberately **not** `explodeSale`. That one answers
*where should stock come from*, so it honours `production_mode` and takes a
batched recipe out of its bin; this answers *what is physically inside this*,
which has one answer however the kitchen made it. Counting a packed product AND
the batch behind it is not double counting — two shelves, two real things.

Valuation is computed at **read time and never stored**, so this re-valued every
historical period the moment it landed. Accepted deliberately (2026-08-03): every
account holding stock takes was a test account. If real customers ever need
reported months frozen, store the valuation at submit time — do not add a cutoff
date to `valueTake`.

**Job B, closed 2026-10-04: prep nobody recorded can be counted.** The count sheet
was built from `inventory` rows alone, so a restaurant that cooked a tub without
pressing Produce Batch was never offered it, and its raw materials read as a
phantom shortfall. `POST /api/stock-take/start` now also adds a line for every
recipe that has no batch bin: `item_type='batch'`, expected 0, the recipe's yield
unit, and **an empty `inventory_id`** (that is how the page and submit tell them
apart). Counted above zero, submit creates the bin (or adjusts one produced since
the sheet was made), logs it with `reason_code='production'`, and sets the recipe
to `batched` so sales draw the tub first, exactly as after Produce Batch. Left
blank or counted zero, nothing is created. On the page these lines are optional:
they stay out of the progress count and the "not counted" warning unless counted
(`isUnrecordedPrep` / `countableItems` in `stock-take.js`). `npm run test:prep`
(needs the sandbox).

**A Pro restaurant's recipes are taken to be made ahead** (`prepStockAssumed()` in
`utils.js`). The recipe form saves `batched` for them, and offers one box, "Made to
order — never kept in stock", which saves **`to_order`**: a third `production_mode`
value that sells exactly like `on_demand` (anything not `batched`/`ignore` explodes
to raw materials) and is the only thing left OFF the count sheet. Legacy
`on_demand` recipes are still listed. Safe because of the fall-through: `batched`
with no tub takes raw materials. Side effect handled in `sales.js`: with every
recipe `batched`, the "prep was used that had never been recorded" note would list
the whole menu on each import, so for these accounts it shows real splits only (a
tub that ran short). Essential restaurants and commissaries are unchanged.
Known limit: a super-admin *viewing as* an account gets their own plan and type in
the browser, so the box does not show for them and a recipe they save keeps the
dropdown's value.
