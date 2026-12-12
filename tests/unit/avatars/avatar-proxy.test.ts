import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import sharp from "sharp";

const dnsAnswers = vi.hoisted(() => new Map<string, { address: string; family: number }[]>());
const warn = vi.hoisted(() => vi.fn());

vi.mock("@/lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() } }));

vi.mock("node:dns", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:dns")>();
  const lookup = (
    hostname: string,
    options: unknown,
    callback: (err: Error | null, addresses: { address: string; family: number }[]) => void,
  ) => {
    const answer = dnsAnswers.get(hostname);
    if (answer) return callback(null, answer);
    return (actual.lookup as unknown as (h: string, o: unknown, c: unknown) => void)(hostname, options, callback);
  };
  return { ...actual, default: { ...actual, lookup }, lookup };
});

import {
  isBlockedAddress,
  publicOnlyLookup,
  resolveAvatarSource,
  isAllowedAvatarHostUrl,
  sniffRasterImage,
  toAvatarWebp,
  fetchAvatar,
  AVATAR_MAX_BYTES,
  AVATAR_MAX_REDIRECTS,
  AVATAR_SIZE,
} from "@/lib/avatars/avatar-proxy";

const SVG = Buffer.from('<?xml version="1.0"?><!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]><svg xmlns="http://www.w3.org/2000/svg">&e;</svg>');
let PNG: Buffer;

beforeAll(async () => {
  PNG = await sharp({ create: { width: 300, height: 200, channels: 3, background: "#4080c0" } }).png().toBuffer();
});

describe("isBlockedAddress", () => {
  it.each([
    "127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.10", "169.254.169.254", "100.64.0.1", "0.0.0.0",
    "224.0.0.1", "255.255.255.255", "192.0.2.1", "::1", "::", "fe80::1", "fd00::1", "::ffff:127.0.0.1",
    "::ffff:7f00:1", "64:ff9b::a00:1", "2002:a00:1::", "ff02::1", "not-an-ip", "",
  ])("blocks %s", (address) => {
    expect(isBlockedAddress(address)).toBe(true);
  });

  it.each(["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"])("allows the public address %s", (address) => {
    expect(isBlockedAddress(address)).toBe(false);
  });
});

describe("publicOnlyLookup", () => {
  const lookup = (host: string, all: boolean) =>
    new Promise<{ err: NodeJS.ErrnoException | null; address: unknown }>((resolve) =>
      publicOnlyLookup(host, { all }, (err, address) => resolve({ err, address })),
    );

  it("refuses a name that resolves to a private address", async () => {
    dnsAnswers.set("plex.tv", [{ address: "127.0.0.1", family: 4 }]);
    const { err } = await lookup("plex.tv", false);
    expect(err?.code).toBe("EAVATARBLOCKED");
  });

  it("refuses a name when any one of its addresses is private", async () => {
    dnsAnswers.set("plex.tv", [{ address: "8.8.8.8", family: 4 }, { address: "10.0.0.1", family: 4 }]);
    const { err } = await lookup("plex.tv", true);
    expect(err?.code).toBe("EAVATARBLOCKED");
  });

  it("answers in the form asked for when every address is public", async () => {
    dnsAnswers.set("plex.tv", [{ address: "8.8.8.8", family: 4 }]);
    expect(await lookup("plex.tv", false)).toEqual({ err: null, address: "8.8.8.8" });
    expect(await lookup("plex.tv", true)).toEqual({ err: null, address: [{ address: "8.8.8.8", family: 4 }] });
  });
});

describe("isAllowedAvatarHostUrl", () => {
  // A Plex account's thumb redirects: an uploaded picture to Plex's image CDN,
  // an account without one through Gravatar to Gravatar's image CDN. Every hop
  // must be allowed, or the picture is refused at the redirect.
  it.each([
    ["an uploaded Plex picture", ["https://plex.tv/users/0123456789abcdef/avatar?c=1", "https://assets.plex.tv/avatars/0123456789abcdef.jpg?c=1"]],
    [
      "a Plex account without a picture",
      [
        "https://plex.tv/users/fedcba9876543210/avatar?c=1",
        "https://secure.gravatar.com/avatar/fedcba9876543210?d=https%3A%2F%2Fplex.tv%2Favatars%2FEB9F9F%2F30%2F3",
        "https://i0.wp.com/plex.tv/avatars/EB9F9F/30/3/80?ssl=1",
      ],
    ],
  ])("allows every hop of %s", (_label, hops) => {
    for (const hop of hops) expect(isAllowedAvatarHostUrl(new URL(hop))).toBe(true);
  });

  it("refuses other Plex sub-domains", () => {
    expect(isAllowedAvatarHostUrl(new URL("https://evil.plex.tv/avatars/x.jpg"))).toBe(false);
    expect(isAllowedAvatarHostUrl(new URL("https://assets.plex.tv.evil.example/avatars/x.jpg"))).toBe(false);
  });
});

