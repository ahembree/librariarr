import { NextRequest } from "next/server";
import { expect } from "vitest";
import { getTestPrisma } from "./test-db";
import { computeSeriesKey } from "@/lib/media/series-key";
import { normalizePersonName } from "@/lib/people/person-key";
import { generateApiKey } from "@/lib/api-keys/keys";
import { normalizeScopes, type ApiScope } from "@/lib/api-keys/scopes";

// Route Handler Invocation

function createTestRequest(
  url: string,
  options?: {
    method?: string;
    body?: unknown;
    searchParams?: Record<string, string>;
    headers?: Record<string, string>;
  }
): NextRequest {
  const baseUrl = "http://localhost:3000";
  const urlObj = new URL(url, baseUrl);

  if (options?.searchParams) {
    for (const [key, value] of Object.entries(options.searchParams)) {
      urlObj.searchParams.set(key, value);
    }
  }

  const init: RequestInit = {
    method: options?.method ?? "GET",
  };

  const headers: Record<string, string> = { ...(options?.headers ?? {}) };
  if (options?.body !== undefined) {
    init.body = JSON.stringify(options.body);
    if (!Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) {
      headers["Content-Type"] = "application/json";
    }
  }
  if (Object.keys(headers).length > 0) {
    init.headers = headers;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return new NextRequest(urlObj, init as any);
}

/**
 * Call a route handler that takes no dynamic params.
 */
export async function callRoute(
  handler: (request: NextRequest) => Promise<Response>,
  options?: {
    url?: string;
    method?: string;
    body?: unknown;
    searchParams?: Record<string, string>;
    headers?: Record<string, string>;
  }
): Promise<Response> {
  const request = createTestRequest(options?.url ?? "/api/test", options);
  return handler(request);
}

/**
 * Call a route handler with dynamic route params.
 * Next.js 16 signature: handler(request, { params: Promise<TParams> })
 */
export async function callRouteWithParams<
  TParams extends Record<string, string>,
>(
  handler: (
    request: NextRequest,
    context: { params: Promise<TParams> }
  ) => Promise<Response>,
  params: TParams,
  options?: {
    url?: string;
    method?: string;
    body?: unknown;
    searchParams?: Record<string, string>;
    headers?: Record<string, string>;
  }
): Promise<Response> {
  const request = createTestRequest(options?.url ?? "/api/test", options);
  return handler(request, { params: Promise.resolve(params) });
}

/**
 * Parse JSON response and assert status code.
 */
export async function expectJson<T = unknown>(
  response: Response,
  expectedStatus = 200
): Promise<T> {
  expect(response.status).toBe(expectedStatus);
  return (await response.json()) as T;
}

/**
 * Read an NDJSON progress stream (from `progressStreamResponse`) and return the
 * terminal `result` payload plus the ordered list of progress events. Asserts a
 * 200 status and throws if the stream emits an `error` event.
 */
export async function expectStreamResult<T = unknown>(
  response: Response,
): Promise<{ result: T; events: Array<Record<string, unknown>> }> {
  expect(response.status).toBe(200);
  const text = await response.text();
  const events = text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);

  const errorEvent = events.find((e) => e.type === "error");
  if (errorEvent) throw new Error(String(errorEvent.message));

  const resultEvent = events.find((e) => e.type === "result");
  if (!resultEvent) throw new Error("Stream had no result event");
  return { result: resultEvent.result as T, events };
}

// Data Factories

let counter = 0;
function unique() {
  return `${Date.now()}-${++counter}`;
}

export async function createTestUser(
  overrides?: Partial<{
    /** `null` for an account with no Plex link (a local or SSO-only admin). */
    plexId: string | null;
    /** `null` for an account with no Plex token stored (a local or SSO-only admin). */
    plexToken: string | null;
    username: string;
    email: string;
  }>
) {
  const prisma = getTestPrisma();
  return prisma.user.create({
    data: {
      plexId: overrides && "plexId" in overrides ? overrides.plexId : `plex-${unique()}`,
      plexToken: overrides && "plexToken" in overrides ? overrides.plexToken : "test-plex-token",
      username: overrides?.username ?? "testuser",
      email: overrides?.email ?? "test@example.com",
    },
  });
}

