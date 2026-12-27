"use client";

import Link from "next/link";
import { Layers } from "lucide-react";
import { ColorChip } from "@/components/color-chip";
import { DotSeparated } from "@/components/dot-separated";
import { QualityChips } from "@/components/quality-chips";
import { formatChannels, formatDuration, formatFileSize } from "@/lib/format";
import { detailPanelUrl, toDetailPanelMediaType } from "@/lib/media/detail-panel-item";
import { qualityChips } from "@/lib/media/quality-chips";
import { versionTitle, type MediaVersion } from "@/lib/media/versions";

/** A version's figures on one line; what the server did not report is left out. */
function versionFacts(version: MediaVersion): string[] {
  return [
    version.videoCodec?.toUpperCase(),
    version.audioCodec && [version.audioCodec.toUpperCase(), version.audioChannels && formatChannels(version.audioChannels)].filter(Boolean).join(" "),
    version.container?.toUpperCase(),
    version.fileSize && formatFileSize(version.fileSize),
    version.duration && formatDuration(version.duration),
    version.videoBitrate && `${(version.videoBitrate / 1000).toFixed(1)} Mbps`,
  ].filter((fact): fact is string => !!fact);
}

/**
 * Every version of a title: the files of this item, then its copies stored as
 * items of their own (a Plex edition, a 4K library, another server). Nothing
 * for a title with one version.
 */
export function MediaVersions({
  itemId,
  mediaType,
  versions,
}: {
  itemId: string;
  mediaType: string;
  versions: MediaVersion[] | undefined;
}) {
  if (!versions || versions.length < 2) return null;
  const total = versions.reduce((sum, v) => sum + Number(v.fileSize ?? 0), 0);
  const isTrack = mediaType === "MUSIC";
  return (
    <section className="rounded-xl border border-white/6 bg-card p-5 shadow-[var(--shadow-card)]" data-testid="media-versions">
      <h3 className="eyebrow flex items-center gap-1.5">
        <Layers className="h-3.5 w-3.5" />
        Versions
        <span className="ml-auto normal-case tabular-nums">
          {versions.length}
          {total > 0 && ` · ${formatFileSize(String(total))}`}
        </span>
      </h3>
      <ul className="mt-2">
        {versions.map((version) => {
          const own = version.mediaItemId === itemId;
          return (
            <li key={version.id} className="space-y-1.5 border-b border-border/30 py-3 last:border-0 last:pb-0">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                {own ? (
                  <span className="text-sm font-medium">{versionTitle(version)}</span>
                ) : (
                  <Link
                    href={detailPanelUrl(toDetailPanelMediaType(mediaType), version.mediaItemId, false)}
                    className="text-sm font-medium hover:underline"
                  >
                    {versionTitle(version)}
                  </Link>
                )}
                {own && version.isMain && <ColorChip className="border-border text-muted-foreground">Main</ColorChip>}
                <QualityChips chips={qualityChips(version, isTrack ? "music" : "video")} className="ml-auto" />
              </div>
              <DotSeparated className="font-mono text-[11.5px] text-muted-foreground">{versionFacts(version)}</DotSeparated>
              <p className="text-xs text-muted-foreground">
                {version.serverName} · {version.libraryTitle}
              </p>
              {version.filePath && (
                <p className="wrap-break-word font-mono text-[11px] leading-relaxed text-foreground/60">{version.filePath}</p>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
