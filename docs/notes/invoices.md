# Invoices and AI reading

> Moved word for word from `CLAUDE.md` on 2026-12-14, so "above" and "below" may point to another file in `docs/notes/`.

### AI invoice/recipe parsing
`/api/ai/parse-invoice` and `/api/ai/parse-recipe` call the Anthropic API directly (`fetch` to `api.anthropic.com/v1/messages`, model `claude-opus-4-8`) — there is no SDK dependency. They return JSON matching an inline schema. Supplier dedup (`classifySupplierMatch` + Levenshtein) and `parsePackSize`/`inferCategory` heuristics in `src/index.ts` clean up extracted data before it hits the DB. Outages come from the key, not the code — see "Secrets" above.

**Monthly parse cap (migration `0041`).** Invoice parsing is metered per organization per calendar month; recipe parsing is deliberately not (it's a one-time onboarding cost). `PLAN_INVOICE_CAPS` sets the plan defaults (**Essential 80, Pro 200** since 2026-10-12, as the pricing page says; an account created before `NEW_INVOICE_CAPS_FROM`, 11 Oct 2026 UTC, keeps `PLAN_INVOICE_CAPS_BEFORE` = Essential 150, Pro uncapped — the user's decision, "only new accounts"; `planInvoiceCap()` picks the table from `organizations.created_at`, so every query that reads the cap must select `created_at`) and `organizations.invoice_cap` overrides it per account — **NULL** = plan default, **0** = uncapped, **N** = capped at N. `effectiveInvoiceCap()` resolves the two. The check runs at the top of `/api/ai/parse-invoice` *before* the Anthropic call, so a blocked parse costs nothing; it returns 403 `{ upgrade_required: true, cap, used }`, which `callClaudeParse` in `public/static/invoice.js` turns into an amber `showCapBlocker` panel rather than a red error.

Usage is counted from **`ai_parse_log`** (one row per API call, written server-side), *not* from `invoices.ai_cost` — the latter is accumulated client-side and saved only when the invoice is saved, so abandoned parses would be invisible and multi-page invoices would count once. `invoices.ai_cost` remains the per-invoice figure shown on the invoice screen. Refusals are logged to `ai_cap_blocks`, because a hard block hides the demand it blocks and that demand is the evidence for whether paid overage is worth building. Both tables are org-scoped and covered by `tests/org-scoping.test.mjs`.

### The server owns invoice status (added 2026-10-03, migration `0059`)

Invoices are written through the generic table routes, so until now `status` was
whatever the browser sent. `guardInvoiceWrite()` (called from the generic
POST/PUT/PATCH/DELETE when `table === 'invoices'`) now enforces: **create** is always
`'Action Required'`; the only status **move** is Action Required → Closed (approving,
not on a voided invoice), and resending the current status is fine; a **Closed** invoice
can't be deleted (void it); `voided_at`/`void_reason` are stripped, so only
`/api/invoices/:id/void|restore` touch them. The invoice screen's status dropdown is gone
(a read-only badge now), and Save Changes no longer sends a status. The
`/api/ensure-invoice` stub is now **`'Manual Entry'`** (was `'In Processing'`, which
nothing ever advanced; production had none). This is the foundation for the planned
operator-check **Processing** state: the server can now decide a new invoice's status
and refuse the customer moving it. Tests that need a Closed invoice must create it and
then PATCH it to Closed, like Confirm & Save. **Goods or expense bill is fixed once Closed**
(2026-10-22): `invoice_kind` and `expense_category` can't change on a Closed invoice (409; same value
resent is fine) — a Closed goods invoice's lines stay in food cost, so flipping it to expense would
count the money twice. The fix for a wrong one is Void and re-upload. **Apply `0059` before deploying.**
`npm run test:invoice-status` (needs the sandbox).

### Operator check — the "Processing" status (added 2026-10-03, migration `0060`)

