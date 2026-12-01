-- Carry the receiving warehouse from the GRN line through to QA inspection.
ALTER TABLE "goods_receipt_items" ADD COLUMN IF NOT EXISTS "warehouse_id" TEXT;
ALTER TABLE "inspection_records" ADD COLUMN IF NOT EXISTS "warehouse_id" TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'goods_receipt_items_warehouse_id_fkey'
  ) THEN
    ALTER TABLE "goods_receipt_items"
      ADD CONSTRAINT "goods_receipt_items_warehouse_id_fkey"
      FOREIGN KEY ("warehouse_id") REFERENCES "warehouses"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'inspection_records_warehouse_id_fkey'
  ) THEN
    ALTER TABLE "inspection_records"
      ADD CONSTRAINT "inspection_records_warehouse_id_fkey"
      FOREIGN KEY ("warehouse_id") REFERENCES "warehouses"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "goods_receipt_items_warehouse_id_idx"
  ON "goods_receipt_items"("warehouse_id");
CREATE INDEX IF NOT EXISTS "inspection_records_warehouse_id_idx"
  ON "inspection_records"("warehouse_id");

-- Backfill existing receipts from the ledger entry that posted the stock.
UPDATE "goods_receipt_items" gri
SET "warehouse_id" = it."warehouse_id"
FROM "inventory_transactions" it
WHERE gri."warehouse_id" IS NULL
  AND it."reference_type" = 'GRN'
  AND it."reference_id" = gri."grn_id"
  AND it."batch_lot_id" = gri."batch_lot_id";

-- Backfill existing inspections from their GRN line.
UPDATE "inspection_records" ir
SET "warehouse_id" = gri."warehouse_id"
FROM "goods_receipt_items" gri
WHERE ir."warehouse_id" IS NULL
  AND ir."inspection_type" = 'GRN'
  AND gri."grn_id" = ir."reference_id"
  AND gri."batch_lot_id" = ir."batch_lot_id";
