-- Appraisal (PAMS) port: staff profile fields on users + appraisal tables.

-- 1. Appraisal profile fields on users
ALTER TABLE "users"
  ADD COLUMN IF NOT EXISTS "job_title" TEXT,
  ADD COLUMN IF NOT EXISTS "department" TEXT,
  ADD COLUMN IF NOT EXISTS "manager_id" TEXT,
  ADD COLUMN IF NOT EXISTS "monthly_salary" DECIMAL(15,2),
  ADD COLUMN IF NOT EXISTS "grade" TEXT;

CREATE INDEX IF NOT EXISTS "users_manager_id_idx" ON "users"("manager_id");

ALTER TABLE "users" ADD CONSTRAINT "users_manager_id_fkey"
  FOREIGN KEY ("manager_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- 2. Appraisal cycles
CREATE TABLE "appraisal_cycles" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "period_start" TIMESTAMP(3) NOT NULL,
    "period_end" TIMESTAMP(3) NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT false,
    "closed_at" TIMESTAMP(3),
    "closed_by_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "appraisal_cycles_pkey" PRIMARY KEY ("id")
);

-- 3. Appraisals
CREATE TABLE "appraisals" (
    "id" TEXT NOT NULL,
    "cycle_id" TEXT NOT NULL,
    "employee_id" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'draft',
    "self_overall_comment" TEXT,
    "self_submitted_at" TIMESTAMP(3),
    "manager_overall_rating" INTEGER,
    "manager_overall_comment" TEXT,
    "manager_recommendation" TEXT,
    "manager_recommendation_note" TEXT,
    "weighted_score" DECIMAL(8,2),
    "rating_tier" TEXT,
    "bonus_pct" DECIMAL(8,2),
    "manager_reviewer_id" TEXT,
    "manager_reviewed_at" TIMESTAMP(3),
    "hr_review_note" TEXT,
    "hr_reviewed_at" TIMESTAMP(3),
    "hr_review_by_id" TEXT,
    "coo_action_status" TEXT,
    "coo_final_action" TEXT,
    "coo_action_rationale" TEXT,
    "coo_action_by_id" TEXT,
    "coo_action_at" TIMESTAMP(3),
    "meeting_held_at" TIMESTAMP(3),
    "meeting_notes" TEXT,
    "meeting_manager_id" TEXT,
    "staff_acknowledged_at" TIMESTAMP(3),
    "staff_acknowledgement" TEXT,
    "md_decision" TEXT,
    "md_decision_note" TEXT,
    "md_approver_id" TEXT,
    "md_approved_at" TIMESTAMP(3),
    "locked_at" TIMESTAMP(3),
    "locked_by_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "appraisals_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "appraisals_cycle_id_employee_id_key" ON "appraisals"("cycle_id", "employee_id");
CREATE INDEX "appraisals_employee_id_idx" ON "appraisals"("employee_id");
CREATE INDEX "appraisals_status_idx" ON "appraisals"("status");

ALTER TABLE "appraisals" ADD CONSTRAINT "appraisals_cycle_id_fkey"
  FOREIGN KEY ("cycle_id") REFERENCES "appraisal_cycles"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "appraisals" ADD CONSTRAINT "appraisals_employee_id_fkey"
  FOREIGN KEY ("employee_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "appraisals" ADD CONSTRAINT "appraisals_manager_reviewer_id_fkey"
  FOREIGN KEY ("manager_reviewer_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "appraisals" ADD CONSTRAINT "appraisals_hr_review_by_id_fkey"
  FOREIGN KEY ("hr_review_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "appraisals" ADD CONSTRAINT "appraisals_coo_action_by_id_fkey"
  FOREIGN KEY ("coo_action_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "appraisals" ADD CONSTRAINT "appraisals_meeting_manager_id_fkey"
  FOREIGN KEY ("meeting_manager_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "appraisals" ADD CONSTRAINT "appraisals_md_approver_id_fkey"
  FOREIGN KEY ("md_approver_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- 4. KPI definitions
CREATE TABLE "kpi_definitions" (
    "id" TEXT NOT NULL,
    "job_title" TEXT NOT NULL,
    "kpi_name" TEXT NOT NULL,
    "target" TEXT NOT NULL,
    "frequency" TEXT NOT NULL,
    "rationale" TEXT NOT NULL,
    "weight" DECIMAL(8,2) NOT NULL DEFAULT 0,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "kpi_definitions_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "kpi_definitions_job_title_idx" ON "kpi_definitions"("job_title");

-- 5. Appraisal ratings (snapshot of KPI + scores)
CREATE TABLE "appraisal_ratings" (
    "id" TEXT NOT NULL,
    "appraisal_id" TEXT NOT NULL,
    "kpi_definition_id" TEXT,
    "kpi_name" TEXT NOT NULL,
    "kpi_target" TEXT NOT NULL,
    "kpi_frequency" TEXT NOT NULL,
    "weight" DECIMAL(8,2) NOT NULL DEFAULT 0,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "self_rating" INTEGER,
    "self_comment" TEXT,
    "manager_rating" INTEGER,
    "manager_comment" TEXT,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "appraisal_ratings_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "appraisal_ratings_appraisal_id_idx" ON "appraisal_ratings"("appraisal_id");

ALTER TABLE "appraisal_ratings" ADD CONSTRAINT "appraisal_ratings_appraisal_id_fkey"
  FOREIGN KEY ("appraisal_id") REFERENCES "appraisals"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "appraisal_ratings" ADD CONSTRAINT "appraisal_ratings_kpi_definition_id_fkey"
  FOREIGN KEY ("kpi_definition_id") REFERENCES "kpi_definitions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- 6. Events timeline
CREATE TABLE "appraisal_events" (
    "id" TEXT NOT NULL,
    "appraisal_id" TEXT NOT NULL,
    "actor_id" TEXT,
    "actor_name" TEXT,
    "action" TEXT NOT NULL,
    "from_status" TEXT,
    "to_status" TEXT,
    "note" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "appraisal_events_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "appraisal_events_appraisal_id_idx" ON "appraisal_events"("appraisal_id");

ALTER TABLE "appraisal_events" ADD CONSTRAINT "appraisal_events_appraisal_id_fkey"
  FOREIGN KEY ("appraisal_id") REFERENCES "appraisals"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- 7. Rating tiers
CREATE TABLE "rating_tiers" (
    "id" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "descriptor" TEXT NOT NULL DEFAULT '',
    "min_score" DECIMAL(6,2) NOT NULL,
    "max_score" DECIMAL(6,2) NOT NULL,
    "bonus_pct" DECIMAL(6,2) NOT NULL DEFAULT 0,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "rating_tiers_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "rating_tiers_label_key" ON "rating_tiers"("label");

-- 8. Recommendation options
CREATE TABLE "recommendation_options" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "requires_note" BOOLEAN NOT NULL DEFAULT false,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "recommendation_options_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "recommendation_options_code_key" ON "recommendation_options"("code");

-- 9. Settings
CREATE TABLE "appraisal_settings" (
    "key" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "description" TEXT,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "appraisal_settings_pkey" PRIMARY KEY ("key")
);

-- 10. Seed defaults (rating tiers, recommendation options, settings)
INSERT INTO "rating_tiers" ("id","label","descriptor","min_score","max_score","bonus_pct","sort_order","updated_at") VALUES
  (gen_random_uuid()::text,'Exceeds Expectations','Consistently delivers above target and role scope.',85,100,20,1,CURRENT_TIMESTAMP),
  (gen_random_uuid()::text,'Meets Expectations','Delivers all core targets reliably.',70,84.99,10,2,CURRENT_TIMESTAMP),
  (gen_random_uuid()::text,'Partially Meets Expectations','Delivers most targets; specific gaps require support.',55,69.99,5,3,CURRENT_TIMESTAMP),
  (gen_random_uuid()::text,'Needs Improvement','Below required standard; formal improvement plan required.',0,54.99,0,4,CURRENT_TIMESTAMP)
ON CONFLICT ("label") DO NOTHING;

INSERT INTO "recommendation_options" ("id","code","label","requires_note","sort_order","updated_at") VALUES
  (gen_random_uuid()::text,'promotion','Promotion',true,1,CURRENT_TIMESTAMP),
  (gen_random_uuid()::text,'merit_increase','Salary Adjustment (Merit Increase)',true,2,CURRENT_TIMESTAMP),
  (gen_random_uuid()::text,'retention','Retention / No Change',false,3,CURRENT_TIMESTAMP),
  (gen_random_uuid()::text,'training','Training & Development',false,4,CURRENT_TIMESTAMP),
  (gen_random_uuid()::text,'transfer','Transfer / Redeployment',true,5,CURRENT_TIMESTAMP),
  (gen_random_uuid()::text,'confirmation','Confirmation of Appointment',false,6,CURRENT_TIMESTAMP),
  (gen_random_uuid()::text,'contract_renewal','Contract Renewal',false,7,CURRENT_TIMESTAMP),
  (gen_random_uuid()::text,'pip','Performance Improvement Plan (PIP)',true,8,CURRENT_TIMESTAMP),
  (gen_random_uuid()::text,'salary_freeze','Salary Freeze',true,9,CURRENT_TIMESTAMP),
  (gen_random_uuid()::text,'termination','Termination',true,10,CURRENT_TIMESTAMP)
ON CONFLICT ("code") DO NOTHING;

INSERT INTO "appraisal_settings" ("key","value","description","updated_at") VALUES
  ('scale_max','10','Highest score on the KPI rating scale',CURRENT_TIMESTAMP),
  ('scale_min','1','Lowest score on the KPI rating scale',CURRENT_TIMESTAMP),
  ('weight_total','100','Required total of all KPI weights for a role (%)',CURRENT_TIMESTAMP),
  ('self_eval_enabled','true','Allow employees to submit self-evaluation scores and comments',CURRENT_TIMESTAMP),
  ('cycle_frequency','semi_annual','Appraisal cycle cadence',CURRENT_TIMESTAMP),
  ('bonus_months','12','Salary-base months used when estimating bonus payout',CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;
