import { NextRequest, NextResponse } from "next/server";
import { withSession } from "@/lib/auth/with-session";
import { prisma } from "@/lib/db";
import { SeerrClient, type SeerrMediaInfo, type SeerrRequest } from "@/lib/seerr/seerr-client";
import { walkSeerrRequests } from "@/lib/seerr/request-walk";
import { seerrRequesterName } from "@/lib/seerr/seerr-data-map";
import { apiLogger } from "@/lib/logger";
import { withTimeout } from "@/lib/api/bounded";
import { stripTrailingSlashes } from "@/lib/url-normalize";

interface SeerrRequestSummary {
  id: number;
  status: number;
  is4k: boolean;
  requestedBy: string;
  createdAt: string;
  updatedAt: string;
}

interface SeerrMatch {
  instanceId: string;
  instanceName: string;
  matchedVia: "TMDB" | "TVDB";
  externalId: string;
  seerrUrl: string | null;
  /** Standard copy's `MediaStatus`, when any request is a non-4K one. */
  mediaStatus: number | null;
  /** 4K copy's `MediaStatus`, when any request is a 4K one. */
  mediaStatus4k: number | null;
  requests: SeerrRequestSummary[];
}

interface SeerrInfoResponse {
  matches: SeerrMatch[];
}

function toSummary(req: SeerrRequest): SeerrRequestSummary {
  return {
    id: req.id,
    status: req.status,
    is4k: req.is4k,
    requestedBy: seerrRequesterName(req),
    createdAt: req.createdAt,
    updatedAt: req.updatedAt,
  };
}

/**
 * Paginated fallback used when no TMDB ID is available (rare: series with only TVDB).
 * Walks the instance's whole request list (bounded, shift-tolerant — see
 * `walkSeerrRequests`), filtering by external IDs.
 */
async function findRequestsByPagination(
  client: SeerrClient,
  instanceName: string,
  tmdbId: string | null,
  tvdbId: string,
  signal: AbortSignal,
): Promise<{ requests: SeerrRequest[]; media: SeerrMediaInfo | null }> {
  const matching: SeerrRequest[] = [];
  let media: SeerrMediaInfo | null = null;

  await walkSeerrRequests(client, { instanceName, mediaType: "tv", failFast: true, signal }, (req) => {
    const tmdbMatch = tmdbId !== null && String(req.media?.tmdbId) === tmdbId;
    const tvdbMatch = req.media?.tvdbId != null && String(req.media.tvdbId) === tvdbId;
    if (tmdbMatch || tvdbMatch) {
      matching.push(req);
      if (media === null && req.media) media = req.media;
    }
  });

  return { requests: matching, media };
}

/**
 * The media statuses the card shows. Seerr tracks the standard and 4K copies
 * separately (`status` / `status4k`) and shows each request the status of the
 * copy it asked for, so report each copy a request exists for — never one
 * copy's status in place of the other's (a deleted HD copy is not the state
 * of an available 4K copy, and vice versa).
 */
function pickMediaStatuses(
  media: SeerrMediaInfo | null | undefined,
  requests: SeerrRequest[],
): { mediaStatus: number | null; mediaStatus4k: number | null } {
  if (!media) return { mediaStatus: null, mediaStatus4k: null };
  const anyStandard = requests.some((r) => !r.is4k);
  const any4k = requests.some((r) => r.is4k);
  return {
    mediaStatus: anyStandard ? media.status ?? null : null,
    mediaStatus4k: any4k ? media.status4k ?? media.status ?? null : null,
  };
}

// Each instance is a live call (15s client timeout, plus retries). Query them
// in parallel and give up on one that takes longer than this rather than
// holding the detail page's Integrations section — Arr cards included — for
// the slowest instance. The TVDB-only fallback walks a whole request list, so
// the bound is looser than the health check's 5s.
const PER_INSTANCE_TIMEOUT_MS = 10_000;

