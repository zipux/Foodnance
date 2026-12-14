# Billing (Paddle)

> Moved word for word from `CLAUDE.md` on 2026-12-14, so "above" and "below" may point to another file in `docs/notes/`.

### Billing: the Paddle webhook (added 2026-10-20, migration `0064`)

Step 1 of the billing plan (one email → password → Paddle card → app). Paddle is the
Merchant of Record; we keep a **copy** of what it tells us on `organizations`
(`paddle_customer_id`, `paddle_subscription_id`, `billing_status` = Paddle's word:
trialing / active / past_due / paused / canceled, `billing_price_id`, `billing_next_at`,
`billing_change` + `billing_change_at` for a scheduled cancel/pause, `billing_event_at`)
and log every event once in `billing_events` (tenant table, purged with the account).
`POST /api/paddle/webhook` is in `PUBLIC_API` and writes **nothing** until the
`Paddle-Signature` HMAC checks out against `PADDLE_WEBHOOK_SECRET` (the secret of *this*
environment's notification destination: sandbox on staging, live on production; ±5 min).
No secret on a deployment = 500, so Paddle keeps retrying until one is set and redeployed.
Account = `custom_data.org_id` (we put it on the checkout; it must name a real account),
else the stored subscription id, else the customer id; no match = logged with `org_id`
NULL and answered 200. Every `subscription.*` event carries the whole subscription and is
copied as is, **only if it is not older** than `billing_event_at` (Paddle delivers out of
order); a `transaction.*` only fills a missing customer id. **Nothing reads these columns
yet** — access is unchanged until step 3. **Apply `0064` before deploying** (by file).
`npm run test:paddle-webhook` (needs the sandbox and `PADDLE_WEBHOOK_SECRET=<anything>` in
`.dev.vars`).

**Step 2, the card step (2026-10-20, no migration).** After the password, `accept-invite.html`
asks `GET /api/billing/status` and, when `card_needed`, sends the owner to
**`/start-trial.html`**: one button opens Paddle's overlay checkout (Paddle.js v2 from
cdn.paddle.com), then the page polls status until the webhook has written a card
(`BILLING_HAS_CARD` = trialing / active / past_due) and goes to `/home.html`.
`GET /api/billing/checkout` (owner only) hands out client token, price for the org's plan,
email and `custom_data { org_id, org_sig }`; the webhook believes `custom_data.org_id`
**only with that signature** (`paddleOrgSig`, HMAC on `SESSION_SECRET`), so nobody can pin
their subscription on another business. Switched on by `PADDLE_ENV` / `PADDLE_CLIENT_TOKEN`
/ `PADDLE_PRICE_ESSENTIAL` / `PADDLE_PRICE_PRO` — plain vars in `wrangler.jsonc`, set under
`env.preview` (sandbox) **only**; with them unset (production today) there is no card step.
**Steps 3 + 4, no card no app (2026-10-20, migration `0065`).** In the `/api/*` chokepoint,
after suspension and plan gating: `cardNeeded()` → **402 `{ card_required: true }`** for
everything but `CARD_EXEMPT` (logout, me, change-password, accept-terms, the two billing
routes). False when payments are off, for a super-admin (and so "viewing as"), and for
`organizations.billing_exempt = 1` — **"No payment needed"**, the admin screen's Payment
column (`POST /api/admin/organizations/:id/billing-exempt`); 0065 sets it on **every account
that existed when it ran**, so nobody already using the app is locked out. Fail-open on a
read error. `/api/auth/me` and the login reply carry `card_needed`; `utils.js` (every app
page) and `login.html` send that person to `/start-trial.html`. Teammates are shut out with
the owner (the page tells them to ask the owner). The admin Payment line reads
`billing_*` in words (trial, first charge … / paid, next … / card failed / cancelled /
signed up, no card yet). The admin list **selects** these columns: **apply 0064 and 0065
before deploying** (by file / `--command`, as always; applied to staging and production
2026-10-20 by `--command`, unrecorded; pre-change production bookmark
`000005f5-00000000-0000510a-68a3f99917223526ddef24022eac00f5`; production has no `PADDLE_*`
vars yet, so payments are off there). **The plan is chosen on "Add a restaurant"**
(`plan` on `POST /api/admin/organizations`, Essential/Pro; a commissary is always `pro`),
because the card step charges for the plan the account is on when the owner gets there. The
admin list's `billing_plan` (`paddlePlanOf`) is the plan Paddle is charging for; the Payment
cell flags an account on one plan and paying for the other. Changing the plan never changes the
Paddle subscription (fixed in Paddle's dashboard for now). Locally, `dev:sandbox` keeps payments
off so other integration tests can make accounts; `dev:sandbox:billing` turns them on for
`test:card-step`. Known gaps: Paddle `paused` (end of dunning) or a cancelled owner gets a
new checkout rather than an "update your card" screen; no customer-facing billing page yet.
Sandbox setup it relies on: `staging.webapp-g5y.pages.dev` approved under Website approval,
default payment link = its `/start-trial.html`, prices limited to quantity 1 (else the
checkout shows a quantity picker). **Live will need the same three.** Verified end to end on
staging with the test card (BC: CA$0 today, CA$88.48 from day 15). `npm run test:card-step`
(needs the sandbox and the four vars in `.dev.vars`).

**Sign-up email to the operator (2026-10-21, no migration).** The first delivery of a
`subscription.created` webhook for a known account (the `billing_events` insert changed a row,
so a retry sends nothing) emails `SIGNUP_NOTICE_TO` = billing@foodnance.com: business, plan,
first charge, owner. Sign-ups only, by decision. Sent via `waitUntil`, never throws, `[STAGING]`
in the subject on staging. Checked on staging with a Paddle sandbox simulation (arrived).
**Live checkout needs a default payment link** in Paddle (Checkout settings); the first live
attempt failed with `transaction_default_checkout_url_not_set` because it hadn't saved before
the domain was approved.

### Settings → Billing: card and receipts (added 2026-10-21, no migration)

Owner only (`billingOwnerOrg()`, 403 for anyone else, so the box stays hidden for them).
`GET /api/billing/summary` = plan, status words, next payment, scheduled cancel/pause, and the
card on file. The card comes from the subscription's **latest transaction with a captured or
authorized payment** (`billingCard()`), because Paddle's saved-payment-methods list comes back
empty for a card given at checkout (checked on the sandbox). `POST /api/billing/update-card`
asks Paddle for `/subscriptions/:id/update-payment-method-transaction` (CA$0 while trialing or
paid; the failed charge itself while past due) and Paddle.js opens it by `transactionId`.
`POST /api/billing/portal` makes a customer-portal session (receipts, invoices, cancelling),
opened in a tab that is created inside the click so it isn't blocked as a pop-up. These are
the only routes calling Paddle's API (`paddleApi()`, base URL by `PADDLE_ENV`), with secret
**`PADDLE_API_KEY`** per environment (4 read / 2 write; the **live key expires 19 Jan 2027**).
A Paddle failure is 503 with plain words, never 502. The subscription is still only written by
the webhook. An account marked "No payment needed" with no subscription gets one plain line.
Tested end to end locally against the sandbox (trial with 4242, update to 5555…4444, portal
opened) and by `test:roles` (who may reach it).
