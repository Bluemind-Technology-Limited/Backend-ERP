-- Roles become dynamic data instead of a Postgres enum.

-- CreateTable
CREATE TABLE "roles" (
    "id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "is_system" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "roles_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "roles_key_key" ON "roles"("key");

-- CreateTable
CREATE TABLE "role_views" (
    "id" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "view_id" TEXT NOT NULL,

    CONSTRAINT "role_views_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "role_views_role_view_id_key" ON "role_views"("role", "view_id");

-- CreateIndex
CREATE INDEX "role_views_role_idx" ON "role_views"("role");

-- Convert enum columns to plain text (role keys).
ALTER TABLE "users" ALTER COLUMN "role" TYPE TEXT USING "role"::text;
ALTER TABLE "role_permissions" ALTER COLUMN "role" TYPE TEXT USING "role"::text;

-- DropEnum
DROP TYPE "UserRole";
