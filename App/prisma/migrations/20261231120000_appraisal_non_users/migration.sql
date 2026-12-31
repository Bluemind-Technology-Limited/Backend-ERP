-- CreateTable
CREATE TABLE "appraisal_non_users" (
    "id" TEXT NOT NULL,
    "full_name" TEXT NOT NULL,
    "department" TEXT,
    "job_title" TEXT,
    "grade" TEXT,
    "monthly_salary" DECIMAL(15,2),
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "appraisal_non_users_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "appraisal_non_users_department_idx" ON "appraisal_non_users"("department");
