-- Warehouses now declare what they hold so station screens can filter:
--   MATERIAL  raw / packaging stock (GRN receipt, ingredient release)
--   FINISHED  finished goods (production station output)

ALTER TABLE "warehouses"
  ADD COLUMN IF NOT EXISTS "identifier" TEXT NOT NULL DEFAULT 'MATERIAL';

CREATE INDEX IF NOT EXISTS "warehouses_identifier_idx" ON "warehouses" ("identifier");
