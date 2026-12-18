-- Raw-material lab tests record the sampled batch lot.
ALTER TABLE "lab_tests" ADD COLUMN "batch_lot_id" TEXT;

CREATE INDEX "lab_tests_batch_lot_id_idx" ON "lab_tests"("batch_lot_id");

ALTER TABLE "lab_tests" ADD CONSTRAINT "lab_tests_batch_lot_id_fkey" FOREIGN KEY ("batch_lot_id") REFERENCES "batch_lots"("id") ON DELETE SET NULL ON UPDATE CASCADE;
