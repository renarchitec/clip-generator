ALTER TABLE "jobs"
  ADD COLUMN "hookMotionEntrance" TEXT NOT NULL DEFAULT 'none',
  ADD COLUMN "hookMotionExit" TEXT NOT NULL DEFAULT 'none';
