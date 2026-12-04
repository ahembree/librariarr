/**
 * Plex items whose date added is out of sync with the preserved original date
 * (`src/lib/sync/original-added-at.ts`), and the forced write that sets them
 * back — Settings → General → "Preview Out-of-Sync Dates".
 *
 * The sync only writes a date back to Plex when "Restore the date in Plex" is
 * on, and only for the items it rewrites or lists. This compares every item of
 * every enabled Plex library, read live from the server, with the date
 * Librariarr holds for it, and reports the items Plex dates later than the
 * preserved date (by more than `ADDED_AT_RESTORE_TOLERANCE_MS`). Applying
 * re-reads the libraries (never trusting a preview the client sends back) and
 * writes each of those dates through `restoreServerAddedAt`, whether or not
 * the restore switch is on.
 */
import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { createMediaServerClient } from "@/lib/media-server/factory";
import type { LibraryItemType, MediaServerClient } from "@/lib/media-server/client";
import type { ProgressEmit, ProgressPhase } from "@/lib/progress/types";
import { formatMediaItemTitle } from "@/lib/media/display-title";
import { sanitizeErrorDetail } from "@/lib/api/sanitize";
import {
  ADDED_AT_RESTORE_TOLERANCE_MS,
  newRestoreState,
  restoreServerAddedAt,
  type AddedAtCorrection,
} from "@/lib/sync/original-added-at";

/** Items listed per page while reading a library (the full sync's page size). */
export const DRIFT_PAGE_SIZE = 500;

/** Items a preview returns by name; the counts cover every item. */
export const DRIFT_PREVIEW_ITEM_LIMIT = 500;

type LibraryType = "MOVIE" | "SERIES" | "MUSIC";

const ITEM_TYPE: Record<LibraryType, LibraryItemType> = { MOVIE: "movie", SERIES: "episode", MUSIC: "track" };

export interface DriftLibrary {
  id: string;
  key: string;
  title: string;
  type: LibraryType;
  server: { id: string; name: string };
}

export interface DriftServer {
  id: string;
  name: string;
  url: string;
  accessToken: string;
  tlsSkipVerify: boolean;
  libraries: DriftLibrary[];
}

export interface DriftItem {
  serverId: string;
  serverName: string;
  libraryTitle: string;
  ratingKey: string;
  title: string;
  /** What Plex reports now (ISO). */
  plexAddedAt: string;
  /** The preserved original date (ISO). */
  originalAddedAt: string;
}

export interface DriftLibrarySummary {
  serverId: string;
  serverName: string;
  libraryTitle: string;
  count: number;
  /** Set when the library could not be read. */
  error?: string;
}

export interface DriftPreview {
  total: number;
  libraries: DriftLibrarySummary[];
  /** The first `DRIFT_PREVIEW_ITEM_LIMIT` items, most out of sync first. */
  items: DriftItem[];
  cancelled: boolean;
}

export interface DriftApplyResult {
  total: number;
  restored: number;
  failed: number;
  /** Not attempted: the run was stopped, or the server had refused an earlier write. */
  skipped: number;
  /** Servers that refused the edit (401/403). */
  refusedServers: string[];
  libraries: DriftLibrarySummary[];
  cancelled: boolean;
}

/** The enabled Plex servers of the admin, with their enabled libraries. */
export async function loadDriftServers(userId: string): Promise<DriftServer[]> {
  const servers = await prisma.mediaServer.findMany({
    where: { userId, enabled: true, type: "PLEX" },
    select: {
      id: true,
      name: true,
      url: true,
      accessToken: true,
      tlsSkipVerify: true,
      libraries: {
        where: { enabled: true },
        select: { id: true, key: true, title: true, type: true },
        orderBy: { title: "asc" },
      },
    },
    orderBy: { name: "asc" },
  });
  return servers.map((s) => ({
    id: s.id,
    name: s.name,
    url: s.url,
    accessToken: s.accessToken,
    tlsSkipVerify: s.tlsSkipVerify,
    libraries: s.libraries.map((l) => ({ ...l, server: { id: s.id, name: s.name } })),
  }));
}

/** One progress phase per library, named "<server> · <library>". */
export function driftPhases(servers: DriftServer[]): ProgressPhase[] {
  return servers.flatMap((s) => s.libraries.map((l) => ({ key: l.id, label: `${s.name} · ${l.title}` })));
}

interface LibraryDrift {
  corrections: AddedAtCorrection[];
  items: Array<DriftItem & { driftMs: number }>;
}

/**
 * Every item of one library that Plex dates later than the stored (preserved)
 * date. Reads the library's listing a page at a time.
 */
