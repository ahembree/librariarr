/**
 * Person identity — client-safe.
 *
 * A person is NEVER identified by name alone: two people who share a name
 * would become one, with one filmography. The identity is the id the media
 * server gives the person (`personSourceKey`), stored as `PersonSource.key`:
 *
 *   - `plex:<tagKey>` — Plex's global person id, the same on every Plex server.
 *   - `plextag:<serverId>:<id>` — a Plex tag that carries no `tagKey` (a
 *     legacy agent, local metadata): that server's own tag id.
 *   - `jf:<serverId>:<itemId>` — a Jellyfin/Emby person item, per server.
 *   - `name:<serverId>:<name>` — the server sent no id at all, so its own
 *     name for the person, within that server only.
 *
 * Which keys are one person is decided by the linking pass
 * (`recomputePersonLinks`), on evidence: an external id in common, or the
 * same normalized name AND a title in common.
 */

export type PersonServerType = "PLEX" | "JELLYFIN" | "EMBY";

export type CreditKind = "ACTOR" | "DIRECTOR" | "WRITER";

export const CREDIT_KINDS: readonly CreditKind[] = ["ACTOR", "DIRECTOR", "WRITER"];

export function isCreditKind(value: unknown): value is CreditKind {
  return typeof value === "string" && (CREDIT_KINDS as readonly string[]).includes(value);
}

/** Longest name or key part stored; a longer one is cut, never refused. */
const MAX_NAME_LENGTH = 200;
const MAX_ID_LENGTH = 200;

/**
 * Characters Postgres cannot store in text (NUL) or that are no part of a
 * name or id: the C0 controls other than whitespace, and DEL. A server's
 * metadata is text the app did not write, and one such character in a name
 * would fail the whole batch's write.
 */
const UNSTORABLE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const ANY_CONTROL = /[\u0000-\u001f\u007f]/;

/** `text` without the characters that cannot be stored. */
export function stripUnstorable(text: string): string {
  return text.replace(UNSTORABLE, "");
}

/** Whether `text` is free of control characters: an id or a path is used whole or not at all. */
export function hasNoControlCharacters(text: string): boolean {
  return !ANY_CONTROL.test(text);
}

/**
 * The form two spellings of one name share: compatibility-normalized,
 * lower-cased, trimmed, inner whitespace collapsed. Only ever compared between
 * sources that also share a title — never an identity on its own.
 */
export function normalizePersonName(name: string | null | undefined): string {
  if (!name) return "";
  return stripUnstorable(name).normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim().slice(0, MAX_NAME_LENGTH);
}

/** A person's display name as stored: trimmed, inner whitespace collapsed. */
export function cleanPersonName(name: string | null | undefined): string {
  if (!name) return "";
  return stripUnstorable(name).replace(/\s+/g, " ").trim().slice(0, MAX_NAME_LENGTH);
}

interface PersonTagLike {
  tag?: string | null;
  /** Plex: the tag id on that server. */
  id?: number | string | null;
  /** Plex: the global person id. */
  tagKey?: string | null;
  /** Jellyfin/Emby: the person item id. */
  personId?: string | null;
}

/** An id a key can be built from: present, bounded, and free of control characters. */
function isUsableId(id: string): boolean {
  return id.length > 0 && id.length <= MAX_ID_LENGTH && hasNoControlCharacters(id);
}

export interface PersonSourceIdentity {
  key: string;
  /** The server the key belongs to; null for a key every Plex server shares. */
  mediaServerId: string | null;
}

/**
 * The identity a server gives the person on a cast or crew tag, or null for a
 * tag with no name. See the file comment for the key forms.
 */
export function personSourceKey(
  server: { id: string; type: PersonServerType },
  tag: PersonTagLike,
): PersonSourceIdentity | null {
  const nameKey = normalizePersonName(tag.tag);
  if (!nameKey) return null;
  if (server.type === "PLEX") {
    const tagKey = typeof tag.tagKey === "string" ? tag.tagKey.trim() : "";
    if (isUsableId(tagKey)) return { key: `plex:${tagKey}`, mediaServerId: null };
    const id = tag.id === null || tag.id === undefined ? "" : String(tag.id).trim();
    if (isUsableId(id)) return { key: `plextag:${server.id}:${id}`, mediaServerId: server.id };
  } else {
    const personId = typeof tag.personId === "string" ? tag.personId.trim() : "";
    if (isUsableId(personId)) return { key: `jf:${server.id}:${personId}`, mediaServerId: server.id };
  }
  return { key: `name:${server.id}:${nameKey}`, mediaServerId: server.id };
}

/**
 * The identity space of a key: two DIFFERENT keys of one space are two people
 * as far as their server is concerned, so a name is never enough to join them.
 * Every Plex server shares the `plex:` space; every other key belongs to its
 * server.
 */
export function identitySpaceOf(source: { key: string; mediaServerId: string | null }): string {
  return source.key.startsWith("plex:") ? "plex" : `server:${source.mediaServerId ?? ""}`;
}

/** A Jellyfin/Emby person item id, from a `jf:<serverId>:<itemId>` key of that server. */
export function jellyfinPersonIdOf(key: string, serverId: string): string | null {
  const prefix = `jf:${serverId}:`;
  return key.startsWith(prefix) && key.length > prefix.length ? key.slice(prefix.length) : null;
}
