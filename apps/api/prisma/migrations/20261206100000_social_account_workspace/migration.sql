ALTER TABLE "social_accounts" ADD COLUMN "workspaceId" TEXT;

CREATE INDEX "social_accounts_userId_workspaceId_idx" ON "social_accounts"("userId", "workspaceId");

ALTER TABLE "social_accounts" ADD CONSTRAINT "social_accounts_workspaceId_fkey"
  FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE SET NULL ON UPDATE CASCADE;
