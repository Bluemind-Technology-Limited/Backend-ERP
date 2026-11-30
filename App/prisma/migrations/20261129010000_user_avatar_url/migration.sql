-- User profile avatar (stored URL).
--
-- The Prisma `User` model already exposes `avatarUrl`; the live table predates
-- it, which made every `prisma.user.findUnique()` fail with P2022 once the
-- authenticated user was loaded.

ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "avatar_url" TEXT;
