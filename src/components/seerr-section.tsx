"use client";

import { Button } from "@/components/ui/button";
import { ColorChip } from "@/components/color-chip";
import { ExternalLink } from "lucide-react";
import { cn } from "@/lib/utils";
import { QualityChip } from "@/components/quality-chips";
import { INTEGRATION_APP_STYLES } from "@/lib/theme/integration-colors";

export interface SeerrRequestSummary {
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

const SEERR_TYPE_STYLE = INTEGRATION_APP_STYLES.seerr;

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

function SeerrDetailRow({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3 border-b border-border/30 py-1.5 last:border-0">
      <span className="text-xs uppercase tracking-wide text-muted-foreground">{label}</span>
      <span className="truncate text-right text-sm font-medium">{value}</span>
    </div>
  );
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

  return (
    <div className="rounded-xl border border-white/6 bg-muted/30 p-5 shadow-[inset_0_1px_0_oklch(1_0_0/3%)] space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", SEERR_TYPE_STYLE.dot)} aria-hidden />
          <p className="truncate text-sm font-semibold">{match.instanceName}</p>
        </div>
        {match.seerrUrl && (
          <Button
            variant="ghost"
            size="icon-sm"
            asChild
            title="Open in Seerr"
            className="-mr-1.5 shrink-0 text-muted-foreground hover:text-foreground"
          >
            <a
              href={match.seerrUrl}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={`Open ${match.instanceName} in Seerr`}
            >
              <ExternalLink className="h-3.5 w-3.5" />
            </a>
          </Button>
        )}
      </div>

      <div className="text-sm">
        {mediaStatusStyle && (
          <SeerrDetailRow
            label="Media Status"
            value={<ColorChip className={cn("text-[10px] font-medium", mediaStatusStyle.classes)}>{mediaStatusStyle.label}</ColorChip>}
          />
        )}
        {mediaStatus4kStyle && (
          <SeerrDetailRow
            label="4K Media Status"
            value={<ColorChip className={cn("text-[10px] font-medium", mediaStatus4kStyle.classes)}>{mediaStatus4kStyle.label}</ColorChip>}
          />
        )}
        {(requestStatusStyle || has4k) && (
          <SeerrDetailRow
            label="Request Status"
            value={
              <span className="flex items-center justify-end gap-1.5">
                {requestStatusStyle && (
                  <ColorChip className={cn("text-[10px] font-medium", requestStatusStyle.classes)}>{requestStatusStyle.label}</ColorChip>
                )}
                {has4k && <QualityChip chip={{ category: "resolution", label: "4K" }} title="4K request" />}
              </span>
            }
          />
        )}
        <SeerrDetailRow
          label={requestCount === 1 ? "Request" : "Requests"}
          value={requestCount}
        />
        <SeerrDetailRow
          label="Requested By"
          value={<span title={requesters.full}>{requesters.display}</span>}
        />
        {firstRequested && (
          <SeerrDetailRow
            label={requestCount === 1 ? "Requested" : "First Requested"}
            value={formatDate(firstRequested)}
          />
        )}
        <SeerrDetailRow
          label={`${match.matchedVia} ID`}
          value={<span className="font-mono text-xs text-foreground/80">{match.externalId}</span>}
        />
      </div>
    </div>
  );
}
