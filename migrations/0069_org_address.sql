-- Migration 0069: the business's address, typed by the owner at sign-up (2026-12-12).
--
-- The operator often doesn't know where a new customer is, and the province
-- decides the tax names on their screens (0068). The owner now gives the full
-- address on the sign-up page, next to choosing a password; the province goes
-- into the existing organizations.province.
--
-- NULL on every account from before this, and on one nobody has signed up to yet.
-- Apply BEFORE deploying: accepting an owner's invite writes these columns.
ALTER TABLE organizations ADD COLUMN street_address TEXT;
ALTER TABLE organizations ADD COLUMN city TEXT;
ALTER TABLE organizations ADD COLUMN postal_code TEXT;
