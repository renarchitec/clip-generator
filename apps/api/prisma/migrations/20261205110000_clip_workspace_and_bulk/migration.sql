BEGIN;

ALTER TABLE "clips" ADD COLUMN "workspaceId" TEXT;

UPDATE "clips" c
SET "workspaceId" = j."workspaceId"
FROM "jobs" j
WHERE c."jobId" = j."id" AND j."workspaceId" IS NOT NULL;

CREATE INDEX "clips_workspaceId_idx" ON "clips"("workspaceId");

ALTER TABLE "clips" ADD CONSTRAINT "clips_workspaceId_fkey"
  FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

COMMIT;
