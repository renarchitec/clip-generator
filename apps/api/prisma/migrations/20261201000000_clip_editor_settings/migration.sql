ALTER TABLE "clips" ADD COLUMN "editorSettings" JSONB,
                    ADD COLUMN "editorRevision" INTEGER NOT NULL DEFAULT 0;
