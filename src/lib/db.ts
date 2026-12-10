import { PrismaClient } from "@/generated/prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { withAuditTrail } from "@/lib/audit/prisma-audit";
import { withStoredSecrets } from "@/lib/secrets/prisma-secrets";

const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined;
};

function createPrismaClient() {
  const adapter = new PrismaPg({
    connectionString: process.env.DATABASE_URL!,
  });
  // Every write to a configuration model is logged with its previous values
  // and who made it (`src/lib/audit/prisma-audit.ts`), and stored credentials
  // are encrypted on their way to the database and decrypted on their way
  // back (`src/lib/secrets/prisma-secrets.ts`) — inside the trail, which
  // therefore compares what the caller wrote, not two ciphertexts.
  return withAuditTrail(new PrismaClient({ adapter }), undefined, withStoredSecrets);
}

export const prisma = globalForPrisma.prisma ?? createPrismaClient();

if (process.env.NODE_ENV !== "production") globalForPrisma.prisma = prisma;
