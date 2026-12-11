import { NextRequest, NextResponse } from "next/server";
import { withSession } from "@/lib/auth/with-session";
import { prisma } from "@/lib/db";
import { enqueueJob } from "@/lib/jobs/client";
import { eventBus } from "@/lib/events/event-bus";
import { MAIN_QUEUE, REQUESTED_SYNC_PRIORITY, TASK_SYNC_SERVER } from "@/lib/jobs/constants";
import { serverSyncSchema, validateOptionalRequest } from "@/lib/validation";
import { closeDeadSyncJobs } from "@/lib/sync/cleanup-orphaned-syncs";

export const POST = withSession(async (
  session,
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) => {
  const { id } = await params;

  const server = await prisma.mediaServer.findFirst({
    where: { id, userId: session.userId },
  });

  if (!server) {
    return NextResponse.json({ error: "Server not found" }, { status: 404 });
  }

  if (!server.enabled) {
    return NextResponse.json(
      { error: "Cannot sync a disabled server" },
      { status: 400 },
    );
  }

  // Optional: scope sync to a specific library. No body syncs every enabled
  // library; a body that is not valid JSON or names no valid library key is
  // refused: ignored, a client's malformed request to sync ONE library would
  // sync all of them.
  const { data: body, error } = await validateOptionalRequest(request, serverSyncSchema);
  if (error) return error;
  const libraryKey = body.libraryKey;

  if (libraryKey) {
    const library = await prisma.library.findFirst({
      where: { key: libraryKey, mediaServerId: server.id },
      select: { id: true },
    });
    if (!library) {
      return NextResponse.json(
        { error: "Library not found on this server" },
        { status: 400 },
      );
    }
  }

  // Returned so the caller can tell the run this request starts from the
  // previous one: the row below and anything the worker stamps later carry a
  // `startedAt` at or after it, on this same process clock. Comparing job ids
  // against the caller's last-seen list cannot do that — a list that missed
  // an event names an older job, and the newer finished one then reads as this
  // request's run and ends it before it begins.
  const requestedAt = new Date();

  // The row exists from the moment the sync is asked for. MAIN_QUEUE is
  // serial, so the job can wait behind a Tracearr backfill slice (up to five
  // minutes), another server's sync or a lifecycle run — and with no row
  // until the worker reaches it, every page has nothing to show: the click
  // looks ignored for as long as the queue is busy. The run claims this row
  // via `syncJobId`.
  //
  // Checked and created under a per-server lock. Without it, two requests
  // passing the duplicate check together (a second tab, Sync and Sync All at
  // once) each create a row, the second enqueue replaces the first job's
  // payload, and the first row is left PENDING with nothing to claim it —
  // answering 409 here and shrinking every Tracearr backfill slice to one
  // page until a scheduled sync happens to adopt it.
  //
  // A RUNNING row whose run has died (its terminal write threw) is closed
  // first; counted as active, it would answer 409 here until a restart.
  await closeDeadSyncJobs(server.id);
  const syncJob = await prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(
      `SELECT pg_advisory_xact_lock(hashtext('sync-request:' || $1))`,
      server.id,
    );
    const activeJob = await tx.syncJob.findFirst({
      where: { mediaServerId: server.id, status: { in: ["RUNNING", "PENDING"] } },
      select: { id: true },
    });
    if (activeJob) return null;
    return tx.syncJob.create({
      data: { mediaServerId: server.id, status: "PENDING", startedAt: requestedAt },
      select: { id: true },
    });
  });
  if (!syncJob) {
    return NextResponse.json(
      { error: "A sync is already running for this server" },
      { status: 409 },
    );
  }

  // Mark the user's sync schedule as just-ran so the scheduler doesn't
  // fire a redundant sync at the next 15-minute mark (e.g. right after onboarding).
  await prisma.appSettings.upsert({
    where: { userId: session.userId },
    update: { lastScheduledSync: new Date() },
    create: { userId: session.userId, lastScheduledSync: new Date() },
  });

  // Enqueue a durable background sync job (serialized on the main queue,
  // retried on transient failure). The jobKey is scoped to the library so a
  // full-server sync and distinct library-scoped syncs don't collide and
  // replace one another.
  const jobKey = libraryKey ? `sync:${server.id}:${libraryKey}` : `sync:${server.id}`;
  const enqueued = await enqueueJob(
    TASK_SYNC_SERVER,
    {
      serverId: server.id,
      libraryKey,
      trigger: "manual sync request for this server",
      syncJobId: syncJob.id,
    },
    { jobKey, queueName: MAIN_QUEUE, maxAttempts: 3, priority: REQUESTED_SYNC_PRIORITY },
  );
  if (!enqueued) {
    // Nothing will ever claim the row, and a PENDING row makes this route
    // answer 409 until a restart — so close it here instead.
    await prisma.syncJob.update({
      where: { id: syncJob.id },
      data: { status: "FAILED", completedAt: new Date(), error: "Could not queue the sync job" },
    });
    return NextResponse.json({ error: "Could not queue the sync job" }, { status: 500 });
  }

  eventBus.emit({ type: "sync:started", userId: session.userId, meta: { serverId: server.id } });

  return NextResponse.json({ message: "Sync started", requestedAt: requestedAt.toISOString() });
});
