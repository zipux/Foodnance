# Profit and loss

> Moved word for word from `CLAUDE.md` on 2026-12-14, so "above" and "below" may point to another file in `docs/notes/`.

### The P&L sum is written once (2026-10-13, no migration)

The Net Sales / Costs / Profit strip on the Home page had its own copy of the P&L sum, and
the copy had drifted three ways: it ignored imported till sales (so a Pro restaurant saw
"Net Sales: —"), always counted food as bought, and charged a fixed cost outside its
start/end months. **There is one copy now: `periodProfitSummary(months, d, basisChoice)` in
`utils.js`.** `render()` in `pnl.js` calls it and only draws; `loadPnlTile()` in `home.js`
shows one month of it through `monthProfitSummary()`. The by-days shares and the fixed-cost
month rule live there too (`monthProfitAllocation`, `monthProfitAllocationRange`,
`monthProfitFixedDated`, `monthProfitDayNum`); `spreadAllocation`, `spreadAllocationRange`,
`recurringActiveIn` and `_dayNum` in `pnl.js` are one-line names for them, so **a test that
loads `pnl.js` must load `utils.js` first**. The strip follows **this browser's** P&L choice
of bought or used (`localStorage['pnlBasis']`, used only when the counts allow) and says
which in small print, plus "No sales for this month yet".

Done in two steps at the user's request. The body was moved out of `render()` **word for
word**, then proven by drawing the page with the old and the new code on the same data and
comparing every character: 1,120 cases over 40 local data sets (7.4 million characters) and
18 cases on Trattoria Aurora's real staging data, all identical; the tool was checked by
breaking the new code four ways on purpose. **Not in the shared sum:** the exact-dates short
view (`renderDays`), which keeps its own smaller arithmetic. `tests/month-profit.test.mjs`
checks the sum and fails if either page grows a private one again. Because `utils.js` is
cached by its `?v=`, a change to the shared sum needs the `?v=` bumped on **every** page
(`tests` enforce one version everywhere): a page served an old `utils.js` with a new
`pnl.js` would have no P&L at all.

### A count is "before opening", and is carried to the edge of the period (2026-10-12, no migration)

**One rule for whole months and exact dates** (the user's decisions): a count dated a day is
the shelf at the **START** of that day (a Monday count, then a Monday to Sunday week). So in
`/api/pnl` the opening count is the latest on or before the **first** day, and the closing
count the latest on or before the day **after** the last day, and it must be later than the
first day. Counts on 7 and 14 Sep bracket 7..13 Sep; a count on 1 Oct closes September and
opens October. Before this, whole months read a count as the END of its day; the figures
only differ for a count dated the 1st. The waste report reads counts one day on for the same
reason (`countStart`/`countEnd` on `wasteReport`): what the count of 1 Oct found missing is
September's.

**When the count is not on the edge, the shelf there is estimated** (`carry()` inside
`/api/pnl`): the count + what was bought since − what was recorded as used since
(`stockUsedBetween`: stock taken off by committed, un-voided sales imports, and waste recorded
by hand; never count lines). Both ends, so September's closing figure is October's opening
figure and the months add up to count-to-count. This is the fix for the full-restaurant
test's biggest finding: with Monday counts a month closed on its last Monday but carried all
its purchases (September 26.6%, October 9.4%). **Only when the till sales for every one of
those days are imported** (`salesCover`: inside one run of imports that took stock off day by
day, files up to two days apart counting as one run): with no sales nothing says what was
used, and the estimate would read every delivery as still on the shelf. Otherwise the count
stands as it was (the old behaviour) and `cogs.opening_gap` / `closing_gap` let the page say
so. `cogs.opening_estimate` / `closing_estimate` = `{ from, to, bought, used }`;
`pnlCarryNote()` words both on the monthly statement and the short view, and the cost line
says "(estimated)". `opening_date` / `closing_date` are still the counts' own days. Fail-soft:
if the estimate throws, the counts stand. Known limits: stock lost with no record is not in an
estimate until the next count; an import with unmapped items under-records what was used; a
very large import whose movements were collapsed to one line per file does not count as
cover; a month still running is never estimated to its end (no sales yet), so it reads as
before. `npm run test:estimate` (needs the sandbox).

### The P&L for exact dates — the short view (added 2026-10-12, no migration)

Pro only. The P&L page's period box (`#pnlPeriod`) has two sections, **Whole months** and
**Exact dates**; the one in use is marked (`pnlMarkPeriod`). Exact dates holds a **Between two
stock counts** list and two date boxes (`#pnlDatesBar`, hidden until the plan is known to be
Pro; an operator viewing as a customer sees it too). It opens a **short view**: imported till
sales, food, drinks, waste / missing, wages, and food + drinks + wages. Nothing else. Typed
monthly sales, fixed monthly costs, one-offs, supplies and net profit are stored per month and
are **never split into days** (the user's decisions: no percentages when no sales were
imported for the dates; wages not entered are said, never shown as $0). The month row is
unchanged, and picking a month leaves the short view.

`/api/pnl` takes `from`/`to` as `YYYY-MM-DD` for **both** ends (`byDay`); a mix is a 400.
`GET /api/pnl/count-days` lists the full counts' days for the shortcut list (`countPeriods()`
in `pnl.js`). The short view defaults to True COGS whenever the counts allow, whatever the
monthly page's sticky choice. Wages are each pay period's share by days (`dayAllocation`).
`tests/pnl-exact-dates.test.mjs` + `npm run test:exact-dates` (needs the sandbox).

