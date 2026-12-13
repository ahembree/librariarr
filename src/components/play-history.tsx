"use client";

import { useCallback, useEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import {
  detailPrefetch,
  mediaPlaysUrl,
  mediaPlayViewersUrl,
  PLAY_HISTORY_PAGE_SIZE,
  PLAY_HISTORY_VIEWER_PAGE_SIZE,
} from "@/lib/media/detail-prefetch";
import Link from "next/link";
import {
  ChevronRight,
  CircleCheck,
  CircleDashed,
  History,
  Info,
  Monitor,
  MonitorPlay,
  Repeat,
} from "lucide-react";
import { ColorChip } from "@/components/color-chip";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { PaginationControls } from "@/components/pagination-controls";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { intentHandlers } from "@/lib/intent-prefetch";
import { SectionHeading } from "@/components/media-detail-parts";
import { formatDurationClock, formatRelativeDate, formatWatchedAt } from "@/lib/format";
import { decisionChipClass, streamDecision } from "@/lib/media/stream-decision";
import { SERVER_TYPE_STYLES, DEFAULT_SERVER_STYLE } from "@/lib/server-styles";
import { cn } from "@/lib/utils";
import { UserAvatar, mediaServerAvatarUrl } from "@/components/user-avatar";

/** How many plays one page shows; the footer steps between pages. */
const PAGE_SIZE = PLAY_HISTORY_PAGE_SIZE;
/** How many viewers one page lists. */
const VIEWER_PAGE_SIZE = PLAY_HISTORY_VIEWER_PAGE_SIZE;
/** How many plays one page of the View All dialog shows. */
const ALL_PLAYS_PAGE_SIZE = 25;

interface WatchHistoryRow {
  id: string;
  serverUsername: string;
  watchedAt: string | null;
  deviceName: string | null;
  platform: string | null;
  /**
   * Everything from `source` down is the Tracearr detail. `source` is
   * `"NATIVE"` (the media-server scan, which knows only who/when/what) or
   * `"TRACEARR"` (an imported play event). Every other field here is null on a
   * native row, and the row renders each only when present — so a native play
   * shows none of them.
   */
  source: string;
  sourceEventId: string | null;
  referenceId: string | null;
  /** Crossed Tracearr's per-media-type completion threshold. */
  watched: boolean | null;
  percentComplete: number | null;
  state: string | null;
  progressMs: number | null;
  durationMs: number | null;
  totalDurationMs: number | null;
  segmentCount: number | null;
  stoppedAt: string | null;
  player: string | null;
  product: string | null;
  isTranscode: boolean | null;
  videoDecision: string | null;
  audioDecision: string | null;
  /** kbps. */
  bitrate: number | null;
  resolution: string | null;
  sourceVideoCodec: string | null;
  sourceAudioCodec: string | null;
  streamVideoCodec: string | null;
  streamAudioCodec: string | null;
  /**
   * Stored JSON, written verbatim by the importer — typed `unknown` and read
   * structurally (see `asObject`), because a shape this component can't
   * guarantee must degrade to "not shown" rather than throw.
   */
  transcodeInfo: unknown;
  subtitleInfo: unknown;
  streamQuality: unknown;
  mediaItem: {
    id: string;
    title: string;
    /** Drives whether the row links out — only an episode has a page to go to. */
    type: string;
    parentTitle: string | null;
    seasonNumber: number | null;
    episodeNumber: number | null;
  };
  server: { id: string; name: string; type: string };
}

interface WatchHistoryResponse {
  items: WatchHistoryRow[];
  pagination: { page: number; limit: number; hasMore: boolean; totalCount: number };
}

interface PlayHistoryProps {
  /**
   * Scope to ONE media item — a movie, a track, or any single row. Takes
   * precedence over the series props below and switches the fetch to
   * `/api/media/[id]/plays`.
   *
   * Series pages scope by series identity instead, because a show's history is
   * the union of its episodes' plays across every server holding it.
   */
  mediaItemId?: string | null;
  /**
   * Series identity (see src/lib/media/series-key.ts) — the preferred way to
   * scope the history, so two same-titled shows don't blend. Falls back to
   * `parentTitle` when absent (legacy callers). At least one is required.
   */
  seriesKey?: string | null;
  /** Series name — the `parentTitle` every episode row carries. Fallback identifier. */
  parentTitle?: string | null;
  /** Restrict to one season. Omit for the whole series. */
  seasonNumber?: number | null;
  /** Restrict to one episode (with `seasonNumber`). Omit for all episodes. */
  episodeNumber?: number | null;
  /** Restrict to one server; omit to merge history across every server. */
  serverId?: string | null;
  /** Section heading. */
  heading?: string;
  /**
   * These rows are all the same episode — the one whose page this is. The
   * episode is still named on every row (so a play says exactly what was
   * watched), but as plain text rather than a link back to the page you are
   * already on.
   */
  currentEpisode?: boolean;
  /**
   * The item whose page this is, when scoping by `mediaItemId`. Every row is
   * then that same item, so naming it on each play would just repeat the page
   * heading — the row leads with the user instead.
   */
  singleItem?: boolean;
  /** Bump to refetch — e.g. on a `sync:completed` realtime event. */
  refreshKey?: number;
  /**
   * `section` (default): a full-width block under a series/season page.
   * `card`: one of the detail cards in `MediaDetailContent`'s grid — the
   * episode page passes it through `historySection` so this per-play list
   * *is* the episode's Watch History card, rather than a second section
   * beneath the per-user aggregate showing the same plays.
   */
  variant?: "section" | "card";
  /**
   * With `variant="card"`: head the card with the page's section heading
   * (`<h2>`, above the card) instead of the card's own small label — for a full
   * detail page, whose other sections are headed the same way.
   */
  sectionHeading?: boolean;
}

function episodeLabel(row: WatchHistoryRow): string | null {
  const { seasonNumber, episodeNumber } = row.mediaItem;
  if (seasonNumber == null || episodeNumber == null) return null;
  return `S${String(seasonNumber).padStart(2, "0")}E${String(episodeNumber).padStart(2, "0")}`;
}

function formatPlayCount(count: number): string {
  return `${count.toLocaleString()} ${count === 1 ? "play" : "plays"}`;
}

/**
 * Tracearr reports the stream bitrate in kbps. `src/lib/format.ts` has no
 * bitrate helper (it deals in bytes and durations), so this mirrors the Stream
 * Manager's own kbps→Mbps formatting — a stream should read the same in its
 * history as it did live.
 */
function formatBitrate(kbps: number): string {
  if (kbps >= 1000) return `${(kbps / 1000).toFixed(1)} Mbps`;
  return `${kbps} kbps`;
}

/** Tracearr's enums arrive lower-case ("playing", "stopped"). */
function titleCase(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

/**
 * The three JSON columns (`transcodeInfo`, `subtitleInfo`, `streamQuality`) are
 * stored exactly as the importer assembled them, so they are read
 * *structurally* rather than cast to a compile-time shape: a row written by an
 * older build, or a field Tracearr stops sending, has to degrade to "not
 * shown" instead of throwing inside a render.
 */
function asObject(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * First non-null value among `keys`. Tracearr's nested detail objects are
 * camelCase (`containerDecision`, `dynamicRange`) while its top-level history
 * fields are snake_case, and the `streamQuality` bundle is assembled from the
 * latter — so every lookup into it accepts either spelling rather than
 * silently rendering an empty popover if the two ever disagree.
 */
function pick(source: Record<string, unknown> | null, ...keys: string[]): unknown {
  if (!source) return undefined;
  for (const key of keys) {
    if (source[key] != null) return source[key];
  }
  return undefined;
}

function asText(value: unknown): string | null {
  if (typeof value === "string") return value.trim() || null;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asBool(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

/** Tracearr's decision enum → the vocabulary the Stream Manager already uses. */
const DECISION_LABELS: Record<string, string> = {
  directplay: "Direct play",
  copy: "Copy",
  transcode: "Transcode",
};

function decisionLabel(value: unknown): string | null {
  const text = asText(value);
  if (!text) return null;
  return DECISION_LABELS[text] ?? titleCase(text);
}

/** Prefer Tracearr's own display string ("H.264", "TrueHD") over the raw codec id. */
function codecLabel(display: unknown, codec: string | null): string | null {
  return asText(display) ?? (codec ? codec.toUpperCase() : null);
}

/** Tracearr sends framerate as a free string ("23.976", "24p"); only label a bare number. */
function framerateLabel(value: unknown): string | null {
  const text = asText(value);
  if (!text) return null;
  return /^[\d.]+$/.test(text) ? `${text} fps` : text;
}

/** "5.1" when the server said so, else a raw channel count. */
function channelsLabel(display: unknown, channels: unknown): string | null {
  const text = asText(display);
  if (text) return text;
  const count = asNumber(channels);
  return count != null ? `${count} ch` : null;
}

/** " · "-joined non-empty parts, or null when nothing is known. */
function joinParts(parts: Array<string | null | undefined>): string | null {
  const kept = parts.filter((part): part is string => !!part);
  return kept.length > 0 ? kept.join(" · ") : null;
}

interface Completion {
  /** 0-100, rounded. Null when neither the percentage nor a position/runtime pair is known. */
  percent: number | null;
  /** Did the play cross Tracearr's completion threshold — and do we even know? */
  state: "watched" | "partial" | "unknown";
}

/**
 * How far the play got.
 *
 * `percentComplete` is Tracearr's headline figure and is authoritative — it is
 * computed per media type and can be non-null when the position/runtime pair
 * is not — so the pair is only used as a fallback, and nothing is shown when
 * neither is available.
 *
 * `watched` is the separate question of whether the play crossed the
 * completion threshold. An unfinished play is labelled "Partial": it is a
 * perfectly ordinary play that stopped early, so the label must not read as an
 * error or a deletion. The watch-state reconcile — not this card — is what
 * ignores such a row.
 */
function completion(row: WatchHistoryRow): Completion | null {
  const derived =
    row.progressMs != null && row.totalDurationMs != null && row.totalDurationMs > 0
      ? (row.progressMs / row.totalDurationMs) * 100
      : null;
  const raw = row.percentComplete ?? derived;
  const state = row.watched == null ? "unknown" : row.watched ? "watched" : "partial";
  if (raw == null && state === "unknown") return null;
  return {
    percent: raw == null ? null : Math.max(0, Math.min(100, Math.round(raw))),
    state,
  };
}

/**
 * Player is the client app ("Plex for Apple TV"), product the branded product
 * name — often the same string, so the duplicate is collapsed rather than
 * printed twice.
 */
function playerLabel(row: WatchHistoryRow): string | null {
  const parts = [row.player, row.product]
    .map((part) => part?.trim() || null)
    .filter((part): part is string => !!part);
  return joinParts([...new Set(parts)]);
}

/** A `label: value` pair in the details popover. */
interface DetailRow {
  label: string;
  value: string;
}

export interface DetailSection {
  title: string;
  rows: DetailRow[];
}

/** Drops the entries with no value, so a section is only as long as its data. */
function detailRows(entries: Array<[string, string | null]>): DetailRow[] {
  return entries
    .filter((entry): entry is [string, string] => !!entry[1])
    .map(([label, value]) => ({ label, value }));
}

/**
 * The deep detail behind the row's "Details" popover — everything too granular
 * for the secondary line: the full source→stream video/audio chain from
 * `streamQuality`, the transcode reasoning from `transcodeInfo`, and
 * `subtitleInfo`. Empty sections are dropped, so a row with no Tracearr detail
 * produces no popover at all.
 */
function buildDetailSections(row: WatchHistoryRow): DetailSection[] {
  const quality = asObject(row.streamQuality);
  const sourceVideo = asObject(pick(quality, "source_video_details", "sourceVideoDetails"));
  const sourceAudio = asObject(pick(quality, "source_audio_details", "sourceAudioDetails"));
  const streamVideo = asObject(pick(quality, "stream_video_details", "streamVideoDetails"));
  const streamAudio = asObject(pick(quality, "stream_audio_details", "streamAudioDetails"));
  const transcode = asObject(row.transcodeInfo);
  const subtitle = asObject(row.subtitleInfo);

  const sourceWidth = asNumber(pick(quality, "source_video_width", "sourceVideoWidth"));
  const sourceHeight = asNumber(pick(quality, "source_video_height", "sourceVideoHeight"));
  const streamWidth = asNumber(pick(streamVideo, "width"));
  const streamHeight = asNumber(pick(streamVideo, "height"));
  const sourceBitrate = asNumber(pick(sourceVideo, "bitrate"));
  const streamBitrate = asNumber(pick(streamVideo, "bitrate"));
  const sourceAudioBitrate = asNumber(pick(sourceAudio, "bitrate"));
  const streamAudioBitrate = asNumber(pick(streamAudio, "bitrate"));

  const sourceContainer = asText(pick(transcode, "sourceContainer", "source_container"));
  const streamContainer = asText(pick(transcode, "streamContainer", "stream_container"));
  const hwDecode = asText(pick(transcode, "hwDecoding", "hw_decoding"));
  const hwEncode = asText(pick(transcode, "hwEncoding", "hw_encoding"));
  const hwRequested = asBool(pick(transcode, "hwRequested", "hw_requested"));
  const speed = asNumber(pick(transcode, "speed"));
  const throttled = asBool(pick(transcode, "throttled"));
  const reasons = pick(transcode, "reasons");
  const forced = asBool(pick(subtitle, "forced"));

  const sections: DetailSection[] = [
    {
      title: "Playback",
      rows: detailRows([
        ["State", row.state ? titleCase(row.state) : null],
        // Watch time is time actually spent playing, summed over the resume
        // chain; position/runtime is where in the item the play stopped.
        ["Watch time", row.durationMs != null ? formatDurationClock(row.durationMs) : null],
        [
          "Position",
          row.progressMs != null
            ? [
                formatDurationClock(row.progressMs),
                row.totalDurationMs != null ? formatDurationClock(row.totalDurationMs) : null,
              ]
                .filter(Boolean)
                .join(" / ")
            : null,
        ],
        ["Sessions", row.segmentCount != null ? String(row.segmentCount) : null],
        ["Ended", row.stoppedAt ? formatWatchedAt(row.stoppedAt) : null],
        ["Player", playerLabel(row)],
        // Provenance, deliberately suppressed for NATIVE: a native row must
        // produce NO section at all, or every one of them would grow a
        // "Details" popover holding a single uninformative line.
        ["Recorded by", row.source === "NATIVE" ? null : titleCase(row.source.toLowerCase())],
      ]),
    },
    {
      title: "Video",
      rows: detailRows([
        ["Decision", decisionLabel(row.videoDecision)],
        [
          "Source",
          joinParts([
            codecLabel(
              pick(quality, "source_video_codec_display", "sourceVideoCodecDisplay"),
              row.sourceVideoCodec,
            ),
            sourceWidth != null && sourceHeight != null ? `${sourceWidth}×${sourceHeight}` : null,
            asText(pick(sourceVideo, "dynamicRange", "dynamic_range")),
            framerateLabel(pick(sourceVideo, "framerate")),
            sourceBitrate != null ? formatBitrate(sourceBitrate) : null,
          ]),
        ],
        [
          "Stream",
          joinParts([
            codecLabel(
              pick(quality, "stream_video_codec_display", "streamVideoCodecDisplay"),
              row.streamVideoCodec,
            ),
            streamWidth != null && streamHeight != null ? `${streamWidth}×${streamHeight}` : null,
            asText(pick(streamVideo, "dynamicRange", "dynamic_range")),
            framerateLabel(pick(streamVideo, "framerate")),
            streamBitrate != null ? formatBitrate(streamBitrate) : null,
          ]),
        ],
      ]),
    },
    {
      title: "Audio",
      rows: detailRows([
        ["Decision", decisionLabel(row.audioDecision)],
        [
          "Source",
          joinParts([
            codecLabel(
              pick(quality, "source_audio_codec_display", "sourceAudioCodecDisplay"),
              row.sourceAudioCodec,
            ),
            channelsLabel(
              pick(quality, "audio_channels_display", "audioChannelsDisplay"),
              pick(quality, "source_audio_channels", "sourceAudioChannels"),
            ),
            asText(pick(sourceAudio, "channelLayout", "channel_layout")),
            asText(pick(sourceAudio, "language")),
            sourceAudioBitrate != null ? formatBitrate(sourceAudioBitrate) : null,
          ]),
        ],
        [
          "Stream",
          joinParts([
            codecLabel(
              pick(quality, "stream_audio_codec_display", "streamAudioCodecDisplay"),
              row.streamAudioCodec,
            ),
            channelsLabel(null, pick(streamAudio, "channels")),
            asText(pick(streamAudio, "language")),
            streamAudioBitrate != null ? formatBitrate(streamAudioBitrate) : null,
          ]),
        ],
      ]),
    },
    {
      title: "Transcode",
      rows: detailRows([
        [
          "Container",
          joinParts([
            decisionLabel(pick(transcode, "containerDecision", "container_decision")),
            sourceContainer && streamContainer
              ? `${sourceContainer} → ${streamContainer}`
              : (sourceContainer ?? streamContainer),
          ]),
        ],
        [
          "Hardware",
          // Only report what the server actually said. The Stream Manager makes
          // the same distinction: "no hardware encoder named" is not proof of a
          // software encode, so an absent name says "not requested" at most.
          joinParts([
            hwDecode ? `decode ${hwDecode}` : null,
            hwEncode ? `encode ${hwEncode}` : null,
          ]) ?? (hwRequested == null ? null : hwRequested ? "Requested" : "Not requested"),
        ],
        ["Speed", speed != null ? `${speed.toFixed(1)}×` : null],
        ["Throttled", throttled == null ? null : throttled ? "Yes" : "No"],
        [
          "Reasons",
          Array.isArray(reasons)
            ? (reasons
                .map(asText)
                .filter((reason): reason is string => !!reason)
                .join(", ") || null)
            : null,
        ],
      ]),
    },
    {
      title: "Subtitles",
      rows: detailRows([
        ["Decision", decisionLabel(pick(subtitle, "decision"))],
        ["Codec", asText(pick(subtitle, "codec"))?.toUpperCase() ?? null],
        ["Language", asText(pick(subtitle, "language"))],
        ["Forced", forced == null ? null : forced ? "Yes" : "No"],
      ]),
    },
  ];

  return sections.filter((section) => section.rows.length > 0);
}

/** Delay before a mouse hover opens, or leaving closes, the stream detail. */
const HOVER_DELAY_MS = 150;

/**
 * The row's deep stream detail. A Popover, not a HoverCard: a HoverCard never
 * opens on touch, so a phone could not read it. A tap, click, Enter or Space
 * toggles it; a mouse hover also opens it and leaving closes it. A click on a
 * hover-opened popover pins it open rather than closing it, and a click-opened
 * one ignores the mouse leaving.
 */
export function StreamDetailPopover({ sections }: { sections: DetailSection[] }) {
  const [open, setOpen] = useState(false);
  const openRef = useRef(false);
  /** How the open popover was opened: only a hover-opened one closes on leave. */
  const openedBy = useRef<"hover" | "click" | null>(null);
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearHoverTimer = useCallback(() => {
    if (hoverTimer.current) {
      clearTimeout(hoverTimer.current);
      hoverTimer.current = null;
    }
  }, []);

  useEffect(() => clearHoverTimer, [clearHoverTimer]);

  const apply = useCallback((next: boolean, source: "hover" | "click") => {
    openRef.current = next;
    openedBy.current = next ? source : null;
    setOpen(next);
  }, []);

  const hoverTo = useCallback(
    (next: boolean) => (event: ReactPointerEvent) => {
      if (event.pointerType !== "mouse") return;
      clearHoverTimer();
      if (next) {
        // Already open (moving from the trigger onto the content): just keep it.
        if (openRef.current) return;
        hoverTimer.current = setTimeout(() => apply(true, "hover"), HOVER_DELAY_MS);
      } else if (openedBy.current === "hover") {
        hoverTimer.current = setTimeout(() => apply(false, "hover"), HOVER_DELAY_MS);
      }
    },
    [apply, clearHoverTimer],
  );

  const handleTriggerClick = useCallback(
    (event: ReactMouseEvent) => {
      if (openRef.current && openedBy.current === "hover") {
        // Radix skips its toggle when the click is default-prevented: pin instead.
        event.preventDefault();
        clearHoverTimer();
        openedBy.current = "click";
      }
    },
    [clearHoverTimer],
  );

  const handleOpenChange = useCallback(
    (next: boolean) => {
      clearHoverTimer();
      apply(next, "click");
    },
    [apply, clearHoverTimer],
  );

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label="Stream details"
          onPointerEnter={hoverTo(true)}
          onPointerLeave={hoverTo(false)}
          onClick={handleTriggerClick}
          className="inline-flex shrink-0 items-center gap-1 rounded text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          <Info className="h-3 w-3" />
          Details
        </button>
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align="end"
        sideOffset={6}
        // Keep clear of the screen edges (and a phone's status bar / notch):
        // on a phone the popover is taller than the room above the row.
        collisionPadding={8}
        onPointerEnter={hoverTo(true)}
        onPointerLeave={hoverTo(false)}
        onOpenAutoFocus={(event) => event.preventDefault()}
        // Esc closes only this popover: Radix listens in the capture phase, so
        // stopping it here keeps the side panel's document Esc handler from
        // closing the whole panel too.
        onEscapeKeyDown={(event) => event.stopPropagation()}
        className="w-72 max-w-[calc(100vw-2rem)] space-y-3 duration-200"
      >
        {sections.map((section) => (
          <div key={section.title} className="space-y-0.5">
            <p className="eyebrow">
              {section.title}
            </p>
            {section.rows.map((detail) => (
              <div key={detail.label} className="flex items-baseline justify-between gap-3">
                <span className="shrink-0 text-[11px] text-muted-foreground">{detail.label}</span>
                <span className="min-w-0 break-words text-right font-mono text-[11px] text-foreground">
                  {detail.value}
                </span>
              </div>
            ))}
          </div>
        ))}
      </PopoverContent>
    </Popover>
  );
}

/**
 * The compact secondary line of Tracearr detail: completion, the stream
 * decision, the player, resolution/bitrate, a resume count, and everything
 * finer-grained behind one "Details" popover.
 *
 * Returns null when the row carries none of it — which is every NATIVE row, so
 * a native play renders no extra markup.
 */
function PlaybackMeta({ row, className }: { row: WatchHistoryRow; className?: string }) {
  // The transcode-vs-direct-play badge, on the Stream Manager's rule; null on a native row.
  const decision = streamDecision(row);
  const progress = completion(row);
  const player = playerLabel(row);
  const stream = joinParts([
    row.resolution,
    row.bitrate != null ? formatBitrate(row.bitrate) : null,
  ]);
  // `segmentCount` is the ONLY signal that a play was resumed: a resume folds a
  // new segment into the same record, and `referenceId` — documented as the
  // chain key — currently just equals `sourceEventId`, so it groups nothing.
  const segments = row.segmentCount != null && row.segmentCount > 1 ? row.segmentCount : null;
  const sections = buildDetailSections(row);

  if (!decision && !progress && !player && !stream && segments == null && sections.length === 0) {
    return null;
  }

  return (
    <div
      className={cn(
        "flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground",
        className,
      )}
    >
      {progress && (
        <span
          className={cn(
            "flex shrink-0 items-center gap-1 font-medium tabular-nums",
            progress.state === "partial" && "text-sky",
            progress.state === "watched" && "text-green",
          )}
          title={
            progress.state === "partial"
              ? "Stopped before the end — a partial play"
              : progress.state === "watched"
                ? "Played far enough to count as watched"
                : undefined
          }
        >
          {progress.state === "partial" ? (
            <CircleDashed className="h-3 w-3 shrink-0" />
          ) : progress.state === "watched" ? (
            <CircleCheck className="h-3 w-3 shrink-0" />
          ) : null}
          {[
            progress.percent != null ? `${progress.percent}%` : null,
            progress.state === "partial" ? "Partial" : progress.state === "watched" ? "Watched" : null,
          ]
            .filter(Boolean)
            .join(" ")}
        </span>
      )}
      {decision && <ColorChip className={decisionChipClass(decision.kind)}>{decision.label}</ColorChip>}
      {player && (
        <span className="flex min-w-0 items-center gap-1" title={player}>
          <MonitorPlay className="h-3 w-3 shrink-0" />
          <span className="max-w-[10rem] truncate">{player}</span>
        </span>
      )}
      {stream && <span className="shrink-0 font-mono tabular-nums">{stream}</span>}
      {segments != null && (
        <span
          className="flex shrink-0 items-center gap-1"
          title={`Played across ${segments} sessions — the play was resumed`}
        >
          <Repeat className="h-3 w-3" />
          resumed &times;{segments}
        </span>
      )}
      {sections.length > 0 && <StreamDetailPopover sections={sections} />}
    </div>
  );
}

interface PlayRowProps {
  row: WatchHistoryRow;
  /** Render the episode as plain text instead of a self-link (see the prop). */
  currentEpisode: boolean;
  /** Every row is the item whose page this is — omit the title line entirely. */
  singleItem: boolean;
  /** Only worth naming the server when the plays actually span more than one. */
  multiServer: boolean;
  /** Under a viewer's heading: their avatar and name would repeat it. */
  hideViewer?: boolean;
}

function PlayRow({ row, currentEpisode, singleItem, multiServer, hideViewer = false }: PlayRowProps) {
  const label = episodeLabel(row);
  const device = row.deviceName || row.platform;
  // Only an episode has somewhere else to go. A movie's or track's own page is
  // where this list already lives, and `/library/series/episode/<id>` would be
  // a 404 for either — the link has to follow the row's type, not the caller's.
  const isEpisode = row.mediaItem.type === "SERIES";

  // Scoped to one item: every row names the same thing, so the title would just
  // repeat the page heading on every line. The user leads instead.
  const episode = singleItem ? null : (
    <div className="flex min-w-0 items-center gap-2">
      {label && (
        <ColorChip className="border-border font-mono text-muted-foreground">{label}</ColorChip>
      )}
      {currentEpisode || !isEpisode ? (
        <span className="truncate font-medium" title={row.mediaItem.title}>
          {row.mediaItem.title}
        </span>
      ) : (
        <Link
          href={`/library/series/episode/${row.mediaItem.id}`}
          className="truncate font-medium hover:text-primary hover:underline"
          title={row.mediaItem.title}
        >
          {row.mediaItem.title}
        </Link>
      )}
    </div>
  );
  const serverChip = multiServer && (
    <ColorChip className={(SERVER_TYPE_STYLES[row.server.type] ?? DEFAULT_SERVER_STYLE).classes}>
      {row.server.name}
    </ColorChip>
  );

  // One shape for every list: the viewer's avatar, who and on what (under the
  // episode when the list spans several), and when — relative first, the
  // exact time beneath it. The when column never shrinks; the middle
  // truncates instead.
  return (
    <li className="flex items-start gap-3 rounded-lg px-3 py-3 text-sm transition-colors hover:bg-white/3">
      {!hideViewer && (
        <UserAvatar
          name={row.serverUsername}
          src={mediaServerAvatarUrl(row.serverUsername, row.server.id)}
          size="lg"
        />
      )}
      <div className="min-w-0 flex-1 space-y-1">
        {episode}
        <div className={cn("flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5", (episode || hideViewer) && "text-xs text-muted-foreground")}>
          {/* Wraps rather than truncates: the name is the row's subject. */}
          {!hideViewer && (
            <span className={cn("min-w-0 [overflow-wrap:anywhere]", episode ? "font-medium text-foreground/85" : "font-semibold")}>
              {row.serverUsername}
            </span>
          )}
          {!episode && !hideViewer && (device || serverChip) && <span className="text-muted-foreground/40" aria-hidden>·</span>}
          {device && (
            <span className={cn("flex min-w-0 items-center gap-1", !episode && !hideViewer && "text-xs text-muted-foreground")} title={device}>
              <Monitor className="h-3 w-3 shrink-0" />
              <span className="max-w-[12rem] truncate">{device}</span>
            </span>
          )}
          {serverChip}
        </div>
        {/* Renders nothing at all for a native row (see PlaybackMeta). */}
        <PlaybackMeta row={row} />
      </div>
      <div className="shrink-0 text-right" title={row.watchedAt ? formatWatchedAt(row.watchedAt) : undefined}>
        {row.watchedAt && (
          <div className="text-[13px] font-medium text-foreground/85">{formatRelativeDate(row.watchedAt)}</div>
        )}
        {/* The exact time stays in the tooltip on a phone, where the column
            would squeeze the row's detail. */}
        <div className={cn("font-mono text-[11px] tabular-nums text-muted-foreground", row.watchedAt && "hidden sm:block")}>
          {formatWatchedAt(row.watchedAt)}
        </div>
      </div>
    </li>
  );
}

interface Viewer {
  username: string;
  server: { id: string; name: string; type: string };
  playCount: number;
  lastWatchedAt: string | null;
}

interface ViewersResponse {
  viewers: Viewer[];
  totalPlays: number;
  pagination: { page: number; limit: number; hasMore: boolean; totalCount: number };
}

/** What the list is scoped to — the props `PlayHistory` takes for it. */
interface PlayScope {
  mediaItemId?: string | null;
  seriesKey?: string | null;
  parentTitle?: string | null;
  seasonNumber?: number | null;
  episodeNumber?: number | null;
  serverId?: string | null;
}

/**
 * The URL for this scope's viewers (`view: "users"`) or one viewer's page of
 * plays. An item id is the narrower and more certain scope, so it wins when
 * both are somehow supplied; for an item it is the URL `prefetchMediaDetail`
 * starts, so a detail page's first read is taken from that request.
 */
function playHistoryUrl(
  scope: PlayScope,
  request:
    | { view: "users"; page: number }
    | { view: "plays"; page: number; username: string; serverId: string }
    | { view: "all"; page: number },
): string {
  if (request.view === "all") {
    // Every viewer's plays in one list, newest first: no `username` filter.
    const params = new URLSearchParams({ page: String(request.page), limit: String(ALL_PLAYS_PAGE_SIZE) });
    if (scope.serverId) params.set("serverId", scope.serverId);
    if (scope.mediaItemId) return `/api/media/${scope.mediaItemId}/plays?${params}`;
    if (scope.seriesKey) params.set("seriesKey", scope.seriesKey);
    else if (scope.parentTitle) params.set("parentTitle", scope.parentTitle);
    if (scope.seasonNumber != null) params.set("seasonNumber", String(scope.seasonNumber));
    if (scope.episodeNumber != null) params.set("episodeNumber", String(scope.episodeNumber));
    return `/api/media/series/watch-history?${params}`;
  }
  if (scope.mediaItemId) {
    return request.view === "users"
      ? mediaPlayViewersUrl(scope.mediaItemId, request.page, scope.serverId ?? undefined)
      : mediaPlaysUrl(scope.mediaItemId, request.page, request.serverId, request.username);
  }
  const params = new URLSearchParams();
  if (request.view === "users") {
    params.set("view", "users");
    params.set("page", String(request.page));
    params.set("limit", String(VIEWER_PAGE_SIZE));
    if (scope.serverId) params.set("serverId", scope.serverId);
  } else {
    params.set("page", String(request.page));
    params.set("limit", String(PAGE_SIZE));
    params.set("serverId", request.serverId);
    params.set("username", request.username);
  }
  if (scope.seriesKey) params.set("seriesKey", scope.seriesKey);
  else if (scope.parentTitle) params.set("parentTitle", scope.parentTitle);
  if (scope.seasonNumber != null) params.set("seasonNumber", String(scope.seasonNumber));
  if (scope.episodeNumber != null) params.set("episodeNumber", String(scope.episodeNumber));
  return `/api/media/series/watch-history?${params}`;
}

const viewerKey = (v: Viewer) => `${v.server.id}::${v.username}`;

/**
 * One viewer's plays, a page at a time — read when their row is first
 * expanded, again on `refreshKey`.
 */
function ViewerPlays({
  scope,
  viewer,
  currentEpisode,
  singleItem,
  refreshKey,
  compact,
}: {
  scope: PlayScope;
  viewer: Viewer;
  currentEpisode: boolean;
  singleItem: boolean;
  refreshKey: number;
  compact: boolean;
}) {
  const [rows, setRows] = useState<WatchHistoryRow[]>([]);
  const [page, setPage] = useState(1);
  const [totalCount, setTotalCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [paging, setPaging] = useState(false);
  const [error, setError] = useState(false);
  // Guards against a slow page landing after a later one was asked for.
  const reqToken = useRef(0);

  const { mediaItemId, seriesKey, parentTitle, seasonNumber, episodeNumber } = scope;
  const { username, server } = viewer;
  const fetchPage = useCallback(
    async (target: number) => {
      const res = await detailPrefetch.fetch<WatchHistoryResponse>(
        playHistoryUrl(
          { mediaItemId, seriesKey, parentTitle, seasonNumber, episodeNumber },
          { view: "plays", page: target, username, serverId: server.id },
        ),
      );
      if (!res.ok || !res.body) throw new Error("Failed to load plays");
      return res.body;
    },
    [mediaItemId, seriesKey, parentTitle, seasonNumber, episodeNumber, username, server.id],
  );

  const load = useCallback(
    async (target: number, token: number) => {
      try {
        let data = await fetchPage(target);
        let applied = target;
        if (token !== reqToken.current) return;
        // The list shrank under us (plays purged): fall back to the first page.
        if (data.items.length === 0 && target > 1) {
          data = await fetchPage(1);
          applied = 1;
          if (token !== reqToken.current) return;
        }
        setRows(data.items);
        setTotalCount(data.pagination.totalCount);
        setPage(applied);
        pageRef.current = applied;
        setError(false);
      } catch {
        if (token === reqToken.current) setError(true);
      } finally {
        if (token === reqToken.current) {
          setLoading(false);
          setPaging(false);
        }
      }
    },
    [fetchPage],
  );

  // The first page on mount; on `refreshKey` the page on screen, read again.
  const pageRef = useRef(1);
  useEffect(() => {
    const token = ++reqToken.current;
    void load(pageRef.current, token);
  }, [load, refreshKey]);

  const goToPage = (target: number) => {
    if (paging) return;
    setPaging(true);
    void load(target, ++reqToken.current);
  };

  if (loading) {
    return (
      <div className="space-y-2 px-3 py-3" aria-label="Loading plays">
        {[0, 1].map((i) => (
          <div key={i} className="h-3 w-2/3 animate-pulse rounded bg-muted-foreground/15" />
        ))}
      </div>
    );
  }
  if (error) {
    return <p className="px-3 py-3 text-xs text-muted-foreground">Could not load these plays</p>;
  }
  return (
    <>
        {/* Keyed by play, so another page's rows fade up as they replace these. */}
        <ul className={cn("divide-y divide-white/5 stagger-children", paging && "opacity-60")}>
          {rows.map((row) => (
            <PlayRow
              key={row.id}
              row={row}
              currentEpisode={currentEpisode}
              singleItem={singleItem}
              multiServer={false}
              hideViewer
            />
          ))}
        </ul>
        {totalCount > PAGE_SIZE && (
          <PaginationControls
            className="mt-1 pb-2"
            page={page}
            totalCount={totalCount}
            pageSize={PAGE_SIZE}
            onPageChange={goToPage}
            busy={paging}
            compact={compact}
          />
        )}
    </>
  );
}

/**
 * One viewer in the grouped watch history: the row that opens and closes
 * their plays (`children`), and the plays themselves.
 *
 * The plays slide open and shut by a grid row going 0fr ↔ 1fr, which follows
 * their own height as they load (a height measured on opening would be the
 * loading placeholder's). Once opened (`mounted`) they stay mounted, so
 * reopening shows them at once without asking again; closed, they are inert.
 */
function ViewerRow({
  viewer,
  open,
  mounted,
  multiServer,
  onToggle,
  onWarm,
  children,
}: {
  viewer: Viewer;
  open: boolean;
  mounted: boolean;
  multiServer: boolean;
  onToggle: () => void;
  /** Warm the viewer's first page: the pointer rests on the row, or it is pressed or focused. */
  onWarm: () => void;
  children: React.ReactNode;
}) {
  const panelId = `viewer-plays-${viewerKey(viewer).replace(/[^\w-]/g, "_")}`;
  return (
    <li>
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        aria-controls={panelId}
        {...intentHandlers(onWarm)}
        className="flex w-full items-center gap-3 rounded-lg px-3 py-3 text-left text-sm transition-colors hover:bg-white/3"
      >
        <ChevronRight
          className={cn("size-4 shrink-0 text-muted-foreground transition-transform duration-200 motion-reduce:transition-none", open && "rotate-90")}
        />
        <UserAvatar name={viewer.username} src={mediaServerAvatarUrl(viewer.username, viewer.server.id)} size="lg" />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
            <span className="min-w-0 font-semibold [overflow-wrap:anywhere]">{viewer.username}</span>
            {multiServer && (
              <ColorChip className={(SERVER_TYPE_STYLES[viewer.server.type] ?? DEFAULT_SERVER_STYLE).classes}>
                {viewer.server.name}
              </ColorChip>
            )}
          </div>
          <div className="text-xs text-muted-foreground">{formatPlayCount(viewer.playCount)}</div>
        </div>
        {viewer.lastWatchedAt && (
          <div className="shrink-0 text-right" title={formatWatchedAt(viewer.lastWatchedAt)}>
            <div className="text-[13px] font-medium text-foreground/85">{formatRelativeDate(viewer.lastWatchedAt)}</div>
            <div className="hidden font-mono text-[11px] tabular-nums text-muted-foreground sm:block">Last played</div>
          </div>
        )}
      </button>
      <div
        id={panelId}
        inert={!open}
        className={cn(
          "grid transition-[grid-template-rows,opacity] duration-200 ease-out motion-reduce:transition-none",
          open ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0",
        )}
      >
        <div className="min-h-0 overflow-hidden">
          {mounted && (
            // Indented under the viewer's name, past the chevron and avatar.
            <div className="mb-2 ml-9 border-l border-white/6 pl-2 sm:ml-[4.25rem]">{children}</div>
          )}
        </div>
      </div>
    </li>
  );
}

/**
 * Every play in scope as one flat list, newest first, a page
 * (`ALL_PLAYS_PAGE_SIZE`) at a time — the Watch History section's
 * **View All**. Read when opened, again on `refreshKey` while open.
 */
function AllPlaysDialog({
  open,
  onOpenChange,
  scope,
  heading,
  currentEpisode,
  singleItem,
  refreshKey,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  scope: PlayScope;
  heading: string;
  currentEpisode: boolean;
  singleItem: boolean;
  refreshKey: number;
}) {
  const [rows, setRows] = useState<WatchHistoryRow[]>([]);
  const [page, setPage] = useState(1);
  const [totalCount, setTotalCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [paging, setPaging] = useState(false);
  const [error, setError] = useState(false);
  const reqToken = useRef(0);
  const pageRef = useRef(1);
  const listRef = useRef<HTMLDivElement>(null);

  const { mediaItemId, seriesKey, parentTitle, seasonNumber, episodeNumber, serverId } = scope;
  const load = useCallback(
    async (target: number, token: number) => {
      const read = async (p: number) => {
        const res = await fetch(
          playHistoryUrl({ mediaItemId, seriesKey, parentTitle, seasonNumber, episodeNumber, serverId }, { view: "all", page: p }),
        );
        if (!res.ok) throw new Error("Failed to load plays");
        return (await res.json()) as WatchHistoryResponse;
      };
      try {
        let data = await read(target);
        let applied = target;
        if (token !== reqToken.current) return;
        // The list shrank under us (plays purged): fall back to the first page.
        if (data.items.length === 0 && target > 1) {
          data = await read(1);
          applied = 1;
          if (token !== reqToken.current) return;
        }
        setRows(data.items);
        setTotalCount(data.pagination.totalCount);
        setPage(applied);
        pageRef.current = applied;
        setError(false);
        listRef.current?.scrollTo({ top: 0 });
      } catch {
        if (token === reqToken.current) setError(true);
      } finally {
        if (token === reqToken.current) {
          setLoading(false);
          setPaging(false);
        }
      }
    },
    [mediaItemId, seriesKey, parentTitle, seasonNumber, episodeNumber, serverId],
  );

  // Opening starts from the first page; `refreshKey` re-reads the page on screen.
  const wasOpen = useRef(false);
  useEffect(() => {
    if (!open) {
      wasOpen.current = false;
      return;
    }
    const target = wasOpen.current ? pageRef.current : 1;
    if (!wasOpen.current) setLoading(true);
    wasOpen.current = true;
    void load(target, ++reqToken.current);
  }, [open, load, refreshKey]);

  const goToPage = (target: number) => {
    if (paging) return;
    setPaging(true);
    void load(target, ++reqToken.current);
  };

  const multiServer = new Set(rows.map((r) => r.server.id)).size > 1;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[85dvh] flex-col sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <History className="size-4" />
            {heading}
          </DialogTitle>
          <DialogDescription>
            {loading ? "Loading plays…" : `Every play, newest first · ${formatPlayCount(totalCount)}`}
          </DialogDescription>
        </DialogHeader>
        <div ref={listRef} className="-mx-2 min-h-0 flex-1 overflow-y-auto">
          {loading ? (
            <div className="space-y-2 px-3 py-3" aria-label="Loading plays">
              {[0, 1, 2].map((i) => (
                <div key={i} className="h-3 w-2/3 animate-pulse rounded bg-muted-foreground/15" />
              ))}
            </div>
          ) : error ? (
            <p className="px-3 py-3 text-xs text-muted-foreground">Could not load these plays</p>
          ) : rows.length === 0 ? (
            <p className="px-3 py-3 text-xs text-muted-foreground">No watch history yet</p>
          ) : (
            <ul className={cn("divide-y divide-white/5", paging && "opacity-60")}>
              {rows.map((row) => (
                <PlayRow
                  key={row.id}
                  row={row}
                  currentEpisode={currentEpisode}
                  singleItem={singleItem}
                  multiServer={multiServer}
                />
              ))}
            </ul>
          )}
        </div>
        {!loading && !error && totalCount > ALL_PLAYS_PAGE_SIZE && (
          <PaginationControls
            page={page}
            totalCount={totalCount}
            pageSize={ALL_PLAYS_PAGE_SIZE}
            onPageChange={goToPage}
            busy={paging}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

/**
 * Watch history for a series, a single season, a single episode or one item,
 * grouped by viewer: each media-server account (per server) with their play
 * count and latest play, expanding into their own plays — device, completion
 * and stream detail — a page at a time.
 *
 * Reads the stored `WatchHistory` table through `/api/media/series/watch-history`
 * (series scopes) or `/api/media/[id]/plays` (an item): `view=users` for the
 * viewers, `username` + `serverId` for one viewer's plays.
 * `MediaDetailContent`'s built-in history card answers a different question
 * (plays per user, fetched live from the server, no per-play detail), which is
 * why the detail pages pass this one in its place.
 *
 * A lone viewer starts expanded: there is nothing to choose between.
 */
export function PlayHistory({
  mediaItemId,
  seriesKey,
  parentTitle,
  seasonNumber,
  episodeNumber,
  serverId,
  heading = "Watch History",
  currentEpisode = false,
  singleItem = false,
  refreshKey = 0,
  variant = "section",
  sectionHeading = false,
}: PlayHistoryProps) {
  const scope: PlayScope = { mediaItemId, seriesKey, parentTitle, seasonNumber, episodeNumber, serverId };
  const [viewers, setViewers] = useState<Viewer[]>([]);
  const [totalPlays, setTotalPlays] = useState(0);
  const [viewerCount, setViewerCount] = useState(0);
  const [viewerPage, setViewerPage] = useState(1);
  const [paging, setPaging] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  // Expanded viewers by key; `null` until the viewers first load, when a lone
  // viewer is opened.
  const [expanded, setExpanded] = useState<Set<string> | null>(null);
  // Every viewer opened so far in this scope: their plays stay mounted (and
  // loaded) after they are closed.
  const [opened, setOpened] = useState<Set<string>>(() => new Set());
  // The same, for the warm-up below: its hover timer can fire after a click
  // has already opened the row (and its plays taken the warmed answer).
  const openedRef = useRef<Set<string>>(new Set());
  const reqToken = useRef(0);
  const [allOpen, setAllOpen] = useState(false);

  const scopeKey = `${mediaItemId ?? ""}|${seriesKey ?? parentTitle ?? ""}|${seasonNumber ?? ""}|${episodeNumber ?? ""}|${serverId ?? ""}`;
  // A new scope starts over: never the previous series' viewers while its own
  // request is in flight. (set-state-during-render is React 19's idiom for
  // resetting state on a prop change.)
  const [prevScopeKey, setPrevScopeKey] = useState(scopeKey);
  if (prevScopeKey !== scopeKey) {
    setPrevScopeKey(scopeKey);
    setViewers([]);
    setTotalPlays(0);
    setViewerCount(0);
    setViewerPage(1);
    setExpanded(null);
    setOpened(new Set());
    setError(false);
    setLoading(true);
  }

  const loadViewers = useCallback(
    async (target: number, token: number) => {
      const read = async (page: number) => {
        const res = await detailPrefetch.fetch<ViewersResponse>(
          playHistoryUrl({ mediaItemId, seriesKey, parentTitle, seasonNumber, episodeNumber, serverId }, { view: "users", page }),
        );
        if (!res.ok || !res.body) throw new Error("Failed to load watch history");
        return res.body;
      };
      try {
        let data = await read(target);
        let applied = target;
        if (token !== reqToken.current) return;
        // The list shrank under us: fall back to the first page.
        if (data.viewers.length === 0 && target > 1) {
          data = await read(1);
          applied = 1;
          if (token !== reqToken.current) return;
        }
        const list = data.viewers;
        setViewers(list);
        setTotalPlays(data.totalPlays);
        setViewerCount(data.pagination.totalCount);
        setViewerPage(applied);
        viewerPageRef.current = applied;
        setError(false);
        if (data.pagination.totalCount === 1) {
          const only = viewerKey(list[0]);
          openedRef.current.add(only);
          setOpened((prev) => (prev.has(only) ? prev : new Set([...prev, only])));
        }
        setExpanded((prev) => prev ?? new Set(data.pagination.totalCount === 1 ? [viewerKey(list[0])] : []));
      } catch {
        if (token === reqToken.current) setError(true);
      } finally {
        if (token === reqToken.current) {
          setLoading(false);
          setPaging(false);
        }
      }
    },
    [mediaItemId, seriesKey, parentTitle, seasonNumber, episodeNumber, serverId],
  );

  // The first page on a new scope; on `refreshKey` the page on screen, read
  // again (a page that no longer exists falls back to the first).
  const viewerPageRef = useRef(1);
  const loadedScopeRef = useRef<string | null>(null);
  useEffect(() => {
    const token = ++reqToken.current;
    const sameScope = loadedScopeRef.current === scopeKey;
    const target = sameScope ? viewerPageRef.current : 1;
    if (!sameScope) openedRef.current = new Set();
    loadedScopeRef.current = scopeKey;
    void (async () => {
      await loadViewers(target, token);
    })();
  }, [loadViewers, refreshKey, scopeKey]);

  const goToViewerPage = (target: number) => {
    if (paging) return;
    setPaging(true);
    void loadViewers(target, ++reqToken.current);
  };

  // A viewer's first page, warmed when the pointer rests on their row or it is
  // pressed or focused, so it is usually in before the row opens.
  const warmViewer = useCallback(
    (viewer: Viewer) => {
      if (openedRef.current.has(viewerKey(viewer))) return;
      detailPrefetch.prefetch(
        playHistoryUrl(
          { mediaItemId, seriesKey, parentTitle, seasonNumber, episodeNumber },
          { view: "plays", page: 1, username: viewer.username, serverId: viewer.server.id },
        ),
      );
    },
    [mediaItemId, seriesKey, parentTitle, seasonNumber, episodeNumber],
  );

  const toggle = (key: string) => {
    openedRef.current.add(key);
    setOpened((prev) => (prev.has(key) ? prev : new Set([...prev, key])));
    setExpanded((prev) => {
      const next = new Set(prev ?? []);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const card = variant === "card";
  // Only worth naming the server when the viewers span more than one.
  const multiServer = new Set(viewers.map((v) => v.server.id)).size > 1;

  const body = loading ? (
    <div className="divide-y divide-white/5">
      {(card ? [0, 1] : [0, 1, 2]).map((i) => (
        <div key={i} className="flex animate-pulse items-center gap-3 px-3 py-3">
          <div className="h-9 w-9 shrink-0 rounded-full bg-muted" />
          <div className="flex-1 space-y-1.5">
            <div className="h-3 w-24 rounded bg-muted-foreground/20" />
            <div className="h-2 w-36 rounded bg-muted-foreground/10" />
          </div>
          <div className="h-2.5 w-14 rounded bg-muted-foreground/10" />
        </div>
      ))}
    </div>
  ) : error ? (
    <div className="flex flex-col items-center justify-center gap-2 px-3 py-6 text-center">
      <History className="h-5 w-5 text-muted-foreground/50" />
      <p className="text-xs text-muted-foreground">Could not load watch history</p>
    </div>
  ) : viewers.length === 0 ? (
    <div className="flex flex-col items-center justify-center gap-2 px-3 py-6 text-center">
      <History className="h-5 w-5 text-muted-foreground/50" />
      <p className="text-xs text-muted-foreground">No watch history yet</p>
    </div>
  ) : (
    <>
    {/* Rows fade up one after another when they arrive: on the first load
        and, keyed by viewer, when another page replaces them. */}
    <ul className={cn("divide-y divide-white/5 stagger-children", paging && "opacity-60")}>
      {viewers.map((viewer) => {
        const key = viewerKey(viewer);
        return (
          <ViewerRow
            key={key}
            viewer={viewer}
            open={expanded?.has(key) ?? false}
            mounted={opened.has(key)}
            multiServer={multiServer}
            onToggle={() => toggle(key)}
            onWarm={() => warmViewer(viewer)}
          >
            <ViewerPlays
              scope={scope}
              viewer={viewer}
              currentEpisode={currentEpisode}
              singleItem={singleItem}
              refreshKey={refreshKey}
              compact={card}
            />
          </ViewerRow>
        );
      })}
    </ul>
    {viewerCount > VIEWER_PAGE_SIZE && (
      <PaginationControls
        className="mt-1 pb-2"
        page={viewerPage}
        totalCount={viewerCount}
        pageSize={VIEWER_PAGE_SIZE}
        onPageChange={goToViewerPage}
        busy={paging}
        compact={card}
      />
    )}
    </>
  );

  const countText =
    !loading && totalPlays > 0
      ? `${formatPlayCount(totalPlays)}${viewerCount > 1 ? ` · ${viewerCount} viewers` : ""}`
      : null;
  const count = countText && (
    <span className="font-mono text-xs tabular-nums text-muted-foreground">{countText}</span>
  );
  // The viewers sit in one card, divided by hairlines.
  const shell = (children: React.ReactNode, header?: React.ReactNode) => (
    <div className="rounded-xl border border-white/6 bg-card shadow-[var(--shadow-card)]">
      {header}
      <div className="p-2">{children}</div>
    </div>
  );

  const viewAll = !loading && !error && totalPlays > 0 && (
    <Button variant="outline" size="sm" className="h-7 px-2.5 text-xs" onClick={() => setAllOpen(true)}>
      View All
    </Button>
  );
  const allPlaysDialog = (
    <AllPlaysDialog
      open={allOpen}
      onOpenChange={setAllOpen}
      scope={scope}
      heading={heading}
      currentEpisode={currentEpisode}
      singleItem={singleItem}
      refreshKey={refreshKey}
    />
  );

  // A detail page's own section: headed like the page's other sections.
  if (sectionHeading || !card) {
    return (
      <section>
        <SectionHeading title={heading} count={countText}>
          {viewAll && <span className="ml-auto">{viewAll}</span>}
        </SectionHeading>
        {shell(body)}
        {allPlaysDialog}
      </section>
    );
  }

  // A card of its own (the side panel): its small label inside the card.
  return (
    <>
      {shell(
        body,
        <div className="flex items-center gap-1.5 px-5 pt-4">
          <h3 className="eyebrow flex items-center gap-1.5">
            <History className="h-3.5 w-3.5" />
            {heading}
          </h3>
          <span className="ml-auto flex items-center gap-2">
            {count}
            {viewAll}
          </span>
        </div>,
      )}
      {allPlaysDialog}
    </>
  );
}
