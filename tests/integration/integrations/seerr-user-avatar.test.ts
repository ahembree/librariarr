import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import sharp from "sharp";
import { cleanDatabase, disconnectTestDb } from "../../setup/test-db";
import { setMockSession, clearMockSession } from "../../setup/mock-session";
import { callRouteWithParams, expectJson, createTestUser, createTestSeerrInstance } from "../../setup/test-helpers";

vi.mock("@/lib/db", async () => {
  const { getTestPrisma } = await import("../../setup/test-db");
  return { prisma: getTestPrisma() };
});

vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  apiLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  dbLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

// What each instance (keyed by its configured URL) reports as alice's avatar.
const avatars = vi.hoisted(() => new Map<string, string | undefined>());
const walks = vi.hoisted(() => ({ count: 0 }));

vi.mock("@/lib/seerr/seerr-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/seerr/seerr-client")>()),
  SeerrClient: vi.fn().mockImplementation(function (url: string) {
    return {
      getRequests: vi.fn().mockImplementation(async () => (walks.count++, {
        pageInfo: { page: 1, pages: 1, results: 1 },
        results: [
          {
            id: 1,
            type: "movie",
            status: 2,
            media: { id: 1, tmdbId: 603, tvdbId: null, status: 5, status4k: 1, createdAt: "2024-01-01T00:00:00Z", updatedAt: "2024-01-01T00:00:00Z" },
            createdAt: "2024-01-01T00:00:00Z",
            updatedAt: "2024-01-01T00:00:00Z",
            requestedBy: { id: 1, email: "alice@example.com", username: "alice", plexUsername: "alice", avatar: avatars.get(url) },
            modifiedBy: null,
            is4k: false,
            serverId: 0,
            profileId: 0,
            rootFolder: "/",
          },
        ],
      })),
    };
  }),
}));

import { GET } from "@/app/api/seerr/users/[userKey]/avatar/route";
import { appCache } from "@/lib/cache/memory-cache";
import { invalidateSeerrCaches } from "@/lib/seerr/request-stats";

let PNG: Buffer;
let seerr: http.Server;
let other: http.Server;
let seerrUrl: string;
let otherUrl: string;
const seerrHits: string[] = [];
const otherHits: string[] = [];
const SVG = Buffer.from('<?xml version="1.0"?><!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]><svg xmlns="http://www.w3.org/2000/svg">&e;</svg>');

