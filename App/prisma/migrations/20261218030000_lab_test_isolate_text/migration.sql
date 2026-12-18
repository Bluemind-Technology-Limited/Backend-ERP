-- Isolate counts are typed freely by QA (e.g. "100", "<10", "TNTC").
ALTER TABLE "lab_tests"
  ALTER COLUMN "bacteria_cfu" TYPE TEXT USING "bacteria_cfu"::text,
  ALTER COLUMN "fungal_cfu" TYPE TEXT USING "fungal_cfu"::text;
