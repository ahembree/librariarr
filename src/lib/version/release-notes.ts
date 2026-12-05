/**
 * Client-safe helpers for GitHub release notes (release-please bodies):
 * shared by the Settings → System changelog and the "What's new" dialog.
 */

import { GITHUB_REPO_URL } from "./repo";
import { compareSemver } from "./semver";

/** How many releases one GitHub lookup returns (the API's per-page maximum). */
export const RELEASE_NOTES_PAGE_SIZE = 100;

/** One part of a release-please reference group: a PR or commit, linked or bare. */
const REF_PART = String.raw`(?:\[#\d{1,7}\]\([^)\s]*\)|\[[a-f0-9]{7,40}\]\([^)\s]*\)|#\d{1,7}|[a-f0-9]{7,40})`;

/**
 * A parenthesised group of references, as release-please writes them after an
 * item: "([#304](url))", "([abc1234](url))", "([#304](url), [abc1234](url))",
 * "([abc1234](url), [def5678](url))" or bare "(#304)" / "(abc1234)".
 */
const REF_GROUP = new RegExp(String.raw`\s*\(\s*${REF_PART}(?:\s*,\s*${REF_PART})*\s*\)`, "g");
const REF_PART_ALL = new RegExp(REF_PART, "g");
const COMMIT_PART = /^(?:\[[a-f0-9]{7,40}\]\(|[a-f0-9]{7,40}$)/;

/**
 * Drop every commit hash from an item's reference groups, keeping the pull
 * request refs: "msg ([#304](u), [abc1234](u))" → "msg ([#304](u))",
 * "msg ([abc1234](u), [def5678](u))" → "msg".
 */
export function stripCommitRefs(line: string): string {
  return line.replace(REF_GROUP, (group) => {
    const prs = (group.match(REF_PART_ALL) ?? []).filter((part) => !COMMIT_PART.test(part));
    return prs.length > 0 ? ` (${prs.join(", ")})` : "";
  });
}

/**
 * Clean a markdown list item for display:
 * - Strip commit hash refs, alone or grouped: "([abc1234](url))", "(abc1234)",
 *   "([#12](url), [abc1234](url))" → "([#12](url))"
 * - Convert bold: "**lifecycle:** msg" → "lifecycle: msg"
 * - Decode HTML entities: "&gt;" → ">"
 * Pull request refs, links and code spans stay for `splitReleaseItemRefs` and
 * `parseReleaseInline`.
 */
export function cleanReleaseItem(raw: string): string {
  return (
    stripCommitRefs(raw)
      // Convert **bold** to plain text
      .replace(/\*\*([^*]+)\*\*/g, "$1")
      // Decode common HTML entities from GitHub
      .replace(/&gt;/g, ">")
      .replace(/&lt;/g, "<")
      .replace(/&amp;/g, "&")
      .trim()
  );
}

/**
 * Parse a release-please body into grouped sections.
 * Handles the format: ## [version](url) (date) then ### Section headings with * items.
 */
export function parseReleaseBody(body: string): { heading: string; items: string[] }[] {
  const lines = body.split("\n");
  const sections: { heading: string; items: string[] }[] = [];
  let current: { heading: string; items: string[] } | null = null;

  for (const line of lines) {
    const trimmed = line.trim();

    // Skip the version header line: ## [0.11.3](url) (date)
    if (/^##\s+\[?\d+\.\d+/.test(trimmed)) continue;

    // Section heading (### Bug Fixes, ### Features, etc.)
    const headingMatch = trimmed.match(/^#{2,3}\s+(.+)/);
    if (headingMatch) {
      current = { heading: headingMatch[1], items: [] };
      sections.push(current);
      continue;
    }

    // List item
    if ((trimmed.startsWith("* ") || trimmed.startsWith("- ")) && current) {
      current.items.push(cleanReleaseItem(trimmed.slice(2)));
    }
  }

  return sections.filter((s) => s.items.length > 0);
}


/**
 * The releases a "What's new" dialog shows after an upgrade: every note newer
 * than `lastSeenVersion` and no newer than `currentVersion`, newest first.
 * With no `lastSeenVersion` (an install upgraded from before the dialog
 * existed, so where it came from is unknown) only the current version's note.
 */
export function notesSinceVersion<T extends { version: string }>(
  notes: T[],
  lastSeenVersion: string | null,
  currentVersion: string,
): T[] {
  return notes
    .filter((note) => {
      if (compareSemver(note.version, currentVersion) > 0) return false;
      if (lastSeenVersion === null) return compareSemver(note.version, currentVersion) === 0;
      return compareSemver(note.version, lastSeenVersion) > 0;
    })
    .sort((a, b) => compareSemver(b.version, a.version));
}

export interface ReleaseItemRef {
  number: number;
  url: string;
}

/**
 * The link for issue or pull request `number`. release-please's own link is
 * kept when it is this repository's issue or pull request page for that number
 * (GitHub redirects between the two, so either opens the right page); any
 * other href, or none, gives the pull request page.
 */
export function releaseRefUrl(number: number, href?: string): string {
  if (href === `${GITHUB_REPO_URL}/issues/${number}` || href === `${GITHUB_REPO_URL}/pull/${number}`) {
    return href;
  }
  return `${GITHUB_REPO_URL}/pull/${number}`;
}

const PR_PART = /\[#(\d{1,7})\]\(([^)\s]*)\)|#(\d{1,7})/g;

/**
 * Pull the reference groups off a cleaned release-please item:
 * "add tiles ([#589](https://github.com/…/issues/589))" → text "add tiles",
 * refs [#589]. Refs inside the sentence ("closes [#10](url)") stay in the text
 * for `parseReleaseInline`.
 */
export function splitReleaseItemRefs(item: string): { text: string; refs: ReleaseItemRef[] } {
  const refs: ReleaseItemRef[] = [];
  const text = item
    .replace(REF_GROUP, (group) => {
      for (const match of group.matchAll(PR_PART)) {
        const number = Number(match[1] ?? match[3]);
        if (!refs.some((ref) => ref.number === number)) {
          refs.push({ number, url: releaseRefUrl(number, match[2]) });
        }
      }
      return "";
    })
    .replace(/\s{2,}/g, " ")
    .trim();
  return { text, refs };
}

export type ReleaseInline =
  | { type: "text"; text: string }
  | { type: "code"; text: string }
  | { type: "link"; text: string; href: string }
  | { type: "ref"; number: number; url: string };

/** Only https links are drawn as links; anything else keeps its label as text. */
function safeHref(href: string): string | null {
  try {
    return new URL(href).protocol === "https:" ? href : null;
  } catch {
    return null;
  }
}

const INLINE = /`([^`]+)`|\[([^\]]+)\]\(([^)\s]+)\)|(?<![\w#&/])#(\d{1,7})\b/g;

/**
 * An item's text as runs to draw: plain text, `code`, [links](https://…) and
 * issue/PR refs ("closes [#10](url)", "closes #10").
 */
export function parseReleaseInline(text: string): ReleaseInline[] {
  const out: ReleaseInline[] = [];
  const pushText = (t: string) => {
    if (!t) return;
    const last = out[out.length - 1];
    if (last?.type === "text") last.text += t;
    else out.push({ type: "text", text: t });
  };
  let at = 0;
  for (const match of text.matchAll(INLINE)) {
    pushText(text.slice(at, match.index));
    at = match.index + match[0].length;
    const [, code, label, href, bare] = match;
    if (code !== undefined) {
      out.push({ type: "code", text: code });
    } else if (bare !== undefined) {
      out.push({ type: "ref", number: Number(bare), url: releaseRefUrl(Number(bare)) });
    } else {
      const ref = /^#(\d{1,7})$/.exec(label);
      const safe = safeHref(href);
      if (ref) out.push({ type: "ref", number: Number(ref[1]), url: releaseRefUrl(Number(ref[1]), href) });
      else if (safe) out.push({ type: "link", text: label, href: safe });
      else pushText(label);
    }
  }
  pushText(text.slice(at));
  return out;
}

/** A release-please item's conventional-commit scope ("sync: keep counts" → "sync"), if it has one. */
export function splitReleaseItemScope(item: string): { scope: string | null; text: string } {
  const match = item.match(/^([\w./-]{1,40}):\s+(.+)$/);
  return match ? { scope: match[1], text: match[2] } : { scope: null, text: item };
}

export type ReleaseSectionKind = "breaking" | "features" | "fixes" | "performance" | "other";

/** The kinds in the order a release lists them: breaking changes first. */
export const RELEASE_SECTION_KIND_ORDER: ReleaseSectionKind[] = [
  "breaking",
  "features",
  "fixes",
  "performance",
  "other",
];

/** Which kind of change a release-please section heading lists. */
export function releaseSectionKind(heading: string): ReleaseSectionKind {
  const h = heading.toLowerCase();
  if (h.includes("breaking")) return "breaking";
  if (h.includes("feature")) return "features";
  if (h.includes("fix")) return "fixes";
  if (h.includes("perf")) return "performance";
  return "other";
}

export interface ReleaseSection {
  heading: string;
  kind: ReleaseSectionKind;
  items: string[];
}

/**
 * A release body as its sections, each tagged with its kind, breaking changes
 * first and the rest in the order the release lists them.
 */
export function parseReleaseSections(body: string): ReleaseSection[] {
  const sections = parseReleaseBody(body).map((section) => ({
    ...section,
    kind: releaseSectionKind(section.heading),
  }));
  return [
    ...sections.filter((section) => section.kind === "breaking"),
    ...sections.filter((section) => section.kind !== "breaking"),
  ];
}

/** Item counts per kind of change, in display order, leaving out kinds with none. */
export function countReleaseItemsByKind(
  sections: ReleaseSection[],
): { kind: ReleaseSectionKind; count: number }[] {
  const counts = new Map<ReleaseSectionKind, number>();
  for (const section of sections) {
    counts.set(section.kind, (counts.get(section.kind) ?? 0) + section.items.length);
  }
  return RELEASE_SECTION_KIND_ORDER.filter((kind) => (counts.get(kind) ?? 0) > 0).map((kind) => ({
    kind,
    count: counts.get(kind)!,
  }));
}

/**
 * What the "What's new" dialog shows: the notes `notesSinceVersion` picks,
 * whether the running version's own release is among them, and whether older
 * releases since `lastSeenVersion` lie past the one page GitHub returned.
 *
 * Without its own release the dialog must not open: closing it records the
 * running version as seen, so its notes — published after the cached lookup,
 * say — would never be shown.
 */
export function selectWhatsNew<T extends { version: string }>(
  allNotes: T[],
  lastSeenVersion: string | null,
  currentVersion: string,
): { notes: T[]; hasCurrent: boolean; truncated: boolean } {
  const notes = notesSinceVersion(allNotes, lastSeenVersion, currentVersion);
  const hasCurrent = notes.some((note) => compareSemver(note.version, currentVersion) === 0);
  const oldest = allNotes.reduce<T | null>(
    (min, note) => (min === null || compareSemver(note.version, min.version) < 0 ? note : min),
    null,
  );
  const truncated =
    lastSeenVersion !== null &&
    allNotes.length >= RELEASE_NOTES_PAGE_SIZE &&
    oldest !== null &&
    compareSemver(oldest.version, lastSeenVersion) > 0;
  return { notes, hasCurrent, truncated };
}
