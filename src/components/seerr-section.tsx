"use client";

import { ColorChip } from "@/components/color-chip";
import { QualityChip } from "@/components/quality-chips";
import { IntegrationCard, IntegrationFact } from "@/components/integration-card";

interface SeerrRequestSummary {
  id: number;
  status: number;
  is4k: boolean;
  requestedBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface SeerrMatch {
  instanceId: string;
  instanceName: string;
  matchedVia: "TMDB" | "TVDB";
  externalId: string;
  seerrUrl: string | null;
  /** Standard copy's status, when any request is a non-4K one. */
  mediaStatus: number | null;
  /** 4K copy's status, when any request is a 4K one. */
  mediaStatus4k: number | null;
  requests: SeerrRequestSummary[];
}

export interface SeerrInfoResponse {
  matches: SeerrMatch[];
}

const STATUS_TONES = {
  amber: "border-amber/25 bg-amber-dim text-amber",
  sky: "border-sky/25 bg-sky-dim text-sky",
  green: "border-green/25 bg-green-dim text-green",
  red: "border-red/25 bg-red-dim text-red",
  neutral: "bg-muted/40 text-muted-foreground",
} as const;

// Seerr MediaStatus: 1=UNKNOWN, 2=PENDING, 3=PROCESSING, 4=PARTIALLY_AVAILABLE,
// 5=AVAILABLE, 6=BLOCKLISTED, 7=DELETED (legacy Overseerr used 6 for DELETED)
const MEDIA_STATUS_STYLES: Record<number, { label: string; classes: string }> = {
  1: { label: "Unknown", classes: STATUS_TONES.neutral },
  2: { label: "Pending", classes: STATUS_TONES.amber },
  3: { label: "Processing", classes: STATUS_TONES.sky },
  4: { label: "Partial", classes: STATUS_TONES.sky },
  5: { label: "Available", classes: STATUS_TONES.green },
  6: { label: "Blocklisted", classes: STATUS_TONES.neutral },
  7: { label: "Deleted", classes: STATUS_TONES.red },
};

// Seerr MediaRequestStatus: 1=PENDING, 2=APPROVED, 3=DECLINED, 4=FAILED, 5=COMPLETED.
// Seerr moves an approved request to COMPLETED once its media arrives, so
// COMPLETED is the usual status of anything requested that is in the library.
const REQUEST_STATUS_STYLES: Record<number, { label: string; classes: string }> = {
  1: { label: "Pending", classes: STATUS_TONES.amber },
  2: { label: "Approved", classes: STATUS_TONES.green },
  3: { label: "Declined", classes: STATUS_TONES.red },
  4: { label: "Failed", classes: STATUS_TONES.red },
  5: { label: "Completed", classes: STATUS_TONES.green },
};

const MIXED_REQUEST_STATUS_STYLE = {
  label: "Mixed",
  classes: STATUS_TONES.neutral,
};

function formatDate(value: string | null): string {
  if (!value) return "—";
  const date = new Date(value);
  if (isNaN(date.getTime())) return "—";
  return date.toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" });
}

function summarizeRequesters(requests: SeerrRequestSummary[]): { display: string; full: string } {
  const unique = Array.from(new Set(requests.map((r) => r.requestedBy)));
  if (unique.length === 0) return { display: "—", full: "" };
  if (unique.length <= 2) return { display: unique.join(", "), full: unique.join(", ") };
  return { display: `${unique.slice(0, 2).join(", ")} +${unique.length - 2}`, full: unique.join(", ") };
}

function earliestDate(requests: SeerrRequestSummary[]): string | null {
  let earliest: string | null = null;
  for (const r of requests) {
    if (!r.createdAt) continue;
    if (!earliest || r.createdAt < earliest) earliest = r.createdAt;
  }
  return earliest;
}

export function SeerrInstanceCard({ match }: { match: SeerrMatch }) {
  const requesters = summarizeRequesters(match.requests);
  const firstRequested = earliestDate(match.requests);
  const requestCount = match.requests.length;
  const has4k = match.requests.some((r) => r.is4k);

  // If every request has the same status, show that single status. Otherwise show "Mixed".
  const statusValues = new Set(match.requests.map((r) => r.status));
  const aggregatedRequestStatus = statusValues.size === 1 ? [...statusValues][0] : null;
  const requestStatusStyle =
    statusValues.size > 1
      ? MIXED_REQUEST_STATUS_STYLE
      : aggregatedRequestStatus !== null
        ? REQUEST_STATUS_STYLES[aggregatedRequestStatus] ?? null
        : null;

  const mediaStatusStyle = match.mediaStatus != null ? MEDIA_STATUS_STYLES[match.mediaStatus] : null;
  const mediaStatus4kStyle = match.mediaStatus4k != null ? MEDIA_STATUS_STYLES[match.mediaStatus4k] : null;

  // Undefined, not an empty fragment, when there is no status to show.
  const status =
    mediaStatusStyle || mediaStatus4kStyle ? (
      <>
        {mediaStatusStyle && (
          <ColorChip className={mediaStatusStyle.classes} title="Media status">{mediaStatusStyle.label}</ColorChip>
        )}
        {mediaStatus4kStyle && (
          <ColorChip className={mediaStatus4kStyle.classes} title="4K media status">4K {mediaStatus4kStyle.label}</ColorChip>
        )}
      </>
    ) : undefined;

  return (
    <IntegrationCard
      app="seerr"
      instanceName={match.instanceName}
      href={match.seerrUrl}
      status={status}
    >
      {(requestStatusStyle || has4k) && (
        <IntegrationFact label="Request">
          <span className="inline-flex items-center justify-end gap-1.5">
            {requestStatusStyle && (
              <ColorChip className={requestStatusStyle.classes}>{requestStatusStyle.label}</ColorChip>
            )}
            {has4k && <QualityChip chip={{ category: "resolution", label: "4K" }} title="4K request" />}
          </span>
        </IntegrationFact>
      )}
      <IntegrationFact label="Requested By">
        <span title={requesters.full}>{requesters.display}</span>
      </IntegrationFact>
      {firstRequested && (
        <IntegrationFact label={requestCount === 1 ? "Requested" : "First Request"}>{formatDate(firstRequested)}</IntegrationFact>
      )}
      {requestCount > 1 && <IntegrationFact label="Requests">{requestCount}</IntegrationFact>}
      <IntegrationFact label={`${match.matchedVia} ID`}>
        <span className="font-mono text-xs text-foreground/80">{match.externalId}</span>
      </IntegrationFact>
    </IntegrationCard>
  );
}
