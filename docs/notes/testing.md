# Integration tests and the account purge

> Moved word for word from `CLAUDE.md` on 2026-12-14, so "above" and "below" may point to another file in `docs/notes/`.

### Test commands

```bash
npm test               # unit — auto-discovers every tests/*.test.mjs
npm run test:pos       # POS sales import  — needs `npm run dev:sandbox` running
npm run test:isolation # tenant isolation  — needs the sandbox; the pre-launch gate
npm run test:lifecycle # account lifecycle — needs the sandbox
npm run test:merge     # product merge/group — needs the sandbox
npm run test:reset     # forgotten-password flow — needs the sandbox
npm run test:invite-email # emailed invite caps — needs the sandbox (and `db:migrate:local` for 0052)
npm run test:purge     # account purge: leaves nothing behind, touches no other customer — needs the sandbox
npm run test:start-date # account start date / invoice date line — needs the sandbox (TEST_AI=1 for the refusal)
npm run test:invoice-status # server-owned invoice status — needs the sandbox
npm run test:processing     # operator check / Processing / release / 48h — needs the sandbox
npm run test:duplicate      # duplicate-invoice block (number + supplier) — needs the sandbox
npm run test:terms          # Terms acceptance record — needs the sandbox (0061 applied locally)
npm run test:sub-unit-stock # case/can/weight stock: stock-take value + sales import — needs the sandbox
npm run test:count-date     # stock count's local day + drinks sales split — needs the sandbox (0062 applied locally)
npm run test:history        # past stock counts: list, sheet, note, isolation — needs the sandbox
npm run test:waste          # Record waste + Recount, recount kept out of the P&L — needs the sandbox (0063 applied locally)
npm run test:exact-dates    # P&L for exact dates / between counts — needs the sandbox
npm run test:estimate       # count carried to the month end (estimate), before-opening rule — needs the sandbox
npm run test:taxes          # P&L taxes: PST line, expense bills without GST — needs the sandbox
npm run test:stock-log      # stock movement log: server filters, Stock after, links, history kept — needs the sandbox
npm run test:same-as        # "Same as…?" asked once: remembered wordings, per supplier — needs the sandbox
npm run test:paddle-webhook # Paddle webhook: signature, out-of-order events, account matching — needs the sandbox (0064 applied locally)
npm run test:card-step      # card step + no-card lock + "No payment needed" — needs `npm run dev:sandbox:billing` (0064/0065 applied locally)
npm run test:fee-template   # fee templates per business, supplier rename — needs the sandbox (0066 applied locally)
npm run test:roles          # team roles: switches, refusals, who changes what — needs the sandbox (0067 applied locally)
npm run test:province       # province + tax names: create, change, /me, view-as — needs the sandbox (0068 applied locally)
npm run test:signup-address # owner's address at sign-up — needs the sandbox (0069 applied locally)
node tests/integration/export-data.test.mjs # Settings → Your data: invoice-file list, roles, own files only, view-as — needs the sandbox
```

### The account purge

**The account purge** (`DELETE /api/admin/organizations/:id`, admin-screen button) is
the only path that hard-deletes customer data, and the Privacy Policy draft's
"permanently deleted" rests on it. `PURGE_TABLES` must hold every tenant table and
list **children before parents** wherever a foreign key doesn't cascade — an
alphabetical list 500'd half-way through (`certification_types` before the
`staff_certifications` pointing at it) and the `ai_*` log tables were missing, which
blocked the final org delete. `tests/purge-coverage.test.mjs` enforces both from the
migrations; the row deletes run in one `DB.batch()` so a failure rolls back
instead of leaving an account half-erased. Nothing triggers it automatically —
it is a manual operator action.