export async function createTestServer(
  userId: string,
  overrides?: Partial<{
    name: string;
    /** Server type — matters wherever behaviour branches on it (e.g. the
     *  incremental sync's Plex-only watchlist carry-forward and its
     *  Jellyfin/Emby fallback for items that report no library section). */
    type: "PLEX" | "JELLYFIN" | "EMBY";
    url: string;
    accessToken: string;
    machineId: string;
    tlsSkipVerify: boolean;
    enabled: boolean;
    // Watch-history provenance state. A test server defaults to having its
    // history ESTABLISHED — unmapped, already synced — so the completeness
    // check passes and existing callers are unaffected. The schema's own
    // default is the opposite (null = never synced), which is right for a real
    // server that genuinely has not been read yet but would otherwise pause
    // play-activity rules in every unrelated test.
    tracearrServerId: string | null;
    tracearrBackfillComplete: boolean;
    watchHistorySyncedAt: Date | null;
  }>
) {
  const prisma = getTestPrisma();
  return prisma.mediaServer.create({
    data: {
      userId,
      type: overrides?.type ?? "PLEX",
      name: overrides?.name ?? "Test Server",
      url: overrides?.url ?? "http://plex.test:32400",
      accessToken: overrides?.accessToken ?? "test-access-token",
      machineId: overrides?.machineId ?? `machine-${unique()}`,
      tlsSkipVerify: overrides?.tlsSkipVerify ?? false,
      enabled: overrides?.enabled ?? true,
      tracearrServerId: overrides?.tracearrServerId ?? null,
      tracearrBackfillComplete: overrides?.tracearrBackfillComplete ?? false,
      // `!== undefined`, not `??`: the default is non-null, so a nullish
      // coalesce would silently discard an explicit `null` — which is exactly
      // how a test says "this server's history has never been established".
      watchHistorySyncedAt:
        overrides?.watchHistorySyncedAt !== undefined
          ? overrides.watchHistorySyncedAt
          : new Date(),
    },
  });
}

export async function createTestLibrary(
  mediaServerId: string,
  overrides?: Partial<{
    key: string;
    title: string;
    type: "MOVIE" | "SERIES" | "MUSIC";
    enabled: boolean;
  }>
) {
  const prisma = getTestPrisma();
  return prisma.library.create({
    data: {
      mediaServerId,
      key: overrides?.key ?? `lib-${unique()}`,
      title: overrides?.title ?? "Test Library",
      type: overrides?.type ?? "MOVIE",
      enabled: overrides?.enabled ?? true,
    },
  });
}

export async function createTestMediaItem(
  libraryId: string,
  overrides?: Partial<{
    ratingKey: string;
    title: string;
    year: number;
    type: "MOVIE" | "SERIES" | "MUSIC";
    summary: string;
    thumbUrl: string;
    resolution: string;
    videoCodec: string;
    audioCodec: string;
    dynamicRange: string;
    audioProfile: string;
    fileSize: bigint;
    playCount: number;
    lastPlayedAt: Date;
    addedAt: Date;
    parentTitle: string | null;
    seriesKey: string | null;
    albumTitle: string;
    seasonNumber: number | null;
    episodeNumber: number;
    container: string;
    duration: number;
    genres: string[];
    labels: string[];
    countries: string[];
    contentRating: string;
    studio: string;
    filePath: string;
    imdbRating: number;
    tmdbRating: number;
    rtCriticRating: number;
    rtAudienceRating: number;
  }>
) {
  const prisma = getTestPrisma();
  return prisma.mediaItem.create({
    data: {
      libraryId,
      ratingKey: overrides?.ratingKey ?? `rk-${unique()}`,
      title: overrides?.title ?? "Test Movie",
      // The sync always writes a sort title, falling back to the title.
      titleSort: overrides?.title ?? "Test Movie",
      year: overrides?.year ?? 2024,
      type: overrides?.type ?? "MOVIE",
      summary: overrides?.summary,
      thumbUrl: overrides?.thumbUrl,
      // What Plex stores for a 1080p file (normalizeResolutionLabel → "1080P").
      resolution: overrides?.resolution ?? "1080",
      videoCodec: overrides?.videoCodec ?? "h264",
      audioCodec: overrides?.audioCodec ?? "aac",
      dynamicRange: overrides?.dynamicRange ?? "SDR",
      audioProfile: overrides?.audioProfile,
      fileSize: overrides?.fileSize ?? BigInt(1073741824),
      playCount: overrides?.playCount ?? 0,
      lastPlayedAt: overrides?.lastPlayedAt,
      addedAt: overrides?.addedAt ?? new Date(),
      parentTitle: overrides?.parentTitle,
      // Mirror the sync: SERIES rows carry a seriesKey (see src/lib/media/series-key.ts).
      // Defaults to the title-based key so tests group like production; pass an
      // explicit `seriesKey` to simulate tvdb/tmdb-keyed identity (e.g. two
      // same-titled shows with different ids).
      seriesKey:
        overrides?.seriesKey !== undefined
          ? overrides.seriesKey
          : (overrides?.type ?? "MOVIE") === "SERIES"
            ? computeSeriesKey({ parentTitle: overrides?.parentTitle ?? null })
            : null,
      albumTitle: overrides?.albumTitle,
      seasonNumber: overrides?.seasonNumber,
      episodeNumber: overrides?.episodeNumber,
      container: overrides?.container ?? "mkv",
      duration: overrides?.duration ?? 7200000,
      genres: overrides?.genres,
      labels: overrides?.labels,
      countries: overrides?.countries,
      contentRating: overrides?.contentRating,
      studio: overrides?.studio,
      filePath: overrides?.filePath,
      imdbRating: overrides?.imdbRating,
      tmdbRating: overrides?.tmdbRating,
      rtCriticRating: overrides?.rtCriticRating,
      rtAudienceRating: overrides?.rtAudienceRating,
      // A row a sync has read; one it has not is NULL (countPendingVersions).
      versionCount: 1,
    },
  });
}

