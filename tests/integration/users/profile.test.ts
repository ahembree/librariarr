import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import { cleanDatabase, disconnectTestDb, getTestPrisma } from "../../setup/test-db";
import { setMockSession, clearMockSession } from "../../setup/mock-session";
import {
  callRoute,
  expectJson,
  createTestUser,
  createTestServer,
  createTestLibrary,
  createTestMediaItem,
} from "../../setup/test-helpers";

vi.mock("@/lib/db", async () => {
  const { getTestPrisma } = await import("../../setup/test-db");
  return { prisma: getTestPrisma() };
});
vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  apiLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  dbLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { GET } from "@/app/api/users/profile/route";
import { loadUserProfile } from "@/lib/media/user-profile";

interface Top {
  mediaItemId: string;
  title: string;
  year: number | null;
  plays: number;
  items: number;
  lastPlayedAt: string | null;
  seriesKey: string | null;
}
interface ProfileBody {
  profile: {
    username: string;
    servers: Array<{ id: string; name: string; type: string; plays: number; firstPlayedAt: string | null; lastPlayedAt: string | null }>;
    totals: {
      plays: number;
      completedPlays: number;
      items: number;
      movies: number;
      episodes: number;
      shows: number;
      tracks: number;
      artists: number;
      watchTimeMs: number;
      firstPlayedAt: string | null;
      lastPlayedAt: string | null;
    };
    playsByType: { MOVIE: number; SERIES: number; MUSIC: number };
    range: string;
    since: string | null;
    activity: { unit: string; buckets: Array<{ start: string; plays: number }> };
    topMovies: Top[];
    topShows: Top[];
    topArtists: Top[];
    platforms: Array<{ name: string; plays: number }>;
    devices: Array<{ name: string; plays: number }>;
    streams: { directPlay: number; directStream: number; transcode: number; unknown: number };
  };
}

function url(params: Record<string, string>) {
  return `http://localhost/api/users/profile?${new URLSearchParams(params)}`;
}

const prisma = getTestPrisma();

async function play(
  mediaItemId: string,
  mediaServerId: string,
  serverUsername: string,
  watchedAt: Date,
  extra: Partial<{
    deviceName: string;
    platform: string;
    watched: boolean;
    durationMs: number;
    isTranscode: boolean;
    videoDecision: string;
    audioDecision: string;
    source: string;
  }> = {},
) {
  return prisma.watchHistory.create({ data: { mediaItemId, mediaServerId, serverUsername, watchedAt, ...extra } });
}

/** Two servers; alice plays movies, a show and music on the first, one movie on the second. */
async function fixture() {
  const user = await createTestUser();
  const serverA = await createTestServer(user.id, { name: "Server A" });
  const serverB = await createTestServer(user.id, { name: "Server B", type: "JELLYFIN", machineId: "machine-b" });
  const moviesA = await createTestLibrary(serverA.id, { type: "MOVIE" });
  const showsA = await createTestLibrary(serverA.id, { type: "SERIES", key: "2" });
  const musicA = await createTestLibrary(serverA.id, { type: "MUSIC", key: "3" });
  const moviesB = await createTestLibrary(serverB.id, { type: "MOVIE" });

  const movie1 = await createTestMediaItem(moviesA.id, { type: "MOVIE", title: "Movie 1", year: 2001, duration: 6_000_000 });
  const movie2 = await createTestMediaItem(moviesA.id, { type: "MOVIE", title: "Movie 2", year: 2002, duration: 5_000_000 });
  // The same film as Movie 1 on the other server: one title, two copies.
  const movie1OnB = await createTestMediaItem(moviesB.id, { type: "MOVIE", title: "Movie 1", year: 2001, duration: 6_000_000 });
  await prisma.mediaItem.updateMany({ where: { id: { in: [movie1.id, movie1OnB.id] } }, data: { dedupKey: "movie-1" } });

  const ep1 = await createTestMediaItem(showsA.id, { type: "SERIES", title: "Pilot", parentTitle: "Show 1", seriesKey: "tvdb:1", seasonNumber: 1, episodeNumber: 1, duration: 1_800_000 });
  const ep2 = await createTestMediaItem(showsA.id, { type: "SERIES", title: "Second", parentTitle: "Show 1", seriesKey: "tvdb:1", seasonNumber: 1, episodeNumber: 2, duration: 1_800_000 });
  // A different show with the same name: never merged with Show 1.
  const other = await createTestMediaItem(showsA.id, { type: "SERIES", title: "Pilot", parentTitle: "Show 1", seriesKey: "tvdb:2", seasonNumber: 1, episodeNumber: 1, duration: 1_800_000 });
  const track = await createTestMediaItem(musicA.id, { type: "MUSIC", title: "Track 1", parentTitle: "Artist 1", duration: 200_000 });
  const track2 = await createTestMediaItem(musicA.id, { type: "MUSIC", title: "Track 2", parentTitle: " artist 1 ", duration: 200_000 });

  return { user, serverA, serverB, movie1, movie2, movie1OnB, ep1, ep2, other, track, track2 };
}

