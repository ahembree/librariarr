import http from "node:http";
import https from "node:https";
import dns from "node:dns";
import net from "node:net";
import sharp from "sharp";
import { stripTrailingSlashes } from "@/lib/url-normalize";
import { logger } from "@/lib/logger";

/**
 * Fetches a user's avatar on the server so the browser never loads a
 * third-party image: viewers' IP addresses are not sent to Plex or Gravatar,
 * and an avatar on an internal or plain-http address still shows. Used for
 * Seerr requesters (`src/lib/seerr/user-avatar.ts`), media-server users
 * (`src/lib/media-server/user-avatars.ts`) and the admin's Plex account.
 *
 * The avatar address comes from another system's data, so it is untrusted: a
 * misconfigured or compromised instance can return any URL. For a Seerr
 * avatar, two paths only:
 *
 * - **The Seerr instance itself** — a path, or a URL on the instance's own URL
 *   or External URL origin, is fetched from the instance's configured `url`
 *   (an internal address there is normal: the admin entered it). The fetch is
 *   pinned to exactly that origin, redirects included, and carries no API key.
 * - **An allowlisted avatar host** (`AVATAR_HOSTS`) over https on port 443 with
 *   no user info. Every address the host name resolves to, on every hop, must
 *   be public (`isBlockedAddress`), checked in the lookup the connection itself
 *   uses, so a name cannot pass the check and then connect somewhere internal.
 *
 * Anything else is refused. A response is accepted only when its first bytes
 * are PNG, JPEG, GIF or WebP — never SVG or anything XML, so no parser ever sees
 * markup — and it is re-encoded to a small WebP before it is served. Requests
 * are bounded (`AVATAR_TIMEOUT_MS`, `AVATAR_MAX_BYTES`, `AVATAR_MAX_REDIRECTS`)
 * and go out directly, never through an HTTP(S)_PROXY, so the address check is
 * the one that decides where the connection goes.
 */

/**
 * Hosts an absolute avatar URL, or a redirect from one, may name (exact match).
 * A Plex account's `thumb` is a plex.tv URL that redirects: a picture the user
 * uploaded is served from Plex's image CDN (plex.tv → assets.plex.tv), and an
 * account without one goes to Gravatar with a plex.tv default, which Gravatar
 * serves through its image CDN (`i0.wp.com`–`i3.wp.com`):
 * plex.tv → secure.gravatar.com → i0.wp.com.
 */
export const AVATAR_HOSTS: ReadonlySet<string> = new Set([
  "plex.tv",
  "assets.plex.tv",
  "gravatar.com",
  "www.gravatar.com",
  "secure.gravatar.com",
  "i0.wp.com",
  "i1.wp.com",
  "i2.wp.com",
  "i3.wp.com",
]);

export const AVATAR_TIMEOUT_MS = 5_000;
export const AVATAR_MAX_BYTES = 1024 * 1024;
export const AVATAR_MAX_REDIRECTS = 3;
/** Served avatars are this many pixels square. */
export const AVATAR_SIZE = 128;
const MAX_INPUT_PIXELS = 4096 * 4096;
const MAX_AVATAR_URL_LENGTH = 2048;

