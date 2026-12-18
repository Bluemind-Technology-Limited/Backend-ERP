-- CreateTable
CREATE TABLE "weight_checks" (
    "id" TEXT NOT NULL,
    "product_id" TEXT NOT NULL,
    "machine_id" TEXT NOT NULL,
    "recorded_by_id" TEXT NOT NULL,
    "sample_type" TEXT NOT NULL,
    "weight" DECIMAL(15,4) NOT NULL,
    "weight_unit" TEXT NOT NULL,
    "half" TEXT NOT NULL,
    "check_number" INTEGER NOT NULL,
    "notes" TEXT,
    "recorded_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "weight_checks_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "weight_checks_recorded_at_idx" ON "weight_checks"("recorded_at");

-- CreateIndex
CREATE INDEX "weight_checks_product_id_recorded_at_idx" ON "weight_checks"("product_id", "recorded_at");

-- CreateIndex
CREATE INDEX "weight_checks_machine_id_recorded_at_idx" ON "weight_checks"("machine_id", "recorded_at");

-- AddForeignKey
ALTER TABLE "weight_checks" ADD CONSTRAINT "weight_checks_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "materials"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "weight_checks" ADD CONSTRAINT "weight_checks_machine_id_fkey" FOREIGN KEY ("machine_id") REFERENCES "machines"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "weight_checks" ADD CONSTRAINT "weight_checks_recorded_by_id_fkey" FOREIGN KEY ("recorded_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