export async function createTestRuleSet(
  userId: string,
  overrides?: Partial<{
    name: string;
    type: "MOVIE" | "SERIES" | "MUSIC";
    rules: unknown;
    enabled: boolean;
    seriesScope: boolean;
    actionEnabled: boolean;
    actionType: string;
    actionDelayDays: number;
    arrInstanceId: string;
    targetQualityProfileId: number | null;
    addImportExclusion: boolean;
    addArrTags: string[];
    removeArrTags: string[];
    collectionId: string | null;
    serverIds: string[];
  }>
) {
  const prisma = getTestPrisma();
  return prisma.ruleSet.create({
    data: {
      userId,
      name: overrides?.name ?? `Rule Set ${unique()}`,
      type: overrides?.type ?? "MOVIE",
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      rules: (overrides?.rules ?? []) as any,
      enabled: overrides?.enabled ?? true,
      seriesScope: overrides?.seriesScope,
      actionEnabled: overrides?.actionEnabled ?? false,
      actionType: overrides?.actionType ?? null,
      actionDelayDays: overrides?.actionDelayDays,
      arrInstanceId: overrides?.arrInstanceId ?? null,
      targetQualityProfileId: overrides?.targetQualityProfileId ?? null,
      addImportExclusion: overrides?.addImportExclusion,
      addArrTags: overrides?.addArrTags,
      removeArrTags: overrides?.removeArrTags,
      collectionId: overrides?.collectionId ?? null,
      serverIds: overrides?.serverIds,
    },
  });
}

export async function createTestCollection(
  userId: string,
  overrides?: Partial<{
    name: string;
    type: "MOVIE" | "SERIES" | "MUSIC";
    sortName: string | null;
    homeScreen: boolean;
    recommended: boolean;
    sort: string;
    sortDirection: string;
  }>
) {
  const prisma = getTestPrisma();
  return prisma.collection.create({
    data: {
      userId,
      name: overrides?.name ?? `Collection ${unique()}`,
      type: overrides?.type ?? "MOVIE",
      sortName: overrides?.sortName ?? null,
      homeScreen: overrides?.homeScreen ?? false,
      recommended: overrides?.recommended ?? false,
      sort: overrides?.sort ?? "ALPHABETICAL",
      sortDirection: overrides?.sortDirection ?? "asc",
    },
  });
}

export async function createTestSonarrInstance(
  userId: string,
  overrides?: Partial<{ name: string; url: string; apiKey: string; enabled: boolean }>
) {
  const prisma = getTestPrisma();
  return prisma.sonarrInstance.create({
    data: {
      userId,
      name: overrides?.name ?? "Test Sonarr",
      url: overrides?.url ?? "http://sonarr.test:8989",
      apiKey: overrides?.apiKey ?? "test-api-key",
      enabled: overrides?.enabled ?? true,
    },
  });
}