describe("resolveAvatarSource", () => {
  const internal = { url: "http://192.168.1.20:5055/", externalUrl: "https://requests.example.com" };

  it("fetches a path from the instance's configured (internal) URL, pinned to it", () => {
    const source = resolveAvatarSource("/avatarproxy/abc?v=1", internal);
    expect(source?.url.href).toBe("http://192.168.1.20:5055/avatarproxy/abc?v=1");
    expect(source?.pinnedOrigin).toBe("http://192.168.1.20:5055");
  });

  it("keeps a configured base path", () => {
    const source = resolveAvatarSource("/avatarproxy/abc", { url: "http://seerr.local/seerr" });
    expect(source?.url.href).toBe("http://seerr.local/seerr/avatarproxy/abc");
  });

  it("maps a URL on the instance's own or external origin onto the configured URL", () => {
    expect(resolveAvatarSource("https://requests.example.com/avatarproxy/x", internal)?.url.href).toBe(
      "http://192.168.1.20:5055/avatarproxy/x",
    );
    expect(resolveAvatarSource("http://192.168.1.20:5055/avatarproxy/x", internal)?.url.href).toBe(
      "http://192.168.1.20:5055/avatarproxy/x",
    );
    expect(
      resolveAvatarSource("https://example.com/seerr/avatarproxy/x", { url: "http://seerr:5055", externalUrl: "https://example.com/seerr" })
        ?.url.href,
    ).toBe("http://seerr:5055/avatarproxy/x");
  });

  it("accepts an allowlisted avatar host over https, unpinned", () => {
    const source = resolveAvatarSource("https://plex.tv/users/abc/avatar?c=1", internal);
    expect(source?.url.href).toBe("https://plex.tv/users/abc/avatar?c=1");
    expect(source?.pinnedOrigin).toBeNull();
    expect(resolveAvatarSource("https://www.gravatar.com/avatar/abc", internal)).not.toBeNull();
    // Gravatar serves a missing picture's default through its image CDN.
    expect(resolveAvatarSource("https://i0.wp.com/plex.tv/avatars/EB9F9F/30/3/80?ssl=1", internal)).not.toBeNull();
    // plex.tv redirects an uploaded picture to its image CDN.
    expect(resolveAvatarSource("https://assets.plex.tv/avatars/0123456789abcdef.jpg?c=1", internal)).not.toBeNull();
  });

  it.each([
    ["a protocol-relative path", "//evil.example/x.png"],
    ["a dot segment", "/../admin"],
    ["an encoded dot segment", "/avatarproxy/%2e%2e/%2E%2E/x"],
    ["an encoded slash", "/..%2f..%2fadmin/logo.png"],
    ["an encoded backslash", "/avatarproxy%5C..%5Cadmin"],
    ["a dot segment on the instance's own URL", "http://192.168.1.20:5055/a/%2e%2e/x"],
    ["a backslash", "/\\evil.example/x"],
    ["a control character", "/avatar\nproxy"],
    ["another internal host", "http://192.168.1.21:5055/avatarproxy/x"],
    ["the instance's host on another port", "http://192.168.1.20:8080/x"],
    ["cloud metadata", "http://169.254.169.254/latest/meta-data/"],
    ["an allowlisted host over http", "http://plex.tv/users/abc/avatar"],
    ["an allowlisted host on another port", "https://plex.tv:8443/users/abc/avatar"],
    ["an allowlisted host with user info", "https://user:pass@plex.tv/users/abc/avatar"],
    ["a look-alike host", "https://plex.tv.evil.example/avatar"],
    ["a sub-domain of an allowlisted host", "https://evil.plex.tv/avatar"],
    ["an unknown host", "https://evil.example/avatar.png"],
    ["a data URL", "data:image/png;base64,AAAA"],
    ["a file URL", "file:///etc/passwd"],
    ["a relative path without a slash", "avatar.png"],
    ["nothing", ""],
  ])("refuses %s", (_label, avatar) => {
    expect(resolveAvatarSource(avatar, internal)).toBeNull();
  });

  it("refuses everything when the instance URL is not http(s)", () => {
    expect(resolveAvatarSource("/avatarproxy/x", { url: "file:///tmp" })).toBeNull();
  });
});

