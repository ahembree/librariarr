import { randomUUID } from "crypto";
import axios from "axios";
import { logAuditChange } from "@/lib/audit/prisma-audit";
import { prisma } from "@/lib/db";
import type { PlexPin, PlexUser, PlexResource } from "./types";

export const PLEX_PRODUCT = "Librariarr";
export const PLEX_VERSION = "0.1.0";

let cachedClientId: string | null = null;

export async function getPlexClientId(): Promise<string> {
  if (cachedClientId) return cachedClientId;

  // ON CONFLICT rather than an upsert with an empty update, which Prisma runs
  // as a read then a create: two first sign-ins at once both created the row
  // and the second failed on the primary key.
  const plexClientId = randomUUID();
  const created = await prisma.$executeRaw`
    INSERT INTO "SystemConfig" ("id", "plexClientId", "updatedAt")
    VALUES ('singleton', ${plexClientId}, NOW())
    ON CONFLICT ("id") DO NOTHING`;
  // Raw SQL, which the audit trail does not see.
  if (created > 0) {
    await logAuditChange("SystemConfig", `[singleton] created: plexClientId: ${JSON.stringify(plexClientId)}`, { id: "singleton" });
  }
  const config = await prisma.systemConfig.findUniqueOrThrow({
    where: { id: "singleton" },
    select: { plexClientId: true },
  });

  cachedClientId = config.plexClientId;
  return config.plexClientId;
}

async function getHeaders() {
  const clientId = await getPlexClientId();
  return {
    "X-Plex-Product": PLEX_PRODUCT,
    "X-Plex-Version": PLEX_VERSION,
    "X-Plex-Client-Identifier": clientId,
    Accept: "application/json",
  };
}

export async function createPlexPin(): Promise<PlexPin> {
  const response = await axios.post(
    "https://plex.tv/api/v2/pins",
    { strong: true },
    { headers: await getHeaders() }
  );
  return response.data;
}

export async function checkPlexPin(pinId: number, code?: string): Promise<PlexPin> {
  const response = await axios.get(`https://plex.tv/api/v2/pins/${pinId}`, {
    headers: await getHeaders(),
    params: code ? { code } : undefined,
  });
  return response.data;
}

/**
 * The signed-in account's plex.tv token, from the User row. It is deliberately
 * not in the session cookie (see `SessionData` in `src/lib/auth/session.ts`):
 * a token that signs in to Librariarr on its own must not be sealed into
 * something every request carries and every browser stores.
 */
export async function getStoredPlexToken(userId: string): Promise<string | null> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { plexToken: true },
  });
  return user?.plexToken ?? null;
}

export async function getPlexUser(authToken: string): Promise<PlexUser> {
  const response = await axios.get("https://plex.tv/api/v2/user", {
    headers: {
      ...(await getHeaders()),
      "X-Plex-Token": authToken,
    },
  });
  return response.data;
}

export async function getPlexResources(
  authToken: string
): Promise<PlexResource[]> {
  const response = await axios.get("https://plex.tv/api/v2/resources", {
    headers: {
      ...(await getHeaders()),
      "X-Plex-Token": authToken,
    },
    params: { includeHttps: 1, includeRelay: 0 },
  });
  return response.data;
}

/** One plex.tv account's picture, with every name it may appear under on a server. */
export interface PlexAccountPicture {
  /** plex.tv account id — the id a shared user carries in the server's `/accounts`. */
  id: string;
  names: string[];
  thumb: string;
  /** The token's own account: the server's `/accounts` lists it as id 1. */
  owner: boolean;
}

interface PlexTvAccount {
  id?: unknown;
  username?: unknown;
  title?: unknown;
  friendlyName?: unknown;
  thumb?: unknown;
}

function toPicture(a: PlexTvAccount, owner: boolean): PlexAccountPicture[] {
  if (typeof a?.thumb !== "string" || !a.thumb) return [];
  const names = [a.username, a.title, a.friendlyName].filter((n): n is string => typeof n === "string" && n.length > 0);
  return [{ id: a.id == null ? "" : String(a.id), names, thumb: a.thumb, owner }];
}

/**
 * The pictures of the token's own account, its friends and its Plex Home users,
 * from plex.tv — for the server users whose `/accounts` entry carries none. The
 * token goes only to plex.tv, as the sign-in flows send it. Each list is read
 * on its own: one that fails is left out, never the whole answer.
 */
