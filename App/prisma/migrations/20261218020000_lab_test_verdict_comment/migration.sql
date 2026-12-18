-- Verdict is now a free-text lab comment; notes is folded into it.
ALTER TABLE "lab_tests" DROP COLUMN IF EXISTS "notes";
