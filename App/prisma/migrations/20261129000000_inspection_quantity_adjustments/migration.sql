-- Quantity corrections raised from a QA inspection.
--
-- A correction can now come from either the manual consignment proposal or a QA
-- received-quantity edit during an inspection. Inspection-sourced rows carry the
-- inspection + GRN line, and may not have a consignment (direct receipts), so the
-- consignment columns become nullable.
--
-- Written idempotently because some environments already carry a partial
-- `inspection_id` column from earlier experiments.

ALTER TABLE "quantity_adjustments"
  ALTER COLUMN "consignment_id" DROP NOT NULL,
  ALTER COLUMN "consignment_item_id" DROP NOT NULL;

ALTER TABLE "quantity_adjustments" ADD COLUMN IF NOT EXISTS "source" TEXT NOT NULL DEFAULT 'MANUAL';
ALTER TABLE "quantity_adjustments" ADD COLUMN IF NOT EXISTS "inspection_id" TEXT;
ALTER TABLE "quantity_adjustments" ADD COLUMN IF NOT EXISTS "grn_item_id" TEXT;

CREATE INDEX IF NOT EXISTS "quantity_adjustments_inspection_id_idx" ON "quantity_adjustments"("inspection_id");
CREATE INDEX IF NOT EXISTS "quantity_adjustments_grn_item_id_idx" ON "quantity_adjustments"("grn_item_id");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'quantity_adjustments_inspection_id_fkey'
  ) THEN
    ALTER TABLE "quantity_adjustments"
      ADD CONSTRAINT "quantity_adjustments_inspection_id_fkey"
      FOREIGN KEY ("inspection_id") REFERENCES "inspection_records"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'quantity_adjustments_grn_item_id_fkey'
  ) THEN
    ALTER TABLE "quantity_adjustments"
      ADD CONSTRAINT "quantity_adjustments_grn_item_id_fkey"
      FOREIGN KEY ("grn_item_id") REFERENCES "goods_receipt_items"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;