// Every address that is not a public unicast one.
const BLOCKED = new net.BlockList();
for (const [net4, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) {
  BLOCKED.addSubnet(net4, prefix, "ipv4");
}
for (const [net6, prefix] of [
  // IPv4-mapped addresses (::ffff:a.b.c.d) are checked against the IPv4 rules by
  // BlockList itself; a ::ffff:0:0/96 rule here would also match every IPv4 address.
  ["::", 128], ["::1", 128], ["64:ff9b::", 96], ["64:ff9b:1::", 48],
  ["100::", 64], ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["fc00::", 7],
  ["fe80::", 10], ["fec0::", 10], ["ff00::", 8],
] as const) {
  BLOCKED.addSubnet(net6, prefix, "ipv6");
}

/** True for any address that is not public unicast — and for anything that is not an IP address. */
export function isBlockedAddress(address: string): boolean {
  const family = net.isIP(address);
  try {
    if (family === 4) return BLOCKED.check(address, "ipv4");
    if (family === 6) return BLOCKED.check(address, "ipv6");
  } catch {
    return true;
  }
  return true;
}

/**
 * `dns.lookup` that fails when ANY address the name resolves to is blocked.
 * Passed to the request itself, so the address checked is the one connected to.
 */
export const publicOnlyLookup: net.LookupFunction = (hostname, options, callback) => {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, "", 0);
    if (addresses.length === 0 || addresses.some((a) => isBlockedAddress(a.address))) {
      const refused = Object.assign(new Error(`Refused to connect to ${hostname}: not a public address`), {
        code: "EAVATARBLOCKED",
      });
      return callback(refused, "", 0);
    }
    if (options.all) return (callback as (e: null, a: dns.LookupAddress[]) => void)(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
};

export interface AvatarSource {
  url: URL;
  /**
   * The Seerr origin the fetch is pinned to, or null for an allowlisted avatar
   * host (every hop then re-checked against the allowlist and the lookup guard).
   */
  pinnedOrigin: string | null;
}

/** A path segment that is `.` or `..` (literally or percent-encoded), or an encoded `/` or `\\`. */
function hasDotSegment(path: string): boolean {
  const pathOnly = path.split(/[?#]/, 1)[0];
  // An encoded slash or backslash hides a segment boundary from this check,
  // and a proxy in front of the instance may decode it.
  if (/%2f|%5c/i.test(pathOnly)) return true;
  return pathOnly.split("/").some((seg) => {
    const s = seg.toLowerCase().replace(/%2e/g, ".");
    return s === "." || s === "..";
  });
}

/**
 * A path that may be requested from a server the app already talks to: rooted,
 * not protocol-relative, no dot segments or encoded separators, no backslashes
 * or control characters. Such a path cannot leave the server it is joined to.
 */
export function isSafeServerPath(path: string): boolean {
  return (
    path.length <= MAX_AVATAR_URL_LENGTH &&
    path.startsWith("/") &&
    !path.startsWith("//") &&
    !/[\u0000-\u001f\u007f\\]/.test(path) &&
    !hasDotSegment(path)
  );
}

function parseHttpUrl(value: string | null | undefined): URL | null {
  if (!value) return null;
  try {
    const url = new URL(stripTrailingSlashes(value));
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

/** An https URL on an allowlisted host, default port, no user info. */
export function isAllowedAvatarHostUrl(url: URL): boolean {
  return (
    url.protocol === "https:" &&
    url.port === "" &&
    url.username === "" &&
    url.password === "" &&
    AVATAR_HOSTS.has(url.hostname)
  );
}

/**
 * Where to fetch a Seerr avatar from, or null when it may not be fetched.
 * `instance.url` is the server-facing address the app already calls;
 * `externalUrl` is only recognised, never fetched from.
 */
export function resolveAvatarSource(
  avatar: string | null | undefined,
  instance: { url: string; externalUrl?: string | null },
): AvatarSource | null {
  if (!avatar) return null;
  const value = avatar.trim();
  if (!value || value.length > MAX_AVATAR_URL_LENGTH) return null;
  // Control characters and backslashes: URL parsers disagree about them.
  if (/[\u0000-\u001f\u007f\\]/.test(value)) return null;

  const base = parseHttpUrl(instance.url);
  if (!base) return null;
  const baseHref = stripTrailingSlashes(base.href);

  const onInstance = (path: string): AvatarSource | null => {
    if (!path.startsWith("/") || path.startsWith("//") || hasDotSegment(path)) return null;
    let url: URL;
    try {
      url = new URL(baseHref + path);
    } catch {
      return null;
    }
    return url.origin === base.origin ? { url, pinnedOrigin: base.origin } : null;
  };

  // A path on the instance.
  if (value.startsWith("/")) return onInstance(value);

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;

  // A URL on the instance's own address or its External URL: keep only the
  // path (less the configured base path) and fetch it from `instance.url`.
  for (const known of [base, parseHttpUrl(instance.externalUrl)]) {
    if (!known || url.origin !== known.origin || url.username || url.password) continue;
    if (hasDotSegment(value.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, ""))) return null;
    const prefix = known.pathname.replace(/\/+$/, "");
    let path = url.pathname;
    if (prefix && (path === prefix || path.startsWith(`${prefix}/`))) path = path.slice(prefix.length) || "/";
    return onInstance(path + url.search);
  }

  return isAllowedAvatarHostUrl(url) ? { url, pinnedOrigin: null } : null;
}

/** May a redirect from `source` go to `next`? */
function redirectAllowed(source: AvatarSource, next: URL): boolean {
  if (source.pinnedOrigin) return next.origin === source.pinnedOrigin && !next.username && !next.password;
  return isAllowedAvatarHostUrl(next);
}

/** The raster format the bytes start with, or null (SVG, HTML, XML, anything else). */
export function sniffRasterImage(buf: Buffer): "png" | "jpeg" | "gif" | "webp" | null {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return "png";
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpeg";
  if (buf.length >= 6) {
    const head = buf.subarray(0, 6).toString("latin1");
    if (head === "GIF87a" || head === "GIF89a") return "gif";
  }
  if (buf.length >= 12 && buf.subarray(0, 4).toString("latin1") === "RIFF" && buf.subarray(8, 12).toString("latin1") === "WEBP") {
    return "webp";
  }
  return null;
}

/** Re-encode an accepted raster image as a small square WebP, or null when it is not one. */
export async function toAvatarWebp(buf: Buffer): Promise<Buffer | null> {
  if (!sniffRasterImage(buf)) return null;
  try {
    return await sharp(buf, { limitInputPixels: MAX_INPUT_PIXELS, animated: false })
      .resize(AVATAR_SIZE, AVATAR_SIZE, { fit: "cover" })
      .webp({ quality: 80 })
      .toBuffer();
  } catch {
    return null;
  }
}

type Hop = { kind: "body"; data: Buffer } | { kind: "redirect"; location: string } | { kind: "fail"; reason: string };

function requestOnce(url: URL, guarded: boolean, signal: AbortSignal): Promise<Hop> {
  return new Promise((resolve) => {
    const transport = url.protocol === "https:" ? https : http;
    let settled = false;
    const done = (hop: Hop) => {
      if (settled) return;
      settled = true;
      resolve(hop);
    };
    const req = transport.request(
      url,
      {
        method: "GET",
        // A fresh connection per request, so the lookup below runs for it.
        agent: false,
        ...(guarded ? { lookup: publicOnlyLookup } : {}),
        headers: { Accept: "image/png,image/jpeg,image/gif,image/webp", "User-Agent": "Librariarr" },
        signal,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if ([301, 302, 303, 307, 308].includes(status) && typeof res.headers.location === "string") {
          res.resume();
          return done({ kind: "redirect", location: res.headers.location });
        }
        const declared = Number(res.headers["content-length"]);
        if (status !== 200) {
          res.resume();
          return done({ kind: "fail", reason: `HTTP ${status}` });
        }
        if (Number.isFinite(declared) && declared > AVATAR_MAX_BYTES) {
          res.resume();
          return done({ kind: "fail", reason: "larger than the avatar size limit" });
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > AVATAR_MAX_BYTES) {
            req.destroy();
            return done({ kind: "fail", reason: "larger than the avatar size limit" });
          }
          chunks.push(chunk);
        });
        res.on("end", () => done({ kind: "body", data: Buffer.concat(chunks) }));
        res.on("error", (error) => done({ kind: "fail", reason: networkReason(error) }));
      },
    );
    req.on("error", (error) => done({ kind: "fail", reason: networkReason(error) }));
    req.end();
  });
}

function networkReason(error: unknown): string {
  const e = error as { name?: string; code?: string; message?: string };
  if (e?.name === "AbortError" || e?.name === "TimeoutError") return "timed out";
  if (e?.code === "EAVATARBLOCKED") return "the host resolves to a non-public address";
  return e?.code ?? e?.message ?? "network error";
}

/**
 * Why an avatar was not served, logged once per attempt (failures are cached,
 * so at most every `AVATAR_FAILURE_TTL_MS` per user). Names the host only —
 * never the path or query, which can carry an account hash.
 */
function logAvatarFailure(url: URL, reason: string): void {
  logger.warn("Avatar", `Avatar not fetched from ${url.host}: ${reason}`);
}

/**
 * Fetch an avatar from a resolved source and return it as WebP, or null on any
 * failure (refused address or redirect, timeout, too large, not a raster image).
 */
export async function fetchAvatar(source: AvatarSource): Promise<Buffer | null> {
  const signal = AbortSignal.timeout(AVATAR_TIMEOUT_MS);
  const guarded = source.pinnedOrigin === null;
  let url = source.url;
  for (let hop = 0; hop <= AVATAR_MAX_REDIRECTS; hop++) {
    const result = await requestOnce(url, guarded, signal);
    if (result.kind === "fail") {
      logAvatarFailure(url, result.reason);
      return null;
    }
    if (result.kind === "body") {
      const webp = await toAvatarWebp(result.data);
      if (!webp) logAvatarFailure(url, `not a PNG, JPEG, GIF or WebP image (${result.data.length} bytes)`);
      return webp;
    }
    let next: URL;
    try {
      next = new URL(result.location, url);
    } catch {
      logAvatarFailure(url, "unparseable redirect");
      return null;
    }
    if (!redirectAllowed(source, next)) {
      logAvatarFailure(url, `redirect to ${next.protocol}//${next.host} refused`);
      return null;
    }
    url = next;
  }
  logAvatarFailure(url, "too many redirects");
  return null;
}
