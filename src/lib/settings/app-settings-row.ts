import { randomUUID } from "node:crypto";
import type { Prisma } from "@/generated/prisma/client";
import { logAuditChange } from "@/lib/audit/prisma-audit";
import { prisma } from "@/lib/db";

/**
 * Makes the user's settings row if it is missing, safe to run side by side.
 * Prisma runs an upsert whose `update` is empty as a read then a create, so two
 * at once both saw no row and the second create failed on the unique userId;
 * ON CONFLICT DO NOTHING lets the database settle it.
 */
export async function ensureAppSettingsRow(
  userId: string,
  db: Prisma.TransactionClient = prisma,
): Promise<void> {
  const id = randomUUID();
  const created = await db.$executeRaw`
    INSERT INTO "AppSettings" ("id", "userId", "updatedAt")
    VALUES (${id}, ${userId}, NOW())
    ON CONFLICT ("userId") DO NOTHING`;
  // Raw SQL, which the audit trail does not see.
  if (created > 0) await logAuditChange("AppSettings", `[${id}] created with the defaults`, { id, userId });
}