const NOW = new Date("2026-06-15T12:00:00.000Z");

describe("GET /api/users/profile", () => {
  beforeEach(async () => {
    await cleanDatabase();
    clearMockSession();
  });

  afterAll(async () => {
    await disconnectTestDb();
  });

  it("returns 401 without a session", async () => {
    const res = await callRoute(GET, { url: url({ username: "alice" }) });
    expect(await expectJson(res, 401)).toEqual({ error: "Unauthorized" });
  });

  it("requires a username", async () => {
    const user = await createTestUser();
    setMockSession({ userId: user.id, isLoggedIn: true });
    const body = await expectJson<{ error: string }>(await callRoute(GET, { url: "http://localhost/api/users/profile" }), 400);
    expect(body.error).toContain("username");
  });

  it("refuses an over-long username", async () => {
    const user = await createTestUser();
    setMockSession({ userId: user.id, isLoggedIn: true });
    await expectJson(await callRoute(GET, { url: url({ username: "a".repeat(257) }) }), 400);
  });

  it("is a 404 for an account with no play on the admin's servers", async () => {
    const { user, serverA, movie1 } = await fixture();
    await play(movie1.id, serverA.id, "bob", new Date("2026-06-01T00:00:00Z"));
    setMockSession({ userId: user.id, isLoggedIn: true });
    expect(await expectJson(await callRoute(GET, { url: url({ username: "alice" }) }), 404)).toEqual({ error: "Not found" });
  });

  it("is a 404 for a server that is not the admin's, or one the user never played on", async () => {
    const { user, serverA, serverB, movie1 } = await fixture();
    await play(movie1.id, serverA.id, "alice", new Date("2026-06-01T00:00:00Z"));
    setMockSession({ userId: user.id, isLoggedIn: true });
    await expectJson(await callRoute(GET, { url: url({ username: "alice", serverId: "no-such-server" }) }), 404);
    await expectJson(await callRoute(GET, { url: url({ username: "alice", serverId: serverB.id }) }), 404);
  });

  it("counts only the plays inside a time range, keeping the account's servers and first play", async () => {
    const f = await fixture();
    const d = (iso: string) => new Date(iso);
    await play(f.movie1.id, f.serverA.id, "alice", d("2026-06-15T08:00:00Z"), { platform: "Android" }); // today
    await play(f.movie2.id, f.serverA.id, "alice", d("2026-06-09T00:00:00Z"), { platform: "Roku" }); // first day of 7d
    await play(f.ep1.id, f.serverA.id, "alice", d("2026-06-08T23:59:59Z")); // the day before
    await play(f.movie1OnB.id, f.serverB.id, "alice", d("2026-01-01T00:00:00Z"));

    const p = (await loadUserProfile({ userId: f.user.id, username: "alice", range: "7d", now: NOW }))!;
    expect(p.range).toBe("7d");
    expect(p.since?.toISOString()).toBe("2026-06-09T00:00:00.000Z");
    expect(p.totals).toMatchObject({ plays: 2, items: 2, movies: 2, episodes: 0, shows: 0 });
    // The account's whole tenure, whatever the range.
    expect(p.totals.firstPlayedAt?.toISOString()).toBe("2026-01-01T00:00:00.000Z");
    // Every server it played on stays in the switch, counting the range's plays.
    expect(p.servers.map((s) => [s.name, s.plays])).toEqual([["Server A", 2], ["Server B", 0]]);
    expect(p.topShows).toEqual([]);
    expect(p.platforms.map((x) => x.name)).toEqual(["Android", "Roku"]);
    expect(p.activity.unit).toBe("day");
    expect(p.activity.buckets).toHaveLength(7);
    expect(p.activity.buckets[0]).toMatchObject({ start: "2026-06-09", plays: 1 });
    expect(p.activity.buckets.at(-1)).toMatchObject({ start: "2026-06-15", plays: 1 });

    // A server with no play in the range answers an empty profile, not a 404.
    const onB = (await loadUserProfile({ userId: f.user.id, username: "alice", serverId: f.serverB.id, range: "7d", now: NOW }))!;
    expect(onB.totals.plays).toBe(0);
    expect(onB.activity.buckets.every((b) => b.plays === 0)).toBe(true);
  });

  it("refuses an unknown range", async () => {
    const { user, serverA, movie1 } = await fixture();
    await play(movie1.id, serverA.id, "alice", new Date("2026-06-01T00:00:00Z"));
    setMockSession({ userId: user.id, isLoggedIn: true });
    const body = await expectJson<{ error: string }>(await callRoute(GET, { url: url({ username: "alice", range: "2w" }) }), 400);
    expect(body.error).toContain("range");
    const ok = await expectJson<ProfileBody>(await callRoute(GET, { url: url({ username: "alice", range: "30d" }) }), 200);
    expect(ok.profile.range).toBe("30d");
  });

  it("ignores a placeholder play date as the first play, still counting the play", async () => {
    const { user, serverA, movie1, movie2 } = await fixture();
    await play(movie1.id, serverA.id, "alice", new Date("1970-01-01T00:00:00Z"));
    await play(movie2.id, serverA.id, "alice", new Date("2026-03-10T20:00:00Z"));
    const p = (await loadUserProfile({ userId: user.id, username: "alice", now: NOW }))!;
    expect(p.totals.plays).toBe(2);
    expect(p.totals.firstPlayedAt?.toISOString()).toBe("2026-03-10T20:00:00.000Z");
    // All Time spans from March, not from 1970: weekly, a few points.
    expect(p.activity.unit).toBe("week");
    expect(p.activity.buckets[0].start).toBe("2026-03-09");
    expect(p.activity.buckets.reduce((sum, b) => sum + b.plays, 0)).toBe(1);
  });

  it("starts a weekly range at the start of the week holding its first day", async () => {
    const { user, serverA, serverB, movie1, movie1OnB } = await fixture();
    // NOW is Mon 2026-06-15. 90 days back is Wed 2026-03-18; its week starts Mon 2026-03-16.
    await play(movie1.id, serverA.id, "alice", new Date("2026-03-16T10:00:00Z"));
    await play(movie1.id, serverA.id, "alice", new Date("2026-03-15T23:00:00Z")); // the Sunday before
    await play(movie1OnB.id, serverB.id, "alice", new Date("2026-06-01T10:00:00Z"));
    const p = (await loadUserProfile({ userId: user.id, username: "alice", serverId: serverA.id, range: "90d", now: NOW }))!;
    expect(p.since?.toISOString()).toBe("2026-03-16T00:00:00.000Z");
    expect(p.serverId).toBe(serverA.id);
    expect(p.totals.plays).toBe(1);
    expect(p.activity.unit).toBe("week");
    expect(p.activity.buckets[0]).toMatchObject({ start: "2026-03-16", plays: 1 });
  });

  it("names a show whose episode carries no show title as the other pages do", async () => {
    const { user, serverA, ep1 } = await fixture();
    await prisma.mediaItem.update({ where: { id: ep1.id }, data: { parentTitle: null } });
    await play(ep1.id, serverA.id, "alice", new Date("2026-06-01T00:00:00Z"));
    const profile = await loadUserProfile({ userId: user.id, username: "alice", now: NOW });
    // seriesTitleOf: no parentTitle → the episode's own title.
    expect(profile!.topShows.map((s) => s.title)).toEqual(["Pilot"]);
  });

  it("matches the account name exactly", async () => {
    const { user, serverA, movie1 } = await fixture();
    await play(movie1.id, serverA.id, "Alice", new Date("2026-06-01T00:00:00Z"));
    setMockSession({ userId: user.id, isLoggedIn: true });
    await expectJson(await callRoute(GET, { url: url({ username: "alice" }) }), 404);
  });

  it("answers the profile over every server, and over one when asked", async () => {
    const f = await fixture();
    const d = (iso: string) => new Date(iso);
    await play(f.movie1.id, f.serverA.id, "alice", d("2026-01-10T20:00:00Z"), { platform: "Android", deviceName: "Phone" });
    await play(f.movie1.id, f.serverA.id, "alice", d("2026-05-10T20:00:00Z"), { platform: "Android", deviceName: "Phone" });
    await play(f.movie1OnB.id, f.serverB.id, "alice", d("2026-06-01T20:00:00Z"), { platform: "Roku", deviceName: "Living Room" });
    // An abandoned Tracearr play: counted as a play, not as completed; its own watch time counts.
    await play(f.movie2.id, f.serverA.id, "alice", d("2026-06-02T20:00:00Z"), {
      source: "TRACEARR", watched: false, durationMs: 60_000, isTranscode: true, videoDecision: "transcode",
    });
    await play(f.ep1.id, f.serverA.id, "alice", d("2026-06-03T20:00:00Z"), { source: "TRACEARR", watched: true, durationMs: 1_700_000, videoDecision: "copy" });
    await play(f.ep2.id, f.serverA.id, "alice", d("2026-06-04T20:00:00Z"), { platform: "Android", deviceName: "Phone" });
    await play(f.ep1.id, f.serverA.id, "alice", d("2026-06-05T20:00:00Z"));
    await play(f.other.id, f.serverA.id, "alice", d("2026-06-06T20:00:00Z"), { source: "TRACEARR", watched: true, videoDecision: "directplay", isTranscode: false });
    await play(f.track.id, f.serverA.id, "alice", d("2026-06-07T20:00:00Z"));
    await play(f.track2.id, f.serverA.id, "alice", d("2026-06-08T20:00:00Z"));
    // Another viewer: never counted.
    await play(f.movie2.id, f.serverA.id, "bob", d("2026-06-09T20:00:00Z"));
    // Older than the activity window: counted in totals only.
    await play(f.movie2.id, f.serverA.id, "alice", d("2024-01-01T00:00:00Z"));

    const profile = await loadUserProfile({ userId: f.user.id, username: "alice", now: NOW });
    expect(profile).not.toBeNull();
    const p = profile!;

    expect(p.servers.map((s) => [s.name, s.plays])).toEqual([["Server A", 10], ["Server B", 1]]);
    expect(p.totals).toMatchObject({
      plays: 11,
      completedPlays: 10,
      // Movie 1 (two copies), Movie 2, two episodes of Show 1, the other show's pilot, two tracks.
      items: 7,
      movies: 2,
      episodes: 3,
      shows: 2,
      tracks: 2,
      // " artist 1 " and "Artist 1" are one artist.
      artists: 1,
    });
    // Native completed plays count their runtime; Tracearr plays their own watch time.
    expect(p.totals.watchTimeMs).toBe(
      3 * 6_000_000 + 60_000 + 1_700_000 + 1_800_000 + 1_800_000 + 1_800_000 + 2 * 200_000 + 5_000_000,
    );
    expect(p.totals.firstPlayedAt?.toISOString()).toBe("2024-01-01T00:00:00.000Z");
    expect(p.totals.lastPlayedAt?.toISOString()).toBe("2026-06-08T20:00:00.000Z");
    expect(p.playsByType).toEqual({ MOVIE: 5, SERIES: 4, MUSIC: 2 });

    expect(p.range).toBe("all");
    expect(p.since).toBeNull();
    // All time runs from the first play (2024-01) to now's month, monthly past a year.
    const monthly = p.activity.buckets;
    expect(p.activity.unit).toBe("month");
    expect(monthly[0]).toMatchObject({ start: "2024-01-01", plays: 1 });
    expect(monthly).toHaveLength(30);
    expect(monthly.at(-1)).toMatchObject({ start: "2026-06-01", plays: 8 });
    expect(monthly.find((m) => m.start === "2026-05-01")).toMatchObject({ start: "2026-05-01", plays: 1 });
    expect(monthly.find((m) => m.start === "2026-01-01")).toMatchObject({ start: "2026-01-01", plays: 1 });
    // Every play is on the line, and each point splits its plays per type.
    expect(monthly.reduce((sum, m) => sum + m.plays, 0)).toBe(11);
    expect(monthly.at(-1)?.byType).toEqual({ MOVIE: 2, SERIES: 4, MUSIC: 2 });
    expect(monthly[0].byType).toEqual({ MOVIE: 1, SERIES: 0, MUSIC: 0 });
    expect(p.serverId).toBeNull();

    // Movie 1's two copies are one title; the most recently played copy is the one linked.
    expect(p.topMovies.map((m) => [m.title, m.plays, m.mediaItemId])).toEqual([
      ["Movie 1", 3, f.movie1OnB.id],
      ["Movie 2", 2, f.movie2.id],
    ]);
    expect(p.topMovies[0].year).toBe(2001);
    // Shows by seriesKey: two shows of one name stay two.
    expect(p.topShows.map((s) => [s.seriesKey, s.plays, s.items])).toEqual([
      ["tvdb:1", 3, 2],
      ["tvdb:2", 1, 1],
    ]);
    expect(p.topShows[0].title).toBe("Show 1");
    expect(p.topShows[0].mediaItemId).toBe(f.ep1.id);
    expect(p.topArtists.map((a) => [a.plays, a.items, a.mediaItemId])).toEqual([[2, 2, f.track2.id]]);

    expect(p.platforms).toEqual([{ name: "Android", plays: 3 }, { name: "Roku", plays: 1 }]);
    expect(p.devices).toEqual([{ name: "Phone", plays: 3 }, { name: "Living Room", plays: 1 }]);
    expect(p.streams).toEqual({ directPlay: 1, directStream: 1, transcode: 1, unknown: 8 });

    // One server: its figures alone, every server still listed for the switch.
    setMockSession({ userId: f.user.id, isLoggedIn: true });
    const one = await expectJson<ProfileBody>(await callRoute(GET, { url: url({ username: "alice", serverId: f.serverB.id }) }), 200);
    expect(one.profile.servers.map((s) => s.name)).toEqual(["Server A", "Server B"]);
    expect(one.profile.totals).toMatchObject({ plays: 1, items: 1, movies: 1 });
    expect(one.profile.totals.lastPlayedAt).toBe("2026-06-01T20:00:00.000Z");
    expect(one.profile.topMovies.map((m) => m.mediaItemId)).toEqual([f.movie1OnB.id]);
    expect(one.profile.platforms).toEqual([{ name: "Roku", plays: 1 }]);
  });
});
