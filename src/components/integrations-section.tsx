"use client";

import { useEffect, useState } from "react";
import { Plug } from "lucide-react";
import { ArrInstanceCard, type ArrInfoResponse, type ArrMatch } from "@/components/arr-link-button";
import { SeerrInstanceCard, type SeerrInfoResponse, type SeerrMatch } from "@/components/seerr-section";
import { cn } from "@/lib/utils";
import { SectionHeading } from "@/components/media-detail-parts";
import { arrInfoUrl, detailPrefetch, seerrInfoUrl } from "@/lib/media/detail-prefetch";

interface IntegrationsSectionProps {
  itemId: string;
  mediaType?: string;
  hideQualityProfile?: boolean;
  /** Compact mode for side panels: force single-column grid */
  compact?: boolean;
}

export function IntegrationsSection({ itemId, mediaType, hideQualityProfile, compact }: IntegrationsSectionProps) {
  // Each source is fetched and rendered on its own: Arr answers from the local
  // DB in milliseconds, while Seerr is a live call per instance — waiting for
  // both would hide the Arr card behind a spinner whenever Seerr is slow or down.
  // Keyed by itemId so a stale response from a previous id doesn't render
  // against the new one.
  const isMusic = mediaType === "MUSIC";
  const [arrState, setArrState] = useState<{ forId: string; matches: ArrMatch[] } | null>(null);
  const [seerrState, setSeerrState] = useState<{ forId: string; matches: SeerrMatch[] } | null>(null);
  const arrLoading = arrState?.forId !== itemId;
  const seerrLoading = !isMusic && seerrState?.forId !== itemId;

  useEffect(() => {
    let cancelled = false;
    // Through the prefetch store: a detail page starts both requests beside
    // its record's (`prefetchMediaDetail`) instead of after it renders.
    void detailPrefetch.fetch<ArrInfoResponse>(arrInfoUrl(itemId)).then((res) => {
      if (!cancelled) setArrState({ forId: itemId, matches: res.body?.matches ?? [] });
    });
    if (mediaType !== "MUSIC") {
      void detailPrefetch.fetch<SeerrInfoResponse>(seerrInfoUrl(itemId)).then((res) => {
        if (!cancelled) setSeerrState({ forId: itemId, matches: res.body?.matches ?? [] });
      });
    }
    return () => {
      cancelled = true;
    };
  }, [itemId, mediaType]);

  const arrMatches = arrLoading ? [] : arrState!.matches;
  const seerrMatches = seerrLoading || isMusic ? [] : seerrState!.matches;
  const totalCount = arrMatches.length + seerrMatches.length;
  const loading = totalCount === 0 && (arrLoading || seerrLoading);

  if (!loading && totalCount === 0) return null;

  return (
    <section>
      {compact ? (
        <div className="mb-3 flex items-baseline gap-2">
          <h3 className="eyebrow flex items-center gap-1.5">
            <Plug className="h-3.5 w-3.5" />
            Integrations
          </h3>
          {!loading && <span className="font-mono text-xs tabular-nums text-muted-foreground">{totalCount}</span>}
        </div>
      ) : (
        <SectionHeading title="Integrations" count={!loading && totalCount} />
      )}
      {/* Once loaded, the cards fade in one after another (opacity only: a card
          lifts on hover through its own `translate`). */}
      <div className={cn("grid gap-3", compact ? "grid-cols-1" : "grid-cols-1 sm:grid-cols-2 2xl:grid-cols-3", !loading && "stagger-fade")}>
        {loading ? (
          // The shape of a card, while the matches are asked for.
          <div className="flex animate-pulse items-center gap-3 rounded-xl border border-white/6 bg-card p-4" aria-label="Loading integration matches">
            <div className="h-9 w-9 rounded-lg bg-muted" />
            <div className="space-y-1.5">
              <div className="h-2 w-14 rounded bg-muted-foreground/15" />
              <div className="h-3 w-28 rounded bg-muted-foreground/20" />
            </div>
          </div>
        ) : (
          <>
            {arrMatches.map((match) => (
              <ArrInstanceCard
                key={`arr-${match.instanceId}`}
                match={match}
                hideQualityProfile={hideQualityProfile}
              />
            ))}
            {seerrMatches.map((match) => (
              <SeerrInstanceCard key={`seerr-${match.instanceId}`} match={match} />
            ))}
          </>
        )}
      </div>
    </section>
  );
}