export async function getPlexAccountPictures(authToken: string): Promise<PlexAccountPicture[]> {
  const headers = { ...(await getHeaders()), "X-Plex-Token": authToken };
  const read = (url: string) =>
    axios
      .get(url, { headers, timeout: 10_000 })
      .then((r) => r.data as unknown)
      .catch(() => null);
  const [me, friends, home, sharedXml] = await Promise.all([
    read("https://plex.tv/api/v2/user"),
    read("https://plex.tv/api/v2/friends"),
    read("https://plex.tv/api/v2/home/users"),
    // The v1 list Seerr and Tautulli read users from (XML only): every account
    // the token's servers are shared with, each with its `thumb`.
    axios
      .get("https://plex.tv/api/users", { headers, timeout: 10_000, responseType: "text", transformResponse: [] })
      .then((r) => (typeof r.data === "string" ? r.data : ""))
      .catch(() => ""),
  ]);
  const list = (data: unknown): PlexTvAccount[] =>
    Array.isArray(data)
      ? data
      : Array.isArray((data as { users?: unknown })?.users)
        ? (data as { users: PlexTvAccount[] }).users
        : [];
  return [
    ...toPicture(me as PlexTvAccount, true),
    ...list(friends).flatMap((f) => toPicture(f, false)),
    ...list(home).flatMap((h) => toPicture(h, false)),
    ...parseUserTags(sharedXml).flatMap((u) => toPicture(u, false)),
  ];
}

const XML_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/**
 * The attributes of each `<User …>` start tag in plex.tv's v1 users XML. Read
 * with a pattern, not an XML parser, so no entity or DTD in the response is
 * ever expanded; only the five predefined entities and numeric references are
 * decoded in a value.
 */
export function parseUserTags(xml: string): PlexTvAccount[] {
  const users: PlexTvAccount[] = [];
  for (const tag of xml.slice(0, 5_000_000).match(/<User\s[^>]*>/g) ?? []) {
    const attrs: Record<string, string> = {};
    for (const [, key, value] of tag.matchAll(/([A-Za-z_][\w.-]*)="([^"]*)"/g)) {
      attrs[key] = value.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (m, e: string) => {
        if (e[0] === "#") {
          const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
          return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : m;
        }
        return XML_ENTITIES[e.toLowerCase()] ?? m;
      });
    }
    users.push({ id: attrs.id, username: attrs.username, title: attrs.title, thumb: attrs.thumb });
  }
  return users;
}

interface PlexFriend {
  username?: string;
  title?: string;
  friendlyName?: string;
}

export async function getPlexFriends(
  authToken: string
): Promise<string[]> {
  try {
    const response = await axios.get("https://plex.tv/api/v2/friends", {
      headers: {
        ...(await getHeaders()),
        "X-Plex-Token": authToken,
      },
    });

    // The v2 friends endpoint wraps the list in an object: `{ users: [...] }`.
    // Mapping over `response.data` directly throws (the payload is an object,
    // not an array), the catch below swallows it, and NO friends reach the
    // excluded-users picker — it then lists only the owner and whoever happens
    // to be streaming at that moment. Unwrap `users`, and still accept a bare
    // array in case a deployment or future revision returns one.
    const data = response.data as { users?: PlexFriend[] } | PlexFriend[] | null;
    const friends: PlexFriend[] = Array.isArray(data)
      ? data
      : Array.isArray(data?.users)
        ? data.users
        : [];

    // Prefer the display name. Plex reports a user's friendly/display title in
    // session data (`/status/sessions` -> User@title), which is what the stream
    // manager matches excluded users against — not the login `username`. Fall
    // back through `title` to `username` (Plex equates the two for accounts with
    // no friendly name, and `title` is all a managed/home user has).
    return friends
      .map((f) => f.friendlyName || f.title || f.username || "")
      .filter(Boolean);
  } catch {
    return [];
  }
}

export async function getPlexAuthUrl(pinCode: string): Promise<string> {
  const clientId = await getPlexClientId();
  const params = new URLSearchParams({
    clientID: clientId,
    code: pinCode,
    "context[device][product]": PLEX_PRODUCT,
    "context[device][version]": PLEX_VERSION,
  });
  return `https://app.plex.tv/auth#?${params.toString()}`;
}
