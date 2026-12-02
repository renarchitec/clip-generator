-- CreateTable
CREATE TABLE "social_app_credentials" (
    "userId" TEXT NOT NULL,
    "youtubeClientId" TEXT NOT NULL DEFAULT '',
    "youtubeClientSecretEnc" TEXT NOT NULL DEFAULT '',
    "instagramClientId" TEXT NOT NULL DEFAULT '',
    "instagramClientSecretEnc" TEXT NOT NULL DEFAULT '',
    "instagramConfigId" TEXT NOT NULL DEFAULT '',
    "tiktokClientKey" TEXT NOT NULL DEFAULT '',
    "tiktokClientSecretEnc" TEXT NOT NULL DEFAULT '',
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "social_app_credentials_pkey" PRIMARY KEY ("userId")
);

-- AddForeignKey
ALTER TABLE "social_app_credentials" ADD CONSTRAINT "social_app_credentials_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