export async function createTestRadarrInstance(
  userId: string,
  overrides?: Partial<{ name: string; url: string; apiKey: string; enabled: boolean }>
) {
  const prisma = getTestPrisma();
  return prisma.radarrInstance.create({
    data: {
      userId,
      name: overrides?.name ?? "Test Radarr",
      url: overrides?.url ?? "http://radarr.test:7878",
      apiKey: overrides?.apiKey ?? "test-api-key",
      enabled: overrides?.enabled ?? true,
    },
  });
}

export async function createTestLidarrInstance(
  userId: string,
  overrides?: Partial<{ name: string; url: string; apiKey: string; enabled: boolean }>
) {
  const prisma = getTestPrisma();
  return prisma.lidarrInstance.create({
    data: {
      userId,
      name: overrides?.name ?? "Test Lidarr",
      url: overrides?.url ?? "http://lidarr.test:8686",
      apiKey: overrides?.apiKey ?? "test-api-key",
      enabled: overrides?.enabled ?? true,
    },
  });
}

export async function createTestSeerrInstance(
  userId: string,
  overrides?: Partial<{ name: string; url: string; externalUrl: string | null; apiKey: string; enabled: boolean }>
) {
  const prisma = getTestPrisma();
  return prisma.seerrInstance.create({
    data: {
      userId,
      name: overrides?.name ?? "Test Seerr",
      url: overrides?.url ?? "http://seerr.test:5055",
      externalUrl: overrides?.externalUrl ?? null,
      apiKey: overrides?.apiKey ?? "test-api-key",
      enabled: overrides?.enabled ?? true,
    },
  });
}

export async function createTestTracearrInstance(
  userId: string,
  overrides?: Partial<{ name: string; url: string; apiKey: string; enabled: boolean }>
) {
  const prisma = getTestPrisma();
  return prisma.tracearrInstance.create({
    data: {
      userId,
      name: overrides?.name ?? "Test Tracearr",
      url: overrides?.url ?? "http://tracearr.test:3000",
      apiKey: overrides?.apiKey ?? "trr_pub_test-key",
      enabled: overrides?.enabled ?? true,
    },
  });
}

export async function createTestExternalId(
  mediaItemId: string,
  source: string,
  externalId: string
) {
  const prisma = getTestPrisma();
  return prisma.mediaItemExternalId.create({
    data: { mediaItemId, source, externalId },
  });
}

/**
 * A person identity as the sync stores one (`PersonSource`), with a `Person`
 * of its own unless `personId` joins it to an existing one. `key` defaults to
 * a global Plex id, so two calls with the same name are two different people.
 */
export async function createTestPersonSource(
  name: string,
  overrides?: Partial<{
    key: string;
    personId: string;
    mediaServerId: string | null;
    thumb: string | null;
    tmdbId: string | null;
    imdbId: string | null;
  }>,
) {
  const prisma = getTestPrisma();
  const personId = overrides?.personId ?? (await prisma.person.create({ data: { name } })).id;
  return prisma.personSource.create({
    data: {
      key: overrides?.key ?? `plex:${unique()}`,
      personId,
      mediaServerId: overrides?.mediaServerId ?? null,
      name,
      nameKey: normalizePersonName(name),
      thumb: overrides?.thumb ?? null,
      tmdbId: overrides?.tmdbId ?? null,
      imdbId: overrides?.imdbId ?? null,
    },
  });
}

/**
 * Credit a person on a movie or episode. `person` is a name (a new person is
 * made for it) or a source from `createTestPersonSource`. Marks the item's
 * credits as read (`creditsSyncedAt`), as the sync does when it writes them.
 */
export async function createTestCredit(
  mediaItemId: string,
  person: string | { id: string },
  overrides?: Partial<{ kind: "ACTOR" | "DIRECTOR" | "WRITER"; position: number; character: string | null }>,
) {
  const prisma = getTestPrisma();
  const source = typeof person === "string" ? await createTestPersonSource(person) : person;
  const kind = overrides?.kind ?? "ACTOR";
  const position =
    overrides?.position ?? (await prisma.mediaItemCredit.count({ where: { mediaItemId, kind } }));
  await prisma.mediaItem.update({ where: { id: mediaItemId }, data: { creditsSyncedAt: new Date() } });
  return prisma.mediaItemCredit.create({
    data: { mediaItemId, kind, position, personSourceId: source.id, character: overrides?.character ?? null },
  });
}

