-- Machine performance targets (dated) and the stage-record → machine link.
--
-- Targets are kept in their own table so editing a machine's target never
-- rewrites historical performance (an incentive run can use the target that was
-- effective on the production date). `production_stage_records.machine_id`
-- already existed as a scalar; this adds the matching foreign key.

CREATE TABLE "machine_targets" (
  "id" TEXT NOT NULL,
  "machine_id" TEXT NOT NULL,
  "output_target" DECIMAL(15,4) NOT NULL,
  "unit" TEXT NOT NULL,
  "waste_cap_pct" DECIMAL(6,2) NOT NULL DEFAULT 0,
  "accuracy_target_pct" DECIMAL(6,2) NOT NULL DEFAULT 0,
  "effective_from" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "note" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "machine_targets_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "machine_targets_machine_id_fkey" FOREIGN KEY ("machine_id") REFERENCES "machines"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "machine_targets_machine_id_effective_from_idx" ON "machine_targets"("machine_id", "effective_from");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'production_stage_records_machine_id_fkey'
  ) THEN
    ALTER TABLE "production_stage_records"
      ADD CONSTRAINT "production_stage_records_machine_id_fkey"
      FOREIGN KEY ("machine_id") REFERENCES "machines"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;