### Taxes on the P&L: PST counts, GST/HST does not (2026-10-12, no migration)

The user's decision, from note 6 and 18 of the full-restaurant test. **GST/HST is claimed
back, so it is never a cost; PST is not, so it is one.** (General understanding, not tax
advice.) Two changes in `/api/pnl`:
- **`purchase_pst`**: the sum of `invoices.tax_pst` over Closed, un-voided **supplier**
  invoices in the period. The page shows it as its own running-cost line, "Provincial sales
  tax (PST)", and the Home tile adds it too (the two profits must agree). Never inside food
  cost: ingredients mostly carry none, and it would move the food cost % for a reason that is
  not food. It is not in the exact-dates short view (a running cost, like supplies).
- **An expense bill counts as its total less its GST** (`total − tax_gst`, never below zero).
  Any PST on the bill stays inside that amount, which is why expense bills are left out of
  `purchase_pst`. The invoice screen's expense box now shows **GST / HST on this bill**
  (`#detailExpenseGst`, prefilled from what the reader found) and `confirmExpenseInvoice`
  saves it as `tax_gst`; before, the box holding it was hidden in expense mode.
Computed at read time, so bills saved earlier with a GST the reader found dropped by that
amount the day this shipped. **Known limit:** the reader files Quebec's QST in `tax_pst`, and
QST is claimed back; a Quebec account would need a per-account switch (not built, no Quebec
customers). `npm run test:taxes` (needs the sandbox).

### Tax names by province (added 2026-10-22, migration `0068`)

`organizations.province` (two letters; Quebec not offered; every account before 0068 = BC) names
the taxes on screen. **Amounts never depend on it**: the reader files GST/HST in `tax_gst` (claimed
back, never a cost) and PST/RST in `tax_pst` (a P&L cost line), whatever the province. `taxNames()`
in `utils.js`: BC/SK GST + PST, MB GST + RST, AB and the territories GST only, ON and the Atlantic
provinces HST only (`prov: null`, `provOr: 'PST'` for an invoice that carries one anyway, e.g. a BC
supplier's PST, which is always shown). The P&L PST line, its tax sentence, the invoice screen's
tax boxes and summary use it; the PST box hides where there is no provincial tax and the invoice
has none. Set by the owner's address at sign-up (0069; **Add a restaurant** stopped asking for it 2026-12-13, so a new account reads BC until then), changed in the admin list (`POST
/api/admin/organizations/:id/province`, super-admin only). `/api/auth/me` sends `province` (the
viewed org's for an operator) from `orgProvince()`, a fail-soft read **outside**
`SESSION_USER_COLUMNS`, and create/list read and write it fail-soft too, so a database without
0068 still signs in and creates accounts (they read BC). The three province lists (server
`PROVINCES`, `utils.js`, admin list picker) are pinned equal by `tests/tax-names.test.mjs`.
**Apply `0068` before deploying** (by file / `--command`). `npm run test:province` (needs the sandbox).