export const GET = withSession(async (
  session,
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) => {
  const { id } = await params;

  const item = await prisma.mediaItem.findFirst({
    where: { id, library: { mediaServer: { userId: session.userId } } },
    include: {
      externalIds: true,
    },
  });

  if (!item) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  const empty: SeerrInfoResponse = { matches: [] };

  if (item.type === "MUSIC") {
    return NextResponse.json(empty);
  }

  const tmdbId = item.externalIds.find((e) => e.source === "TMDB")?.externalId ?? null;
  const tvdbId = item.externalIds.find((e) => e.source === "TVDB")?.externalId ?? null;

  if (!tmdbId && !tvdbId) {
    return NextResponse.json(empty);
  }

  const mediaType: "movie" | "tv" = item.type === "MOVIE" ? "movie" : "tv";
  const matchedVia: "TMDB" | "TVDB" = item.type === "MOVIE" ? "TMDB" : tvdbId ? "TVDB" : "TMDB";
  const externalId = item.type === "MOVIE" ? tmdbId! : (tvdbId ?? tmdbId)!;

  const seerrInstances = await prisma.seerrInstance.findMany({
    where: { userId: session.userId, enabled: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });

  const queryInstance = async (
    instance: (typeof seerrInstances)[number],
    signal: AbortSignal,
  ): Promise<SeerrMatch | null> => {
    try {
      const client = new SeerrClient(instance.url, instance.apiKey);

      let requests: SeerrRequest[] = [];
      let media: SeerrMediaInfo | null = null;

      // Fast path: per-media endpoint returns all associated requests in one call.
      // Both /movie/{id} and /tv/{id} are TMDB-based, so we need a TMDB ID to use it.
      if (tmdbId) {
        const tmdbNum = Number(tmdbId);
        if (Number.isFinite(tmdbNum)) {
          const details = mediaType === "movie"
            ? await client.getMovie(tmdbNum, { signal })
            : await client.getTvShow(tmdbNum, { signal });
          requests = details.mediaInfo?.requests ?? [];
          media = details.mediaInfo ?? null;
        }
      }

      // Fallback: TVDB-only series — walk /request to find matches. Series
      // only: a movie request can be matched by TMDB id alone, so for a movie
      // without one the walk could never find anything.
      if (requests.length === 0 && !tmdbId && tvdbId && mediaType === "tv") {
        const result = await findRequestsByPagination(client, instance.name, tmdbId, tvdbId, signal);
        requests = result.requests;
        media = result.media;
      }

      if (requests.length === 0) return null;

      // The browser follows this link, so prefer the browser-facing URL. Seerr
      // pages are keyed by TMDB id; a series matched through its TVDB id alone
      // still has one — on the Seerr media the requests belong to.
      const baseUrl = stripTrailingSlashes(instance.externalUrl || instance.url || "");
      const linkTmdbId = tmdbId ?? (media?.tmdbId != null ? String(media.tmdbId) : null);
      const seerrUrl = linkTmdbId ? `${baseUrl}/${mediaType}/${linkTmdbId}` : null;

      return {
        instanceId: instance.id,
        instanceName: instance.name,
        matchedVia,
        externalId,
        seerrUrl,
        ...pickMediaStatuses(media, requests),
        requests: requests.map(toSummary),
      };
    } catch (error) {
      // Cancelled because the bound below already gave up on it (and said so).
      if (signal.aborted) return null;
      apiLogger.error("Media", `Failed to query Seerr instance ${instance.name}`, { error: String(error) });
      return null;
    }
  };

  const settled = await Promise.all(
    seerrInstances.map((instance) => {
      // Cancelled when the bound gives up, so an abandoned lookup — above all
      // the TVDB-only walk of a whole request list — stops paging Seerr
      // instead of running on in the background after every page view.
      const controller = new AbortController();
      return withTimeout(queryInstance(instance, controller.signal), PER_INSTANCE_TIMEOUT_MS, () => {
        controller.abort();
        apiLogger.warn("Media", `Seerr instance ${instance.name} did not answer within ${PER_INSTANCE_TIMEOUT_MS / 1000}s`);
      });
    }),
  );
  const matches = settled.filter((m): m is SeerrMatch => m !== null);

  return NextResponse.json({ matches });
});