describe("sniffRasterImage and toAvatarWebp", () => {
  it("recognises the four raster formats by their first bytes", async () => {
    expect(sniffRasterImage(PNG)).toBe("png");
    expect(sniffRasterImage(await sharp(PNG).jpeg().toBuffer())).toBe("jpeg");
    expect(sniffRasterImage(await sharp(PNG).gif().toBuffer())).toBe("gif");
    expect(sniffRasterImage(await sharp(PNG).webp().toBuffer())).toBe("webp");
  });

  it("refuses SVG, XML and HTML whatever they claim to be", () => {
    expect(sniffRasterImage(SVG)).toBeNull();
    expect(sniffRasterImage(Buffer.from("<html><body>hi</body></html>"))).toBeNull();
    expect(sniffRasterImage(Buffer.alloc(0))).toBeNull();
  });

  it("re-encodes a raster image as a small square WebP and never parses SVG", async () => {
    const out = await toAvatarWebp(PNG);
    expect(out && sniffRasterImage(out)).toBe("webp");
    const meta = await sharp(out!).metadata();
    expect([meta.width, meta.height]).toEqual([AVATAR_SIZE, AVATAR_SIZE]);
    expect(await toAvatarWebp(SVG)).toBeNull();
  });

  it("returns null for a truncated image", async () => {
    expect(await toAvatarWebp(PNG.subarray(0, 40))).toBeNull();
  });
});

describe("fetchAvatar", () => {
  let server: http.Server;
  let other: http.Server;
  let base: string;
  let otherBase: string;
  const hits: string[] = [];
  const otherHits: string[] = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      hits.push(req.url ?? "");
      switch (req.url) {
        case "/png":
          res.writeHead(200, { "Content-Type": "image/png" });
          return res.end(PNG);
        case "/svg-as-png":
          res.writeHead(200, { "Content-Type": "image/png" });
          return res.end(SVG);
        case "/huge":
          res.writeHead(200, { "Content-Type": "image/png" });
          res.write(PNG);
          return res.end(Buffer.alloc(AVATAR_MAX_BYTES));
        case "/same-origin-redirect":
          res.writeHead(302, { Location: "/png" });
          return res.end();
        case "/loop":
          res.writeHead(302, { Location: "/loop" });
          return res.end();
        case "/cross-origin-redirect":
          res.writeHead(302, { Location: `${otherBase}/png` });
          return res.end();
        case "/not-found":
          res.writeHead(404);
          return res.end();
        default:
          res.writeHead(500);
          return res.end();
      }
    });
    other = http.createServer((req, res) => {
      otherHits.push(req.url ?? "");
      res.writeHead(200, { "Content-Type": "image/png" });
      res.end(PNG);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    await new Promise<void>((r) => other.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    otherBase = `http://127.0.0.1:${(other.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise((r) => server.close(r));
    await new Promise((r) => other.close(r));
  });

  const pinned = (path: string) => resolveAvatarSource(path, { url: base })!;

  it("fetches a path from an internal Seerr instance and returns WebP", async () => {
    const out = await fetchAvatar(pinned("/png"));
    expect(out && sniffRasterImage(out)).toBe("webp");
  });

  it("logs why an avatar was not fetched, naming only the host", async () => {
    expect(await fetchAvatar(pinned("/not-found"))).toBeNull();
    expect(warn).toHaveBeenCalledWith("Avatar", `Avatar not fetched from ${new URL(base).host}: HTTP 404`);
    expect(await fetchAvatar(pinned("/cross-origin-redirect"))).toBeNull();
    expect(warn).toHaveBeenLastCalledWith("Avatar", expect.stringMatching(/redirect to http:\/\/127\.0\.0\.1:\d+ refused$/));
    expect(await fetchAvatar(pinned("/svg-as-png"))).toBeNull();
    expect(warn).toHaveBeenLastCalledWith("Avatar", expect.stringContaining("not a PNG, JPEG, GIF or WebP image"));
  });

  it("follows a redirect on the same origin", async () => {
    const out = await fetchAvatar(pinned("/same-origin-redirect"));
    expect(out && sniffRasterImage(out)).toBe("webp");
  });

  it("refuses a redirect off the instance's origin without following it", async () => {
    otherHits.length = 0;
    expect(await fetchAvatar(pinned("/cross-origin-redirect"))).toBeNull();
    expect(otherHits).toEqual([]);
  });

  it("stops after the redirect limit", async () => {
    hits.length = 0;
    expect(await fetchAvatar(pinned("/loop"))).toBeNull();
    expect(hits.length).toBe(AVATAR_MAX_REDIRECTS + 1);
  });

  it.each(["/svg-as-png", "/huge", "/not-found"])("returns null for %s", async (path) => {
    expect(await fetchAvatar(pinned(path))).toBeNull();
  });

  it("never connects to a private address for an unpinned (third-party) source", async () => {
    dnsAnswers.set("avatars.test", [{ address: "127.0.0.1", family: 4 }]);
    const port = (server.address() as AddressInfo).port;
    hits.length = 0;
    const out = await fetchAvatar({ url: new URL(`http://avatars.test:${port}/png`), pinnedOrigin: null });
    expect(out).toBeNull();
    expect(hits).toEqual([]);
  });
});
