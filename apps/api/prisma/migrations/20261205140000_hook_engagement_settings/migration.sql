BEGIN;

ALTER TABLE "users"
ADD COLUMN "hookDisplayMode" TEXT,
ADD COLUMN "hookOverlayDuration" JSONB,
ADD COLUMN "microPrompt" JSONB,
ADD COLUMN "youtubeCategoryId" TEXT;

ALTER TABLE "workspaces"
ADD COLUMN "hookDisplayMode" TEXT,
ADD COLUMN "hookOverlayDuration" JSONB,
ADD COLUMN "microPrompt" JSONB,
ADD COLUMN "youtubeCategoryId" TEXT;

ALTER TABLE "jobs"
ADD COLUMN "hookDisplayMode" TEXT,
ADD COLUMN "hookOverlayDuration" JSONB,
ADD COLUMN "microPrompt" JSONB,
ADD COLUMN "clipGoal" TEXT,
ADD COLUMN "workspaceContext" JSONB,
ADD COLUMN "youtubeCategoryId" TEXT;

ALTER TABLE "clips" ADD COLUMN "engagement" JSONB;

COMMIT;
