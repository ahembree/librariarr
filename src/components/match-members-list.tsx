"use client";

import { useState } from "react";
import Link from "next/link";
import { ChevronDown, ChevronRight, Loader2 } from "lucide-react";
import { useApiResource } from "@/hooks/use-api-resource";
import { detailPanelUrl } from "@/lib/media/detail-panel-item";
import { formatEpisodeCode } from "@/lib/media/display-title";
import { formatFileSize } from "@/lib/format";
import { cn } from "@/lib/utils";

interface MatchMember {
  id: string;
  title: string;
  albumTitle: string | null;
  seasonNumber: number | null;
  episodeNumber: number | null;
  fileSize: string | null;
}

interface MatchMembersResponse {
  members: MatchMember[];
  missing: number;
}

/** The ids a stored match recorded for the episodes/tracks it matched through. */
export function matchMemberIds(item: { memberIds?: unknown }): string[] {
  return Array.isArray(item.memberIds)
    ? [...new Set(item.memberIds.filter((id): id is string => typeof id === "string"))]
    : [];
}

/**
 * What rewrites or removes a stored match (and its member list): an open list
 * re-reads on them, as the page re-reads the matches.
 */
const MEMBER_EVENTS = ["lifecycle:detection-completed", "lifecycle:action-executed", "sync:completed"] as const;

export function matchMembersUrl(ruleSetId: string, mediaItemId: string): string {
  return `/api/lifecycle/rules/${encodeURIComponent(ruleSetId)}/members?mediaItemId=${encodeURIComponent(mediaItemId)}`;
}

function memberLabel(member: MatchMember, isMusic: boolean): string | null {
  if (isMusic) return member.albumTitle;
  return formatEpisodeCode(member.seasonNumber, member.episodeNumber);
}

interface MatchMembersListProps {
  ruleSetId: string;
  /** The item the match is stored against. */
  mediaItemId: string;
  count: number;
  type: string;
  defaultExpanded?: boolean;
  /**
   * Controlled open state, for a list whose row a virtualizer unmounts and
   * mounts again as it scrolls (the state would otherwise reset).
   */
  expanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
  className?: string;
}

/**
 * The episodes (or tracks) a show or artist match was selected through,
 * collapsed under the match behind a count and read when first expanded.
 */
export function MatchMembersList({
  ruleSetId,
  mediaItemId,
  count,
  type,
  defaultExpanded = false,
  expanded: controlledExpanded,
  onExpandedChange,
  className,
}: MatchMembersListProps) {
  const [ownExpanded, setOwnExpanded] = useState(defaultExpanded);
  const expanded = controlledExpanded ?? ownExpanded;
  const setExpanded = (next: boolean) => {
    if (controlledExpanded === undefined) setOwnExpanded(next);
    onExpandedChange?.(next);
  };
  const { data, loading, error } = useApiResource<MatchMembersResponse>(
    expanded ? matchMembersUrl(ruleSetId, mediaItemId) : null,
    { realtime: MEMBER_EVENTS },
  );
  const isMusic = type === "MUSIC";
  const noun = isMusic ? (count === 1 ? "track" : "tracks") : (count === 1 ? "episode" : "episodes");
  const Chevron = expanded ? ChevronDown : ChevronRight;

  return (
    <div className={className} onClick={(e) => e.stopPropagation()}>
      <button
        type="button"
        className="inline-flex items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-foreground"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        <Chevron className="h-3 w-3" />
        {count} matched {noun}
      </button>
      {expanded && (
        <div className="mt-1.5">
          {loading && !data ? (
            <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
              <Loader2 className="size-3 animate-spin" />
              Loading…
            </span>
          ) : error && !data ? (
            <span className="text-xs text-red">Couldn&apos;t load the matched {noun}: {error}</span>
          ) : data ? (
            <ul className="max-h-64 space-y-0.5 overflow-y-auto overscroll-contain pr-1">
              {data.members.map((member) => {
                const label = memberLabel(member, isMusic);
                return (
                  <li key={member.id} className="flex min-w-0 items-baseline gap-2 text-xs">
                    {label && (
                      <span className={cn("shrink-0 text-muted-foreground", !isMusic && "font-mono")}>{label}</span>
                    )}
                    <Link
                      href={detailPanelUrl(isMusic ? "MUSIC" : "SERIES", member.id, false)}
                      className="min-w-0 truncate hover:underline"
                      title={member.title}
                    >
                      {member.title}
                    </Link>
                    {member.fileSize && formatFileSize(member.fileSize) !== "-" && (
                      <span className="ml-auto shrink-0 text-muted-foreground">{formatFileSize(member.fileSize)}</span>
                    )}
                  </li>
                );
              })}
              {data.missing > 0 && (
                <li className="text-xs text-muted-foreground">
                  {data.missing} no longer in the library
                </li>
              )}
            </ul>
          ) : null}
        </div>
      )}
    </div>
  );
}
