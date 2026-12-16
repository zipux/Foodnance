-- ============================================================
-- Emails to the operator (us), one row per attempt
-- ============================================================
-- The first kind: 'invoices_waiting' — a customer has uploaded an invoice that
-- waits in Processing for us to check. One email when a business's queue goes
-- from nothing-we-were-told-about to something waiting; more uploads while
-- those are still waiting send nothing more (see noticeInvoicesWaiting()).
--
-- A row is written BEFORE the email goes out ('sending'), as the claim that
-- stops two uploads in the same moment from both emailing, then marked
-- 'sent' or 'failed'. Only 'sent' (or a 'sending' younger than 10 minutes)
-- counts as "already told", so a failed email is tried again on the next
-- upload instead of going quiet.
--
-- Tenant table (org_id on every row): purged with the account, never in
-- ALLOWED_TABLES, written only by the server.
CREATE TABLE IF NOT EXISTS operator_notices (
  id          TEXT PRIMARY KEY,
  org_id      TEXT NOT NULL,
  kind        TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'sending',   -- sending | sent | failed
  error       TEXT DEFAULT NULL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_operator_notices_org ON operator_notices(org_id, kind, created_at);