beforeAll(async () => {
  PNG = await sharp({ create: { width: 64, height: 64, channels: 3, background: "#c04080" } }).png().toBuffer();
  // Stands in for a Seerr instance on an internal address.
  seerr = http.createServer((req, res) => {
    seerrHits.push(req.url ?? "");
    if (req.headers["x-api-key"]) {
      res.writeHead(500);
      return res.end();
    }
    if (req.url === "/avatarproxy/alice") {
      res.writeHead(200, { "Content-Type": "image/png" });
      return res.end(PNG);
    }
    if (req.url === "/avatarproxy/svg") {
      res.writeHead(200, { "Content-Type": "image/png" });
      return res.end(SVG);
    }
    if (req.url === "/avatarproxy/elsewhere") {
      res.writeHead(302, { Location: `${otherUrl}/secret.png` });
      return res.end();
    }
    res.writeHead(404);
    res.end();
  });
  // Another internal host the avatar must never reach.
  other = http.createServer((req, res) => {
    otherHits.push(req.url ?? "");
    res.writeHead(200, { "Content-Type": "image/png" });
    res.end(PNG);
  });
  await new Promise<void>((r) => seerr.listen(0, "127.0.0.1", r));
  await new Promise<void>((r) => other.listen(0, "127.0.0.1", r));
  seerrUrl = `http://127.0.0.1:${(seerr.address() as AddressInfo).port}`;
  otherUrl = `http://127.0.0.1:${(other.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((r) => seerr.close(r));
  await new Promise((r) => other.close(r));
  await disconnectTestDb();
});

async function setup(avatar: string | undefined, instance: { enabled?: boolean; externalUrl?: string } = {}) {
  const user = await createTestUser();
  setMockSession({ userId: user.id, isLoggedIn: true });
  avatars.set(seerrUrl, avatar);
  await createTestSeerrInstance(user.id, { url: seerrUrl, apiKey: "seerr-key", ...instance });
}

const get = (userKey = "alice") => callRouteWithParams(GET, { userKey }, { url: `/api/seerr/users/${userKey}/avatar` });

describe("GET /api/seerr/users/[userKey]/avatar", () => {
  beforeEach(async () => {
    await cleanDatabase();
    clearMockSession();
    appCache.clear();
    avatars.clear();
    seerrHits.length = 0;
    otherHits.length = 0;
    walks.count = 0;
  });

  it("returns 401 without a session", async () => {
    const res = await get();
    await expectJson(res, 401);
  });

  it("serves an avatar from a Seerr instance on an internal address as WebP, without its API key", async () => {
    await setup("/avatarproxy/alice");
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/webp");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    const body = Buffer.from(await res.arrayBuffer());
    expect(body.subarray(8, 12).toString("latin1")).toBe("WEBP");
    expect(seerrHits).toEqual(["/avatarproxy/alice"]);
  });

  it("fetches a URL on the instance's External URL from its configured URL", async () => {
    await setup("https://requests.example.com/avatarproxy/alice", { externalUrl: "https://requests.example.com" });
    expect((await get()).status).toBe(200);
    expect(seerrHits).toEqual(["/avatarproxy/alice"]);
  });

  it("caches the avatar", async () => {
    await setup("/avatarproxy/alice");
    await get();
    await get();
    expect(seerrHits).toEqual(["/avatarproxy/alice"]);
  });

  it("refuses an avatar on another internal host without connecting to it", async () => {
    await setup(`${otherUrl}/secret.png`);
    await expectJson(await get(), 404);
    expect(otherHits).toEqual([]);
  });

  it("refuses a redirect from the instance to another internal host", async () => {
    await setup("/avatarproxy/elsewhere");
    await expectJson(await get(), 404);
    expect(seerrHits).toEqual(["/avatarproxy/elsewhere"]);
    expect(otherHits).toEqual([]);
  });

  it("refuses a path that climbs out of the instance", async () => {
    await setup("/avatarproxy/%2e%2e/%2e%2e/admin");
    await expectJson(await get(), 404);
    expect(seerrHits).toEqual([]);
  });

  it("refuses an SVG served as PNG", async () => {
    await setup("/avatarproxy/svg");
    await expectJson(await get(), 404);
  });

  it("answers 404 for an unknown user, a user without an avatar, and a disabled instance", async () => {
    await setup(undefined);
    await expectJson(await get(), 404);
    await expectJson(await get("nobody"), 404);
    expect(seerrHits).toEqual([]);

    await cleanDatabase();
    appCache.clear();
    await setup("/avatarproxy/alice", { enabled: false });
    await expectJson(await get(), 404);
    expect(seerrHits).toEqual([]);
  });

  it("does not walk Seerr again for an avatar once the stats recorded where it comes from", async () => {
    await setup("/avatarproxy/alice");
    expect((await get()).status).toBe(200);
    expect(walks.count).toBe(1);
    // The stats' own 60 s cache and the avatar's have both gone.
    appCache.invalidate("seerr-request-stats");
    appCache.invalidatePrefix("seerr-avatar:");
    expect((await get()).status).toBe(200);
    expect(walks.count).toBe(1);
  });

  it("drops cached avatars when Seerr instances change", async () => {
    await setup("/avatarproxy/alice");
    await get();
    invalidateSeerrCaches();
    await get();
    expect(seerrHits).toEqual(["/avatarproxy/alice", "/avatarproxy/alice"]);
  });
});