A new account's uploads go to **`'Processing'`** first. The customer sees them (blue "Our
team is checking your invoice" banner, headline + photo only), can delete one or turn its
photo, and nothing else; the server refuses any other change (`guardInvoiceWrite`). The
operator opens it while **viewing as** and gets the normal review screen with **Release to
customer** in place of Confirm & Save: `POST /api/admin/invoices/:id/release` writes the
working copy back into `parsed_data` (`workingCopyToParsed()`), copies vendor / number / date /
total onto the row, marks it checked (`reviewed_by/at`) and moves it to Action Required. The
customer then approves it as before. **Who gets it:** `organizations.review_mode`, set from the
admin **Check first** column (`POST /api/admin/organizations/:id/review-mode`): NULL/`auto` =
the `FIRST_MONTH_DAYS` (30) after the owner's first sign-in (`started_at`, 0058; not signed in
yet counts as the first month), `processing` = always, `direct` = never. `reviewsInvoices()`
decides for both the upload and the admin screen's `reviewing_now`, so they can't disagree.
**48-hour release:** Pages has no cron, so `releaseOverdueInvoices()` runs on every invoice
list/detail read (that org) and on the admin screen (all orgs, the one allowlisted unscoped
statement in `tests/org-scoping.test.mjs`): overdue Processing → Action Required with
`auto_released_at`, `reviewed_at` left NULL so it stays in the "not checked" queue. Admin
Waiting column shows **"N to release · auto in Nh"** on top. **No customer emails** by
decision; they look at the Invoices page. Everything fails soft to the old behaviour
(Action Required) if `0060` isn't applied, except the admin list, which selects
`review_mode` — **apply `0060` before deploying**. Tests that create accounts and need
ordinary invoices set them to `direct` first. `npm run test:processing` (needs the sandbox).

