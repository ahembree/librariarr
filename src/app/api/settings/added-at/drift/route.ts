import { NextRequest, NextResponse } from "next/server";
import { withSession } from "@/lib/auth/with-session";
import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { validateRequest, addedAtDriftSchema } from "@/lib/validation";
import { progressStreamResponse } from "@/lib/progress/stream";
import {
  applyAddedAtDrift,
  driftPhases,
  loadDriftServers,
  previewAddedAtDrift,
} from "@/lib/sync/added-at-drift";

export const dynamic = "force-dynamic";
export const maxDuration = 1800;

// Reading every Plex library and, when applying, one write per item: a large
// music library takes a while.
const MAX_LIFETIME_MS = 30 * 60 * 1000;

/**
 * Plex items whose date added is later than the preserved original date
 * (`src/lib/sync/added-at-drift.ts`). `mode: "preview"` lists them;
 * `mode: "apply"` re-reads the libraries and sets each one back in Plex.
 * Streams NDJSON progress, one phase per library.
 */
export const POST = withSession(async (session, request: NextRequest) => {
  const { data, error } = await validateRequest(request, addedAtDriftSchema);
  if (error) return error;

  const settings = await prisma.appSettings.findUnique({
    where: { userId: session.userId },
    select: { preserveOriginalAddedAt: true },
  });
  if (!settings?.preserveOriginalAddedAt) {
    return NextResponse.json(
      { error: "Turn on Preserve original date added first: there is no original date to compare with" },
      { status: 409 },
    );
  }

  const servers = await loadDriftServers(session.userId);
  if (!servers.some((s) => s.libraries.length > 0)) {
    return NextResponse.json({ error: "No enabled Plex library to compare" }, { status: 400 });
  }
  const phases = driftPhases(servers);

  return progressStreamResponse(
    async (emit, signal) => {
      emit({ type: "plan", phases });
      if (data.mode === "preview") return previewAddedAtDrift(servers, emit, signal);

      const result = await applyAddedAtDrift(servers, emit, signal);
      logger.info(
        "Settings",
        `Forced the original date added in Plex: ${result.restored} item(s) updated, ${result.failed} failed, ${result.skipped} not attempted${result.cancelled ? " (stopped early)" : ""}`,
      );
      return result;
    },
    { request, maxLifetimeMs: MAX_LIFETIME_MS },
  );
});
