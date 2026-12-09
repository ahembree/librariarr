/**
 * How lifecycle log lines name a rule set: its name, then its media type, its
 * sticky-matches setting when the caller has it, and its id —
 * `"Requested and Unwatched" [MOVIE, sticky on, cmn…]`.
 *
 * Names are unique only within a media type, so a Movie and a Series rule set
 * may share one; a line naming only the rule set could not say which of the
 * two dropped a match, nor whether the run read it as sticky.
 */
export function ruleSetRef(ruleSet: {
  id: string;
  name: string;
  type: string;
  stickyMatches?: boolean;
}): string {
  const tags = [ruleSet.type];
  if (ruleSet.stickyMatches !== undefined) tags.push(`sticky ${ruleSet.stickyMatches ? "on" : "off"}`);
  tags.push(ruleSet.id);
  return `${JSON.stringify(ruleSet.name)} [${tags.join(", ")}]`;
}
