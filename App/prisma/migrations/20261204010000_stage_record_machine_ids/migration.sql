-- A grinding record can now span several machines. The first machine stays in
-- `machine_id` (primary, so existing machine reports keep working) and every
-- machine is stored in `machine_ids`.

ALTER TABLE "production_stage_records"
  ADD COLUMN IF NOT EXISTS "machine_ids" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

-- Backfill from the single machine already recorded on each row.
UPDATE "production_stage_records"
SET "machine_ids" = ARRAY["machine_id"]::TEXT[]
WHERE "machine_id" IS NOT NULL
  AND cardinality("machine_ids") = 0;