/** Credit a person on a whole show of a library (`SeriesCast` + `SeriesCredit`). */
export async function createTestSeriesCredit(
  libraryId: string,
  show: { showRatingKey: string; seriesKey: string },
  person: string | { id: string },
  overrides?: Partial<{ kind: "ACTOR" | "DIRECTOR" | "WRITER"; position: number; character: string | null }>,
) {
  const prisma = getTestPrisma();
  const source = typeof person === "string" ? await createTestPersonSource(person) : person;
  const cast = await prisma.seriesCast.upsert({
    where: { libraryId_showRatingKey: { libraryId, showRatingKey: show.showRatingKey } },
    create: { libraryId, showRatingKey: show.showRatingKey, seriesKey: show.seriesKey },
    update: { seriesKey: show.seriesKey },
  });
  const kind = overrides?.kind ?? "ACTOR";
  const position =
    overrides?.position ?? (await prisma.seriesCredit.count({ where: { seriesCastId: cast.id, kind } }));
  return prisma.seriesCredit.create({
    data: { seriesCastId: cast.id, kind, position, personSourceId: source.id, character: overrides?.character ?? null },
  });
}

export async function createTestMediaStream(
  mediaItemId: string,
  overrides: Partial<{
    streamType: number;
    index: number;
    codec: string;
    profile: string;
    bitrate: number;
    isDefault: boolean;
    displayTitle: string;
    extendedDisplayTitle: string;
    language: string;
    languageCode: string;
    width: number;
    height: number;
    frameRate: number;
    scanType: string;
    colorPrimaries: string;
    colorRange: string;
    chromaSubsampling: string;
    bitDepth: number;
    videoRangeType: string;
    channels: number;
    samplingRate: number;
    audioChannelLayout: string;
    forced: boolean;
  }> = {},
) {
  const prisma = getTestPrisma();
  return prisma.mediaStream.create({
    data: {
      mediaItemId,
      streamType: overrides.streamType ?? 1,
      ...overrides,
    },
  });
}

export async function createTestRuleMatch(
  ruleSetId: string,
  mediaItemId: string,
  itemData: Record<string, unknown> = {},
) {
  const prisma = getTestPrisma();
  // `copyIds` mirrors `itemData.copies`, as detection writes it.
  const copyIds = Array.isArray(itemData.copies)
    ? (itemData.copies as Array<{ id?: unknown } | null>)
        .map((c) => c?.id)
        .filter((id): id is string => typeof id === "string")
    : [];
  return prisma.ruleMatch.create({
    data: {
      ruleSetId,
      mediaItemId,
      itemData: itemData as object,
      copyIds,
      detectedAt: new Date(),
    },
  });
}

export async function createTestLogEntry(
  overrides?: Partial<{
    level: "DEBUG" | "INFO" | "WARN" | "ERROR";
    category: "BACKEND" | "API" | "DB";
    source: string;
    message: string;
  }>
) {
  const prisma = getTestPrisma();
  return prisma.logEntry.create({
    data: {
      level: overrides?.level ?? "INFO",
      category: overrides?.category ?? "BACKEND",
      source: overrides?.source ?? "test",
      message: overrides?.message ?? "test log message",
    },
  });
}

/**
 * An API key row plus the plaintext key the tests authenticate with. Scopes go
 * through `normalizeScopes` exactly as the create route stores them.
 */
export async function createTestApiKey(
  userId: string,
  overrides?: Partial<{
    name: string;
    scopes: ApiScope[];
    expiresAt: Date | null;
  }>
) {
  const prisma = getTestPrisma();
  const { key, prefix, keyHash } = await generateApiKey();
  const row = await prisma.apiKey.create({
    data: {
      userId,
      name: overrides?.name ?? `Test key ${unique()}`,
      prefix,
      keyHash,
      scopes: normalizeScopes(overrides?.scopes ?? ["media:read"]),
      expiresAt: overrides?.expiresAt ?? null,
    },
  });
  return { key, row };
}
