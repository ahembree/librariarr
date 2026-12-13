/**
 * People as the pages read them — client-safe (types and pure helpers only).
 * The server side is `item-credits.ts` and `person-credits.ts`.
 */
import { normalizePersonName, type CreditKind } from "./person-key";

export type { CreditKind } from "./person-key";

/** One credit of an item or a show, as `/api/media/[id]` lists them. */
export interface ItemCredit {
  kind: CreditKind;
  /** The credit's place in its list; for `ACTOR`, its index in `MediaItem.roles`. */
  position: number;
  personId: string;
  name: string;
  character: string | null;
  /** Whether the person's identity carries a photo. */
  hasThumb: boolean;
}

/** How a person is credited on one title, as a listing row carries it (`?personId=`). */
export interface TitleCredit {
  kind: CreditKind;
  /** The part played, when the credit names one (and only one). */
  character: string | null;
  /**
   * On a show: how many of its episodes the credit is on, or null for a credit
   * on the show itself. Always null on a movie.
   */
  episodeCount: number | null;
}

/** The person page's filter, in the order it is offered. */
export const PERSON_ROLES: ReadonlyArray<{ kind: CreditKind; label: string }> = [
  { kind: "ACTOR", label: "Acting" },
  { kind: "DIRECTOR", label: "Directing" },
  { kind: "WRITER", label: "Writing" },
];

/** A person's page, optionally opened on one kind of credit. */
export function personUrl(personId: string, kind?: CreditKind): string {
  const base = `/library/person/${encodeURIComponent(personId)}`;
  return kind && kind !== "ACTOR" ? `${base}?role=${kind}` : base;
}

/**
 * The person a name in an item's cast or crew list is: the credit at that kind
 * and place, when it still names the same person the list shows. The lists and
 * the credits are written by different passes of the sync, so a name that no
 * longer matches gets no link rather than someone else's.
 */
export function creditPersonId(
  credits: readonly ItemCredit[] | null | undefined,
  kind: CreditKind,
  position: number,
  name: string,
): string | null {
  if (!credits) return null;
  const credit = credits.find((c) => c.kind === kind && c.position === position);
  if (!credit) return null;
  return normalizePersonName(credit.name) === normalizePersonName(name) ? credit.personId : null;
}

/** Short, as the series cards count episodes ("4 ep"): the line shares a narrow card. */
function episodes(count: number): string {
  return `${count} ep`;
}

/** One credit as a card's line: "as Lead", "Director", "Guest · 3 ep", "Directed 2 ep". */
export function formatTitleCredit(credit: TitleCredit): string {
  if (credit.episodeCount === null) {
    if (credit.kind === "ACTOR") return credit.character ? `as ${credit.character}` : "Cast";
    return credit.kind === "DIRECTOR" ? "Director" : "Writer";
  }
  if (credit.kind === "ACTOR") {
    return credit.character
      ? `as ${credit.character} · ${episodes(credit.episodeCount)}`
      : `Guest · ${episodes(credit.episodeCount)}`;
  }
  return `${credit.kind === "DIRECTOR" ? "Directed" : "Wrote"} ${episodes(credit.episodeCount)}`;
}

/** A title's credits as one line, in the order the server sent them. */
export function formatTitleCredits(credits: readonly TitleCredit[] | null | undefined): string {
  return (credits ?? []).map(formatTitleCredit).join(" · ");
}
