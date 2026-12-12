"use client";

import { ColorChip } from "@/components/color-chip";
import { IntegrationCard, IntegrationFact } from "@/components/integration-card";

export interface ArrMatch {
  type: "sonarr" | "radarr" | "lidarr";
  instanceId: string;
  instanceName: string;
  qualityProfileName: string | null;
  matchedVia: string;
  externalId: string;
  tags: string[];
  arrUrl: string | null;
}

export interface ArrInfoResponse {
  matches: ArrMatch[];
}

export function ArrInstanceCard({ match, hideQualityProfile }: { match: ArrMatch; hideQualityProfile?: boolean }) {
  const showProfile = !hideQualityProfile && !!match.qualityProfileName;
  const showId = !!(match.matchedVia && match.externalId);
  return (
    <IntegrationCard
      app={match.type}
      instanceName={match.instanceName}
      href={match.arrUrl}
      footer={
        match.tags.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5">
            {match.tags.map((tag) => (
              <ColorChip key={tag} className="bg-muted/40 text-muted-foreground">{tag}</ColorChip>
            ))}
          </div>
        ) : undefined
      }
    >
      {(showProfile || showId) && (
        <>
          {showProfile && <IntegrationFact label="Profile">{match.qualityProfileName}</IntegrationFact>}
          {showId && (
            <IntegrationFact label={`${match.matchedVia} ID`}>
              <span className="font-mono text-xs text-foreground/80">{match.externalId}</span>
            </IntegrationFact>
          )}
        </>
      )}
    </IntegrationCard>
  );
}
