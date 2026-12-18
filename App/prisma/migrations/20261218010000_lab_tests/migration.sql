-- CreateTable
CREATE TABLE "lab_tests" (
    "id" TEXT NOT NULL,
    "product_id" TEXT NOT NULL,
    "recorded_by_id" TEXT NOT NULL,
    "moisture" DECIMAL(8,3) NOT NULL,
    "bacteria_cfu" INTEGER NOT NULL,
    "fungal_cfu" INTEGER NOT NULL,
    "verdict" TEXT NOT NULL,
    "notes" TEXT,
    "recorded_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "lab_tests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "lab_tests_recorded_at_idx" ON "lab_tests"("recorded_at");

-- CreateIndex
CREATE INDEX "lab_tests_product_id_recorded_at_idx" ON "lab_tests"("product_id", "recorded_at");

-- AddForeignKey
ALTER TABLE "lab_tests" ADD CONSTRAINT "lab_tests_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "materials"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lab_tests" ADD CONSTRAINT "lab_tests_recorded_by_id_fkey" FOREIGN KEY ("recorded_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