**"Invoices to check" email to the operator (2026-12-17, migration `0070`).** Nothing else
told the operator an upload was waiting, and unchecked ones reach the customer after 48 hours.
A customer's upload saved into Processing (the generic `POST /api/tables/invoices`; never the
operator's own upload while viewing as) runs `noticeInvoicesWaiting()` after the response
(`waitUntil`). It emails `OPERATOR_NOTICE_TO` = hello@foodnance.com — business, the waiting
invoices (supplier · number · total, uploaded at), when the first is released unchecked, a link
to `/admin`, all times in **Japan time** (the operator lives there); `[STAGING]` in the subject
on staging. **One email per batch, not per upload:** send unless an email already went out at
or after the oldest invoice still waiting. So more uploads while those wait send nothing; once
all are released or deleted the next upload emails again; releasing only the older ones leaves
no later upload unannounced. Every attempt is a row in **`operator_notices`** (tenant table,
in `PURGE_TABLES`, never in `ALLOWED_TABLES`), written as `'sending'` by the same INSERT …
SELECT that checks the rule (two uploads at once can't both email), then `'sent'` / `'failed'`
with the error. Only `'sent'`, or `'sending'` younger than 10 minutes, counts as told, so a
failed email is retried on the next upload. Never throws, never fails an upload. Uploads that go
straight to Action Required (after the first month) send nothing. **Apply `0070` before
deploying** (it only creates the table). `npm run test:operator-notice` (needs the sandbox; it
has no Resend key, so it reads the `operator_notices` rows; the email itself was checked on
staging 2026-12-17).

### Account start date — "accept invoices from" (added 2026-10-03, migration `0058`)

A new account only takes invoices dated **on or after 7 days before its owner first
signed in**. A fixed line, not a rolling window: an account started Oct 1 accepts a
Sep 24 invoice on Oct 15, never a Sep 20 one. `markOrgStarted()` stamps
`organizations.started_at` once (invite accept, or first login on a legacy password
account) and sets `invoice_start_date` to 7 days earlier unless the operator already set
one. `/api/ai/parse-invoice` refuses older invoices with 422 `{ before_start_date }`
**after** the AI read (only the AI knows the date), so a refusal still counts toward the
cap; nothing is saved, and the upload page shows a panel with the date it read.
**Not checked:** undated invoices (accepted by decision), a page added to an invoice
already in the org (`invoice_id` form field, verified against the org), super-admins.
The upload page shows the date up front (`/api/account/plan` → `invoice_start_date`);
the admin screen's **Invoices from** column changes or clears it
(`POST /api/admin/organizations/:id/invoice-start-date`). Accounts that already had a
user were backfilled `started_at = created_at` with **no** date limit. Known quirk:
clearing the date *before* the owner's first sign-in doesn't stick — the first sign-in
fills it. `started_at` is also where the planned "first month of operator checking"
will count from. **Apply `0058` before deploying** (by file, never `db:migrate:prod`).
`npm run test:start-date` (needs the sandbox; `TEST_AI=1` adds 3 real reads to prove
the refusal).

### Duplicate-invoice block: number + supplier (2026-10-03)

The upload page blocks a duplicate via `POST /api/invoices/duplicate-check`: same
invoice number (exact, voided invoices count, own org only — as before) **and** the same
supplier, where "same" is `classifyNameMatch`'s `'auto'` tier only (Sysco / SYSCO, Sysco
Foods / Sysco Food — *not* the looser "Did you mean" tier, so two different suppliers are
never confused). A blank supplier name on either side still blocks. Before this, the
number alone blocked, so two suppliers both numbering from #1001 collided. Still
browser-side only (the server doesn't re-check on save), unchanged by decision.
`npm run test:duplicate`.

### A supplier's pack-size change is flagged, not overwritten (2026-10-06)

Every approved line is remembered per supplier (`product_mappings`, pack size included), and
`applyProductMappings()` on the upload page used to put the remembered pack over whatever
was just read: spaghetti printed as 10 kg arrived as 5 kg with no warning (half the stock,
double the price per kg). Now the remembered pack only fills a gap. When both exist and
differ (`packSizeDiffers`: spacing, case and "5.0" vs "5" are not a difference) the printed
pack stays, the old one travels with the line as `parsed_data.items[].pack_was`, and the
review screen highlights the line: "Pack size changed? Last time 5 kg, this invoice says
10 kg", **Keep** / **Use** (`keepPrintedPack` / `useRememberedPack` in `invoices.js`).
Saving is not blocked; ignoring the flag keeps the printed pack. The cost, accepted by the
user: a pack the AI misreads every time (bottled drinks) is no longer corrected silently, it
is flagged each time and takes one click. `tests/pack-size-change.test.mjs`.

### "Same as…?" is asked once (2026-10-13, no migration)

The review screen asks "Same as Ground Beef? Use it / No" when a line's name is close to an
existing product. "Use it" was always remembered (approval saves the supplier's wording in
`product_aliases`, and `/api/bulk/upsert-products` step 1b files the next one by itself), but
`POST /api/products/match` only compared names with product **names**, so it asked again on
every delivery, and answering "No" the second time changed nothing. Now the route takes
`vendor_name`, finds the supplier the way the import does (exact, else the `'auto'` tier;
never creates one) and, through `rememberedProductFor()`, answers
`{ decision: 'remembered', match }` for a wording already answered. **Same two lookups in the
same order as the import** (this supplier's wording, then one with no supplier): the import's
own code was deliberately not touched, so the two are separate copies — keep them in step;
`npm run test:same-as` files a line and checks it lands where the route said. On the screen
a remembered line shows "Files under **X** · remembered" (`l._remembered`, **display only**:
nothing Save or Confirm reads). "No" needed no fix: approving creates a product with that
name, which then matches exactly. Without `vendor_name` the route behaves as before.

### Invoice lines carry their product id (added 2026-09-23, migration `0054`)

**Applied and deployed 2026-09-23** on both environments, neither recorded in
`d1_migrations`. **Production already had the column** (TEXT, plus an index
`idx_invoice_lines_generic_product_id`), hand-added at some point and holding one
correct link — so only 0054's three backfill `UPDATE`s were run there (74 + 26 lines;
all 101 now linked, every one to a product in the same org). Pre-change Time Travel
bookmark: `0000058c-00000000-000050ef-b065e42a46b84223cb325fdcf013da6b`. Staging got the
full file (it had no invoice lines). `--file` against remote fails with an auth error
(code 10000) from this machine; the statements were sent with `--command`. Any NEW
database built from the files must still apply 0054 before running this code — it
reads and writes `invoice_lines.generic_product_id`, and an earlier attempt that wrote
the column where it didn't exist 500'd every Merge for weeks.

Why: the spending breakdown and the P&L found a line's category by matching its **name**
against product names, so any drift (a supplier alias filing "Fingerling" under "Yellow
Fingerling Potato", a rename or merge whose name cascade missed the line) put real spend
under "Uncategorized". Now the id is read first and the name match is only a fallback for
lines without one. How it's kept: Confirm & Save gets the new line ids back from
`/api/invoice-lines/:id/replace` and passes each as `invoice_line_id` to
`/api/bulk/upsert-products`, which records the product the purchase was actually filed
under; Save Changes sends each line's id back (the route deletes and re-inserts every line,
so dropping it would unlink the invoice); `mergeInto` re-points it; a rename needs nothing.
The migration's backfill links only unambiguous lines (a read-only preview on 2026-09-23
linked all 101 production lines). Lines that can still be unlinked: one added by hand while
editing a saved invoice (it has no purchase record), or a save interrupted between writing
the lines and the product import. `tests/invoice-line-product.test.mjs` (static) +
`npm run test:line-product` (needs the sandbox and `db:migrate:local`).

