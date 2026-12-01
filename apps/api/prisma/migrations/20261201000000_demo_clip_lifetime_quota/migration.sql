ALTER TABLE "users" ADD COLUMN "demoClipFilePath" TEXT;

-- Saved clips count even when their job failed or their clip was soft-deleted.
UPDATE "users" AS u
SET "demoClipFilePath" = (
  SELECT c."filePath"
  FROM "clips" AS c
  JOIN "jobs" AS j ON j."id" = c."jobId"
  WHERE j."userId" = u."id"
  ORDER BY c."createdAt", c."id"
  LIMIT 1
)
WHERE u."role" = 'demo';

-- Prior hard deletions are only recoverable when a completed job or download event remains.
UPDATE "users" AS u
SET "demoClipFilePath" = ''
WHERE u."role" = 'demo' AND u."demoClipFilePath" IS NULL
  AND (
    EXISTS (SELECT 1 FROM "jobs" AS j WHERE j."userId" = u."id" AND j."status" = 'done')
    OR EXISTS (SELECT 1 FROM "user_events" AS e WHERE e."userId" = u."id" AND e."event" = 'clip_downloaded')
  );
