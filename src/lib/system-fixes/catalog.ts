/**
 * The one-off data repairs offered under Settings → System → Data Fixes.
 *
 * Client-safe (no database): the System tab renders this list, and
 * `runSystemFix` (`./run.ts`) runs an entry by id. Every fix must be safe to
 * run any number of times — a second run finds nothing left to change — so
 * the UI asks for no confirmation beyond the button itself. (The Tracearr
 * re-read changes nothing while a walk it started is still running; once that
 * walk has finished, a new press reads the archive again without changing a
 * stored play.)
 */
export interface SystemFixDefinition {
  id: string;
  title: string;
  description: string;
  /** How the result toast words a run that changed something: "<verb> <n> <noun>s". Default "fixed" / "item". */
  changedVerb?: string;
  changedNoun?: string;
  /**
   * Background work the fix starts and outlives the request: the button stays
   * busy, with its progress, until it finishes. `"tracearr-walk"` is the
   * Tracearr archive walk (`tracearrWalkProgress`).
   */
  background?: "tracearr-walk";
}

export const SYSTEM_FIXES = [
  {
    id: "resolution-aspect-ratio",
    title: "Reclassify Resolution by Aspect Ratio",
    description:
      "Earlier versions classified resolution by width alone, so tall or narrow files " +
      "(e.g. 2880x2160) were stored a tier too low — a 2160p file as 1080p. This " +
      "re-reads the stored dimensions of the affected items and corrects their resolution.",
  },
  {
    id: "tracearr-reread-history",
    title: "Re-read Tracearr History",
    description:
      "Earlier versions dropped Tracearr plays of media that was deleted and added back " +
      "(or re-matched) under a new rating key, so those items show no watch history. This " +
      "reads each Tracearr-mapped server's whole history again in the background with the " +
      "current matching; stored plays are kept. Play-activity lifecycle rules on a server " +
      "wait until its re-read finishes.",
    changedVerb: "started for",
    changedNoun: "server",
    background: "tracearr-walk",
  },
] as const satisfies readonly SystemFixDefinition[];

export type SystemFixId = (typeof SYSTEM_FIXES)[number]["id"];

export function isSystemFixId(id: string): id is SystemFixId {
  return SYSTEM_FIXES.some((fix) => fix.id === id);
}