### Rotating sideways invoice photos (added 2026-09-23, migration `0055`)

Images only (PDFs use the browser's own viewer). Rotate-left/right buttons on the invoice
screen (review and saved) and on each staged photo on the upload page. **Display only**:
the uploaded file is never changed — the turned page is drawn to a canvas and shown as a
new image, so the zoom/fit code sees an ordinary picture; Open / Download still serve the
original. The turn is remembered on `invoices.page_rotations`, a JSON object keyed by the
page's **file key** (not page number — review and saved mode list pages differently),
degrees clockwise; the upload page writes it with the new invoice. **Apply `0055` before
deploying** (the upload page sends `page_rotations` on every image invoice, so a missing
column fails the save); applied and deployed on staging and production 2026-09-23 (by `--command`, not recorded in
`d1_migrations`; pre-change production bookmark `00000590-00000000-000050ef-b3d29d3bb046edc239bafeb4b6e5521d`).
`tests/invoice-rotation.test.mjs`. Side note: the upload page's pre-existing auto-deskew
(`image-preproc.js`) can tilt a clean page a few degrees — seen on a synthetic test image.

### Fee templates are per business (2026-10-20, migration `0066`)

`vendor_fee_templates.vendor_name` was `UNIQUE` across **every** account (0005, from before
org scoping), so a second business could never save fees for a supplier name another business
already had: the invoice screen's save failed silently (the fees were never remembered) and a
supplier rename into that name 500'd after part of the rename. 0066 rebuilt the table with a
unique index on `(COALESCE(org_id,''), LOWER(TRIM(vendor_name)))`, the routes' own lookup key,
and `PUT /api/suppliers/:id` now does the whole rename in one `DB.batch()`. Applied to staging
and production 2026-10-20 by `--command` (one multi-statement command; unrecorded; rows checked
identical to a JSON backup; pre-change production bookmark
`00000600-00000000-0000510a-9a687dcab62e027b80c68c24e8b8b507`).
`npm run test:fee-template` (needs the sandbox and 0066 applied locally).
