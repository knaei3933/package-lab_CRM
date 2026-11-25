-- P7 (2026-11-25, representative's instruction): a customer account keeps its postal code, address and
-- telephone. Additive and rerunnable: three nullable columns on accounts and three shape checks.
-- Existing rows get NULL (nothing is invented). No data is read or rewritten.
--
-- Rollback (only while no value has been entered; otherwise the values are lost):
--   ALTER TABLE "accounts" DROP CONSTRAINT IF EXISTS "accounts_postal_code_shape", DROP CONSTRAINT IF EXISTS "accounts_address_length",
--     DROP CONSTRAINT IF EXISTS "accounts_phone_length", DROP COLUMN IF EXISTS "postal_code", DROP COLUMN IF EXISTS "address", DROP COLUMN IF EXISTS "phone";
--   and delete the 0034 row of drizzle.__drizzle_migrations.
ALTER TABLE "accounts" ADD COLUMN IF NOT EXISTS "postal_code" text;--> statement-breakpoint
ALTER TABLE "accounts" ADD COLUMN IF NOT EXISTS "address" text;--> statement-breakpoint
ALTER TABLE "accounts" ADD COLUMN IF NOT EXISTS "phone" text;--> statement-breakpoint
ALTER TABLE "accounts" DROP CONSTRAINT IF EXISTS "accounts_postal_code_shape";--> statement-breakpoint
ALTER TABLE "accounts" ADD CONSTRAINT "accounts_postal_code_shape" CHECK ("accounts"."postal_code" is null or "accounts"."postal_code" ~ '^[0-9]{3}-[0-9]{4}$');--> statement-breakpoint
ALTER TABLE "accounts" DROP CONSTRAINT IF EXISTS "accounts_address_length";--> statement-breakpoint
ALTER TABLE "accounts" ADD CONSTRAINT "accounts_address_length" CHECK ("accounts"."address" is null or char_length("accounts"."address") between 1 and 300);--> statement-breakpoint
ALTER TABLE "accounts" DROP CONSTRAINT IF EXISTS "accounts_phone_length";--> statement-breakpoint
ALTER TABLE "accounts" ADD CONSTRAINT "accounts_phone_length" CHECK ("accounts"."phone" is null or char_length("accounts"."phone") between 6 and 20);
