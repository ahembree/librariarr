import { NextRequest, NextResponse } from "next/server";
import { withSession } from "@/lib/auth/with-session";
import { prisma } from "@/lib/db";
import { createMediaServerClient } from "@/lib/media-server/factory";
import { apiLogger } from "@/lib/logger";
import { appCache } from "@/lib/cache/memory-cache";
import { imageFailureCacheKey } from "@/lib/cache/invalidate";
import { isUnreachable } from "@/lib/media-server/health-cache";
import { isCreditKind } from "@/lib/people/person-key";
import { loadItemCreditThumb, loadSeriesCreditThumb } from "@/lib/people/item-credits";
import { MAX_CREDITS_PER_KIND } from "@/lib/people/credits";
import {
  cacheImage,
  getCachedImageInfo,
  streamCachedImage,
} from "@/lib/image-cache/image-cache";
import {
  CACHE_WIDTH_ART,
  CACHE_WIDTH_DEFAULT,
  parseImageWidth,
  resolveArtworkPath,
} from "@/lib/image-url";

const IMAGE_META_TTL = 5 * 60 * 1000; // 5 minutes
const IMAGE_FAIL_TTL = 60 * 1000; // negative cache for fetch failures

export const GET = withSession(async (
  session,
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) => {
  const { id } = await params;
  const { searchParams } = new URL(request.url);
  const type = searchParams.get("type");

  // Cache the DB query — this is the hottest path (hundreds of image requests per page)
  const item = await appCache.getOrSet(
    `image-meta:${id}`,
    () =>
      prisma.mediaItem.findFirst({
        where: { id, library: { mediaServer: { userId: session.userId } } },
        select: {
          // The image cache is keyed within the item's library: artwork paths
          // are per-server ids (see computeCacheKey).
          libraryId: true,
          thumbUrl: true,
          artUrl: true,
          parentThumbUrl: true,
          seasonThumbUrl: true,
          roles: true,
          // Names the show for `type=seriesCredit`.
          grandparentRatingKey: true,
          library: {
            select: {
              mediaServer: {
                select: {
                  url: true,
                  accessToken: true,
                  tlsSkipVerify: true,
                  type: true,
                },
              },
            },
          },
        },
      }),
    IMAGE_META_TTL,
  );

  if (!item) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  if (!item.library.mediaServer) {
    return NextResponse.json({ error: "Server not found" }, { status: 404 });
  }

  // Resolve thumb path based on type. Everything but `role` goes through the
  // shared resolver.
  let thumbPath: string | null;
  if (type === "role") {
    const index = parseInt(searchParams.get("index") ?? "", 10);
    const roles = Array.isArray(item.roles) ? item.roles as Array<{ thumb?: string | null }> : [];
    thumbPath = (!isNaN(index) && index >= 0 && index < roles.length) ? roles[index]?.thumb ?? null : null;
  } else if (type === "credit" || type === "seriesCredit") {
    // A credited person's photo, by the credit's kind and place: on this item
    // (`credit`) or on this episode's show (`seriesCredit`). The path is the
    // one the sync stored for the person, read through this item's server.
    const index = parseInt(searchParams.get("index") ?? "", 10);
    const kind = searchParams.get("kind");
    // No credit sits past the sync's cap; a larger index (bound against an
    // `int` column) would be a database error, not "no photo".
    thumbPath = isCreditKind(kind) && !isNaN(index) && index >= 0 && index < MAX_CREDITS_PER_KIND
      ? await appCache.getOrSet(
          `image-meta:${id}:${type}:${kind}:${index}`,
          () => type === "credit"
            ? loadItemCreditThumb(id, kind, index)
            : loadSeriesCreditThumb(item.libraryId, item.grandparentRatingKey, kind, index),
          IMAGE_META_TTL,
        )
      : null;
  } else {
    thumbPath = resolveArtworkPath(item, type);
  }

  if (!thumbPath) {
    return NextResponse.json({ error: "No thumbnail" }, { status: 404 });
  }

  // Grid cards ask for a narrower variant than the 800px default so a library
  // page isn't downloading poster bytes it can't display. `?w=` is allow-listed
  // (parseImageWidth) — each accepted width is its own cached file, and an
  // unbounded value would let a caller fill the cache with one-off sizes.
  // `type=art` sizes itself; the caller's `w` doesn't apply to the hero.
  const maxWidth = type === "art" ? CACHE_WIDTH_ART : parseImageWidth(searchParams.get("w")) ?? undefined;

  // Fast path: check if cached image exists and handle ETag/304
  const cached = await getCachedImageInfo(item.libraryId, thumbPath, { maxWidth });
  if (cached) {
    const etag = `"${cached.cacheKey}"`;

    // 304 Not Modified — browser already has this image
    if (request.headers.get("if-none-match") === etag) {
      return new NextResponse(null, {
        status: 304,
        headers: { ETag: etag, "Cache-Control": "private, max-age=86400" },
      });
    }

    // Stream cached file directly — avoids loading full buffer into Node memory
    return new NextResponse(streamCachedImage(cached.filePath), {
      headers: {
        "Content-Type": "image/webp",
        "Content-Length": String(cached.size),
        "Cache-Control": "private, max-age=86400",
        "ETag": etag,
      },
    });
  }

  // Cache miss — fetch from media server, optimize, and cache
  const server = item.library.mediaServer;

  // Skip the round-trip entirely if the breaker is open. The HTTP connection pool
  // queues axios requests behind a small concurrency window, so checking the breaker
  // *here* (before dispatching) prevents the queued requests from each paying the
  // first-attempt timeout once the breaker has been tripped by an in-flight peer.
  if (isUnreachable(server.url)) {
    return NextResponse.json({ error: "Server unreachable" }, { status: 502 });
  }

  // Short-lived negative cache: when an upstream fetch fails for a specific thumbPath
  // for a non-server-unreachable reason, avoid re-attempting that exact thumb.
  // A connection edit of the server drops its entries (`invalidateImageFailures`).
  const failKey = imageFailureCacheKey(server.url, thumbPath);
  if (appCache.get(failKey)) {
    return NextResponse.json({ error: "Failed to fetch image" }, { status: 502 });
  }

  const client = createMediaServerClient(server.type, server.url, server.accessToken, {
    skipTlsVerify: server.tlsSkipVerify,
  });

  try {
    // The width we hand the media server is the width we are about to store, so
    // it can resize before sending instead of shipping the full-size original.
    const effectiveWidth = maxWidth ?? CACHE_WIDTH_DEFAULT;
    const result = await cacheImage(
      item.libraryId,
      thumbPath,
      () => client.fetchImage(thumbPath, { width: effectiveWidth }),
      maxWidth ? { maxWidth } : undefined,
    );
    // The cache answers WebP; what remains is a body sharp could not decode,
    // passed on with the content type the media server sent. Only a picture
    // goes back to the browser — an HTML or JSON answer (an error page, or a
    // path that is not artwork at all) is a failed fetch.
    if (!result.contentType.toLowerCase().startsWith("image/")) {
      throw new Error(`Upstream answered ${result.contentType.split(";")[0]} instead of an image`);
    }
    const etag = `"${result.cacheKey}"`;
    return new NextResponse(new Uint8Array(result.data), {
      headers: {
        "Content-Type": result.contentType,
        "Content-Length": String(result.data.length),
        "Cache-Control": "private, max-age=86400",
        "ETag": etag,
      },
    });
  } catch (error) {
    apiLogger.error("Media", "Failed to proxy image", { error: String(error) });
    appCache.set(failKey, true, IMAGE_FAIL_TTL);
    return NextResponse.json(
      { error: "Failed to fetch image" },
      { status: 502 }
    );
  }
});