export async function findLibraryDrift(
  client: MediaServerClient,
  library: DriftLibrary,
  signal: AbortSignal,
  onPage?: (read: number, total: number | null) => void,
): Promise<LibraryDrift> {
  const listed = new Map<string, number>();
  const type = ITEM_TYPE[library.type];
  let offset = 0;
  for (;;) {
    if (signal.aborted) break;
    const page = await client.getLibraryItemsPage(library.key, type, offset, DRIFT_PAGE_SIZE);
    for (const item of page.items) {
      if (item.ratingKey && item.addedAt) listed.set(item.ratingKey, item.addedAt * 1000);
    }
    offset += page.items.length;
    onPage?.(offset, page.total);
    if (page.items.length < DRIFT_PAGE_SIZE || (page.total !== null && offset >= page.total)) break;
  }

  const stored = await prisma.mediaItem.findMany({
    where: { libraryId: library.id, addedAt: { not: null } },
    select: {
      ratingKey: true,
      addedAt: true,
      type: true,
      title: true,
      parentTitle: true,
      seasonNumber: true,
      episodeNumber: true,
    },
  });

  const result: LibraryDrift = { corrections: [], items: [] };
  for (const row of stored) {
    const plexMs = listed.get(row.ratingKey);
    if (plexMs === undefined || !row.addedAt) continue;
    const storedMs = row.addedAt.getTime();
    const driftMs = plexMs - storedMs;
    if (driftMs <= ADDED_AT_RESTORE_TOLERANCE_MS) continue;
    result.corrections.push({ ratingKey: row.ratingKey, addedAt: row.addedAt });
    result.items.push({
      serverId: library.server.id,
      serverName: library.server.name,
      libraryTitle: library.title,
      ratingKey: row.ratingKey,
      title: formatMediaItemTitle(row),
      plexAddedAt: new Date(plexMs).toISOString(),
      originalAddedAt: row.addedAt.toISOString(),
      driftMs,
    });
  }
  return result;
}

function clientFor(server: DriftServer): MediaServerClient {
  return createMediaServerClient("PLEX", server.url, server.accessToken, { skipTlsVerify: server.tlsSkipVerify });
}

function readError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Walk every library, calling `onLibrary` with its drift. A library that
 * cannot be read is reported with its error and the walk goes on.
 */
async function walkDrift(
  servers: DriftServer[],
  emit: ProgressEmit,
  signal: AbortSignal,
  onLibrary: (server: DriftServer, client: MediaServerClient, library: DriftLibrary, drift: LibraryDrift) => Promise<void>,
): Promise<DriftLibrarySummary[]> {
  const summaries: DriftLibrarySummary[] = [];
  for (const server of servers) {
    const client = clientFor(server);
    for (const library of server.libraries) {
      if (signal.aborted) return summaries;
      emit({ type: "phase", key: library.id });
      const summary: DriftLibrarySummary = { serverId: server.id, serverName: server.name, libraryTitle: library.title, count: 0 };
      try {
        const drift = await findLibraryDrift(client, library, signal, (read, total) =>
          emit({
            type: "phase",
            key: library.id,
            fraction: total ? Math.min(1, read / total) : undefined,
            detail: `Read ${read.toLocaleString("en-US")}${total ? ` of ${total.toLocaleString("en-US")}` : ""} items`,
          }),
        );
        summary.count = drift.corrections.length;
        await onLibrary(server, client, library, drift);
      } catch (error) {
        const detail = readError(error);
        // Shown in the browser: no internal paths, private IPs or plex.direct hosts.
        summary.error = sanitizeErrorDetail(detail);
        logger.warn("Sync", `Could not compare the date added of "${library.title}" on "${server.name}"`, { error: detail });
      }
      summaries.push(summary);
    }
  }
  return summaries;
}

/** List the out-of-sync items without changing anything. */
export async function previewAddedAtDrift(
  servers: DriftServer[],
  emit: ProgressEmit,
  signal: AbortSignal,
): Promise<DriftPreview> {
  const items: Array<DriftItem & { driftMs: number }> = [];
  const libraries = await walkDrift(servers, emit, signal, async (_server, _client, _library, drift) => {
    items.push(...drift.items);
  });
  items.sort((a, b) => b.driftMs - a.driftMs || a.title.localeCompare(b.title));
  return {
    total: libraries.reduce((n, l) => n + l.count, 0),
    libraries,
    items: items.slice(0, DRIFT_PREVIEW_ITEM_LIMIT).map(({ driftMs: _driftMs, ...item }) => item),
    cancelled: signal.aborted,
  };
}

/** Set every out-of-sync item's date added in Plex back to the preserved date. */
export async function applyAddedAtDrift(
  servers: DriftServer[],
  emit: ProgressEmit,
  signal: AbortSignal,
): Promise<DriftApplyResult> {
  let restored = 0;
  let failed = 0;
  let skipped = 0;
  const refusedServers: string[] = [];
  const states = new Map(servers.map((s) => [s.id, newRestoreState()]));

  const libraries = await walkDrift(servers, emit, signal, async (server, client, library, drift) => {
    if (drift.corrections.length === 0 || signal.aborted) return;
    const state = states.get(server.id)!;
    emit({
      type: "phase",
      key: library.id,
      detail: `Updating ${drift.corrections.length.toLocaleString("en-US")} item(s) in Plex`,
    });
    const result = await restoreServerAddedAt(
      client,
      { id: server.id, name: server.name },
      { key: library.key, type: library.type },
      drift.corrections,
      state,
      signal,
    );
    restored += result.restored;
    failed += result.failed;
    skipped += result.skipped;
    if (state.refused && !refusedServers.includes(server.name)) refusedServers.push(server.name);
  });

  return {
    total: libraries.reduce((n, l) => n + l.count, 0),
    restored,
    failed,
    skipped,
    refusedServers,
    libraries,
    cancelled: signal.aborted,
  };
}
