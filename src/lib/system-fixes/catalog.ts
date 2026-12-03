/**
 * The one-off data repairs offered under Settings → System → Data Fixes.
 *
 * Client-safe (no database): the System tab renders this list, and
 * `runSystemFix` (`./run.ts`) runs an entry by id. Every fix must be safe to
 * run any number of times — a second run finds nothing left to change — so
 * the UI asks for no confirmation beyond the button itself.
 */
export interface SystemFixDefinition {
  id: string;
  title: string;
  description: string;
}

export const SYSTEM_FIXES = [
  {
    id: "resolution-aspect-ratio",
    title: "Reclassify Resolution by Aspect Ratio",
    description:
      "Earlier versions classified resolution by width alone, so tall or narrow files " +
      "(e.g. 2880x2160) were stored a tier too low — a 2160p file as 1080p. This " +
      "re-reads the stored dimensions of the affected items and corrects their resolution. " +
      "It also returns 4:3 episodes (e.g. 1280x960, 512x384) that an earlier version of " +
      "this fix moved a tier too high.",
  },
] as const satisfies readonly SystemFixDefinition[];

export type SystemFixId = (typeof SYSTEM_FIXES)[number]["id"];

export function isSystemFixId(id: string): id is SystemFixId {
  return SYSTEM_FIXES.some((fix) => fix.id === id);
}
