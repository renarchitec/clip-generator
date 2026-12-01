import type { Prisma } from '@prisma/client';

/** Serializes demo render admission and clip persistence across API replicas. */
export async function lockDemoAccount(tx: Prisma.TransactionClient, userId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM "users" WHERE id = ${userId} FOR UPDATE`;
}

/** A non-null receipt consumes the lifetime slot independently of the job and clip rows. */
export async function demoClipReceipt(db: Prisma.TransactionClient, userId: string): Promise<string | null> {
  const user = await db.user.findUnique({ where: { id: userId }, select: { demoClipFilePath: true } });
  if (!user) return null;
  if (user.demoClipFilePath !== null) return user.demoClipFilePath;

  // Includes existing clips from accounts whose role changed to demo since the backfill.
  const existing = await db.clip.findFirst({
    where: { job: { userId } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { filePath: true },
  });
  return existing?.filePath ?? null;
}
