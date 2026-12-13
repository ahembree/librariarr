"use client";

import Link from "next/link";
import { mediaUserUrl } from "@/lib/media/user-url";
import { useState, useEffect, useCallback, useRef, memo } from "react";
import { toast } from "sonner";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/empty-state";
import { Badge } from "@/components/ui/badge";
import { ColorChip } from "@/components/color-chip";
import { RatingChips } from "@/components/media-detail-parts";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Separator } from "@/components/ui/separator";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { LoadingButton } from "@/components/loading-button";
import { PageHeader } from "@/components/page-header";
import { DayOfWeekPicker } from "@/components/day-of-week-picker";
import { useShellSnapshot } from "@/components/shell-settings-provider";
import { publishLiveSessionCount } from "@/hooks/use-live-session-count";
import { fetchJsonShared } from "@/lib/shared-fetch";
import { formatScheduleWindow } from "@/lib/schedule-format";
import { streamDecision, decisionChipClass, type StreamDecision } from "@/lib/media/stream-decision";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
} from "@/components/ui/sheet";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import {
  Monitor,
  Play,
  Pause,
  Wifi,
  WifiOff,
  AlertTriangle,
  Radio,
  Tv,
  Film,
  Music,
  XCircle,
  Loader2,
  Shield,
  Zap,
  Server,
  SquareCheck,
  Square,
  Clock,
  Cpu,
  Globe,
  Plus,
  Pencil,
  Trash2,
  CalendarClock,
  User,
  Check,
  ChevronsUpDown,
  X,
} from "lucide-react";
import { FadeImage } from "@/components/fade-image";
import { UserAvatar, mediaServerAvatarUrl } from "@/components/user-avatar";
import { MediaDetailSidePanel } from "@/components/media-detail-side-panel";
import { useMediaDetailPanel } from "@/hooks/use-media-detail-panel";
import { sessionMediaType } from "@/lib/media/detail-panel-item";
import { qualityChips, resolutionChipLabel } from "@/lib/media/quality-chips";
import { QualityChip } from "@/components/quality-chips";
import { formatDurationClock, toDatetimeLocalValue } from "@/lib/format";
import { hardwareEncoder, hardwareDecoder } from "@/lib/media-server/hardware-transcode";
import { formatSessionMediaTitle } from "@/lib/media-server/session-title";
import { formatEpisodeCode } from "@/lib/media/display-title";
import { cn } from "@/lib/utils";
import { MAX_TERMINATION_DELAY_SECONDS } from "@/lib/maintenance/limits";
import {
  SERVER_TYPE_STYLES,
  DEFAULT_SERVER_STYLE,
} from "@/lib/server-styles";

// --- Types ---

interface SessionPlayer {
  product: string;
  platform: string;
  state: string;
  address: string;
  local: boolean;
}

interface SessionInfo {
  bandwidth: number;
  location: string;
}

interface SessionTranscoding {
  videoDecision: string;
  audioDecision: string;
  throttled: boolean;
  sourceVideoCodec?: string;
  sourceAudioCodec?: string;
  speed?: number;
  transcodeHwRequested?: boolean;
  hwDecode?: string;
  hwEncode?: string;
  hwFullPipeline?: boolean;
}

interface SessionWithServer {
  serverId: string;
  serverName: string;
  serverType: string;
  sessionId: string;
  /** The library item being played, which opens its detail panel. */
  ratingKey?: string;
  userId: string;
  username: string;
  userThumb: string;
  title: string;
  parentTitle?: string;
  grandparentTitle?: string;
  type: string;
  year?: number;
  seasonNumber?: number;
  episodeNumber?: number;
  thumb?: string;
  art?: string;
  parentThumb?: string;
  grandparentThumb?: string;
  summary?: string;
  // Content metadata
  contentRating?: string;
  studio?: string;
  rating?: number;
  ratingImage?: string;
  audienceRating?: number;
  audienceRatingImage?: string;
  imdbRating?: number;
  tmdbRating?: number;
  rtCriticRating?: number;
  rtAudienceRating?: number;
  tagline?: string;
  genres?: string[];
  // Media dimensions
  mediaWidth?: number;
  mediaHeight?: number;
  duration?: number;
  viewOffset?: number;
  // Media details
  videoCodec?: string;
  audioCodec?: string;
  container?: string;
  bitrate?: number;
  aspectRatio?: string;
  audioChannels?: number;
  videoResolution?: string;
  videoProfile?: string;
  audioProfile?: string;
  optimizedForStreaming?: boolean;
  // File info
  partFile?: string;
  partSize?: number;
  startedAt: number;
  player: SessionPlayer;
  session: SessionInfo;
  transcoding?: SessionTranscoding;
}

interface TranscodeCriteria {
  anyTranscoding: boolean;
  videoTranscoding: boolean;
  audioTranscoding: boolean;
  fourKTranscoding: boolean;
  remoteTranscoding: boolean;
}

interface BlackoutSchedule {
  id: string;
  name: string;
  enabled: boolean;
  scheduleType: string; // "one_time" | "recurring"
  startDate: string | null;
  endDate: string | null;
  daysOfWeek: number[] | null; // [0,1,2,3,4,5,6] where 0=Sunday
  startTime: string | null; // "HH:mm"
  endTime: string | null; // "HH:mm"
  action: string; // "terminate_immediate" | "warn_then_terminate" | "block_new_only"
  message: string;
  delay: number; // seconds, for warn_then_terminate
  excludedUsers: string[];
}

// --- Constants ---

const PRESET_MESSAGES = [
  "Server maintenance in progress. Please try again later.",
  "This stream has been terminated by the server administrator.",
  "Server is restarting. Your stream will resume shortly.",
  "This content is temporarily unavailable.",
];

const TRANSCODE_PRESET_MESSAGES = [
  "Transcoding is not permitted on this server. Please use a direct play compatible client.",
  "This stream has been terminated due to transcoding. Please adjust your playback settings.",
  "4K content must be played in original quality. Please disable transcoding.",
  "Remote transcoding is not allowed. Please lower your remote streaming quality setting.",
  "Server resources are limited. Please use a client that supports direct play.",
];

const SSE_RECONNECT_DELAY = 3000;
const SSE_RECONNECT_MAX_DELAY = 30000;

const DEFAULT_CRITERIA: TranscodeCriteria = {
  anyTranscoding: false,
  videoTranscoding: false,
  audioTranscoding: false,
  fourKTranscoding: false,
  remoteTranscoding: false,
};

const CRITERIA_OPTIONS: { key: keyof TranscodeCriteria; label: string; desc: string }[] = [
  { key: "anyTranscoding", label: "Any Transcoding", desc: "Any stream transcoding video or audio" },
  { key: "videoTranscoding", label: "Video Transcoding", desc: "Stream has video transcoding" },
  { key: "audioTranscoding", label: "Audio Transcoding", desc: "Stream has audio transcoding" },
  { key: "fourKTranscoding", label: "4K Transcoding", desc: "Stream is transcoding the video of 4K content (audio-only transcodes are not matched)" },
  { key: "remoteTranscoding", label: "Remote Transcoding", desc: "Stream is transcoding and remote (WAN)" },
];

const BLACKOUT_ACTION_LABELS: Record<string, string> = {
  terminate_immediate: "Terminate Immediately",
  warn_then_terminate: "Warn then Terminate",
  block_new_only: "Block New Only",
};

const DEFAULT_BLACKOUT_FORM = {
  name: "",
  scheduleType: "recurring" as string,
  startDate: "",
  endDate: "",
  daysOfWeek: [] as number[],
  startTime: "",
  endTime: "",
  action: "terminate_immediate" as string,
  message: "Stream terminated due to scheduled blackout period.",
  delay: 30,
  excludedUsers: [] as string[],
};

// --- Helpers ---

/** Split a session into a primary line (what to lead with) and a
 *  secondary context line, per media type. */
function sessionTitleParts(s: SessionWithServer): { primary: string; secondary: string | null } {
  if (s.type === "episode") {
    // The show is `grandparentTitle` alone: an episode's `parentTitle` is its
    // season ("Season 1"), never the show. The episode leads with its SxxExx.
    const show = s.grandparentTitle;
    if (show) {
      const code = formatEpisodeCode(s.seasonNumber, s.episodeNumber);
      const secondary = [code ?? (s.parentTitle !== show ? s.parentTitle : null), s.title]
        .filter(Boolean)
        .join(" \u00b7 ");
      return { primary: show, secondary: secondary || null };
    }
    return { primary: formatSessionMediaTitle(s), secondary: null };
  }
  if (s.type === "track") {
    const secondary = [s.grandparentTitle, s.parentTitle].filter(Boolean).join(" \u00b7 ");
    return { primary: s.title, secondary: secondary || null };
  }
  const meta = [s.year ? String(s.year) : null, s.contentRating ?? null]
    .filter(Boolean)
    .join(" \u00b7 ");
  return { primary: s.title, secondary: meta || null };
}

/** One-line summary of what is being transcoded, e.g.
 *  "video HEVC \u00b7 audio EAC3 \u00b7 1.4\u00d7 \u00b7 HW". */
function transcodeSummary(t: SessionTranscoding): string {
  const parts: string[] = [];
  if (t.videoDecision === "transcode") {
    parts.push(t.sourceVideoCodec ? `video ${t.sourceVideoCodec.toUpperCase()}` : "video");
  }
  if (t.audioDecision === "transcode") {
    parts.push(t.sourceAudioCodec ? `audio ${t.sourceAudioCodec.toUpperCase()}` : "audio");
  }
  if (t.speed !== undefined) parts.push(`${t.speed.toFixed(1)}\u00d7`);
  // The encoder actually in use — transcodeHwRequested only records the
  // request, and Plex falls back to software without saying so.
  // Only label "SW" on a positive software signal: a Plex session (which sets
  // transcodeHwRequested) transcoding video with no hardware encoder. On
  // Jellyfin/Emby we can't tell HW from SW, so we say nothing.
  const encoder = hardwareEncoder(t);
  if (encoder) parts.push(encoder.toUpperCase());
  else if (t.videoDecision === "transcode" && t.transcodeHwRequested !== undefined) parts.push("SW");
  return parts.join(" \u00b7 ");
}



function formatBandwidth(kbps: number): string {
  if (kbps >= 1000) return `${(kbps / 1000).toFixed(1)} Mbps`;
  return `${kbps} kbps`;
}

function formatTime(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function formatEstimatedEnd(session: SessionWithServer): string | null {
  if (!session.duration || session.viewOffset == null) return null;
  const remaining = session.duration - session.viewOffset;
  if (remaining <= 0) return null;
  return formatTime(Date.now() + remaining);
}

function MediaTypeIcon({ type, className }: { type: string; className?: string }) {
  switch (type) {
    case "episode": return <Tv className={className} />;
    case "movie": return <Film className={className} />;
    case "track": return <Music className={className} />;
    default: return <Monitor className={className} />;
  }
}

function getStateConfig(state: string) {
  switch (state) {
    case "playing":
      return { icon: Play, label: "Playing", chip: "bg-green-dim text-green border-green/25", bar: "bg-primary" };
    case "paused":
      return { icon: Pause, label: "Paused", chip: "bg-amber-dim text-amber border-amber/25", bar: "bg-amber" };
    default:
      return { icon: Loader2, label: "Buffering", chip: "bg-sky-dim text-sky border-sky/25", bar: "bg-sky" };
  }
}

/**
 * A live session's stream decision, decided as a recorded play's is
 * (`streamDecision`): any re-encode, audio-only included, is a transcode. A
 * session with no transcode details is direct play.
 */
function sessionStreamDecision(transcoding?: SessionTranscoding): StreamDecision {
  return streamDecision(transcoding) ?? { kind: "direct-play", label: "Direct Play" };
}

function getSessionArtworkUrl(session: SessionWithServer): string | null {
  let thumbPath: string | undefined;
  if (session.type === "episode") {
    thumbPath = session.grandparentThumb || session.parentThumb || session.thumb;
  } else {
    thumbPath = session.thumb;
  }
  if (!thumbPath) return null;
  return `/api/tools/sessions/image?serverId=${encodeURIComponent(session.serverId)}&path=${encodeURIComponent(thumbPath)}`;
}

// --- Excluded Users Multi-Select ---

function ExcludedUsersSelect({
  selected,
  onChange,
  knownUsers,
}: {
  selected: string[];
  onChange: (users: string[]) => void;
  knownUsers: string[];
}) {
  const [open, setOpen] = useState(false);

  const toggle = (username: string) => {
    if (selected.includes(username)) {
      onChange(selected.filter((u) => u !== username));
    } else {
      onChange([...selected, username]);
    }
  };

  const remove = (username: string) => {
    onChange(selected.filter((u) => u !== username));
  };

  return (
    <div className="space-y-2">
      <Label className="text-sm font-medium">Excluded Users</Label>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button
            variant="outline"
            role="combobox"
            aria-expanded={open}
            className="w-full justify-between font-normal"
          >
            <span className="truncate text-muted-foreground">
              {selected.length === 0 ? "Select users to exclude..." : `${selected.length} user${selected.length === 1 ? "" : "s"} excluded`}
            </span>
            <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
          </Button>
        </PopoverTrigger>
        <PopoverContent className="w-(--radix-popover-trigger-width) p-0" align="start">
          <Command>
            <CommandInput placeholder="Search users..." />
            <CommandList>
              <CommandEmpty>No users found</CommandEmpty>
              <CommandGroup>
                {knownUsers.map((username) => (
                  <CommandItem
                    key={username}
                    value={username}
                    onSelect={() => toggle(username)}
                  >
                    <Check className={`mr-2 h-4 w-4 ${selected.includes(username) ? "opacity-100" : "opacity-0"}`} />
                    {username}
                  </CommandItem>
                ))}
              </CommandGroup>
            </CommandList>
          </Command>
        </PopoverContent>
      </Popover>
      {selected.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {selected.map((username) => (
            <ColorChip key={username} className="gap-1 pl-2.5 pr-1 py-1 bg-secondary text-secondary-foreground">
              {username}
              <button
                type="button"
                onClick={() => remove(username)}
                className="rounded-sm hover:bg-muted-foreground/20"
                aria-label={`Remove ${username}`}
              >
                <X className="h-3 w-3" />
              </button>
            </ColorChip>
          ))}
        </div>
      )}
      <p className="text-[11px] text-muted-foreground">
        Sessions from excluded users will not be terminated by this feature
      </p>
    </div>
  );
}

// --- Debounced settings save ---

/**
 * Coalesces rapid edits (typing a message or a delay) into one save once the
 * input settles, so keystroke saves cannot land out of order and leave a stale
 * value stored. A pending save is flushed on unmount rather than dropped.
 */
function useDebouncedSave<T>(save: (value: T) => void, ms = 500) {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pending = useRef<{ value: T } | null>(null);
  const saveRef = useRef(save);
  useEffect(() => {
    saveRef.current = save;
  });
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
    if (pending.current) saveRef.current(pending.current.value);
  }, []);
  return useCallback((value: T) => {
    if (timer.current) clearTimeout(timer.current);
    pending.current = { value };
    timer.current = setTimeout(() => {
      timer.current = null;
      const next = pending.current;
      pending.current = null;
      if (next) saveRef.current(next.value);
    }, ms);
  }, [ms]);
}

// --- Termination delay input ---

/**
 * Seconds, 0 to MAX_TERMINATION_DELAY_SECONDS. Holds its own text while the
 * user edits, so the field can be emptied to type a new number: bound straight
 * to the number, clearing it snapped back to the last digit left.
 */
function DelayInput({ value, onChange }: { value: number; onChange: (seconds: number) => void }) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <Input
      type="number"
      min={0}
      max={MAX_TERMINATION_DELAY_SECONDS}
      inputMode="numeric"
      value={draft ?? String(value)}
      onChange={(e) => {
        const text = e.target.value;
        setDraft(text);
        const val = parseInt(text, 10);
        if (!isNaN(val) && val >= 0) onChange(Math.min(val, MAX_TERMINATION_DELAY_SECONDS));
      }}
      onBlur={() => setDraft(null)}
      className="w-full sm:w-24"
    />
  );
}

// --- Message Selector Component ---

function MessageSelector({
  selectedMessage,
  onSelect,
  customMessage,
  onCustomChange,
  messages = PRESET_MESSAGES,
}: {
  selectedMessage: string;
  onSelect: (msg: string) => void;
  customMessage: string;
  onCustomChange: (msg: string) => void;
  messages?: string[];
}) {
  const CUSTOM_VALUE = "__custom__";
  const isPreset = messages.includes(selectedMessage);
  const [customMode, setCustomMode] = useState(!isPreset);
  // The saved message arrives after the first render: when it is not a preset,
  // open custom mode so the saved custom message is shown, not a blank select.
  const [seenMessage, setSeenMessage] = useState(selectedMessage);
  if (seenMessage !== selectedMessage) {
    setSeenMessage(selectedMessage);
    if (!isPreset && selectedMessage && !customMode) setCustomMode(true);
  }

  // Focus the input only when the user picks "Custom message..." — a saved
  // custom message opens custom mode on load, and focusing then would raise
  // the mobile keyboard and scroll the page down to the input. The focus is
  // moved in the Select's close handler, since Radix otherwise returns focus
  // to its trigger after the input mounts.
  const customInputRef = useRef<HTMLInputElement>(null);
  const focusCustomOnClose = useRef(false);

  const selectValue = customMode ? CUSTOM_VALUE : selectedMessage;

  return (
    <div className="space-y-2">
      <Label className="eyebrow">
        Termination Message
      </Label>
      <Select
        value={selectValue}
        onValueChange={(val) => {
          if (val === CUSTOM_VALUE) {
            setCustomMode(true);
            focusCustomOnClose.current = true;
            // Nothing to save until a custom message is typed.
            if (customMessage) onSelect(customMessage);
          } else {
            setCustomMode(false);
            onSelect(val);
          }
        }}
      >
        <SelectTrigger className="w-full">
          <SelectValue placeholder="Select a message..." />
        </SelectTrigger>
        <SelectContent
          onCloseAutoFocus={(e) => {
            if (!focusCustomOnClose.current) return;
            focusCustomOnClose.current = false;
            e.preventDefault();
            customInputRef.current?.focus();
          }}
        >
          {messages.map((msg) => (
            <SelectItem key={msg} value={msg}>
              {msg}
            </SelectItem>
          ))}
          <SelectItem value={CUSTOM_VALUE}>Custom message...</SelectItem>
        </SelectContent>
      </Select>
      {customMode && (
        <Input
          ref={customInputRef}
          placeholder="Enter a custom message..."
          maxLength={500}
          value={customMode ? (isPreset ? customMessage : selectedMessage) : customMessage}
          onChange={(e) => onCustomChange(e.target.value)}
        />
      )}
    </div>
  );
}

// --- Session stream details ---

/** One stream's chip colour by its own decision, as the card's stream chip is coloured. */
function streamChipClass(decision: string | undefined): string {
  return decisionChipClass(streamDecision({ videoDecision: decision })?.kind ?? "direct-play");
}

/**
 * What a playing session adds to its item's details: who is watching where,
 * the file and stream being delivered, and any transcode. Shown in the shared
 * media detail panel above the library record, or on its own for an item the
 * library has not synced.
 */
function SessionStreamDetails({ session }: { session: SessionWithServer }) {
  const transcoding = session.transcoding;
  return (
    <div className="space-y-5">
      {/* Stream Info */}
      <div className="space-y-2">
        <h4 className="eyebrow">Stream Info</h4>
        <div className="flex flex-wrap gap-1.5">
          <ColorChip className="gap-1">
            <User className="h-2.5 w-2.5" />
            {session.username}
          </ColorChip>
          <ColorChip>
            {session.player.product} on {session.player.platform}
          </ColorChip>
          {session.player.address && (
            <ColorChip className="gap-1">
              <Globe className="h-2.5 w-2.5" />
              {session.player.address}
            </ColorChip>
          )}
          <ColorChip className="gap-1">
            {session.player.local ? <Wifi className="h-2.5 w-2.5" /> : <WifiOff className="h-2.5 w-2.5" />}
            {session.player.local ? "LAN" : "WAN"}
          </ColorChip>
          {session.session.bandwidth > 0 && (
            <ColorChip className="font-mono tabular-nums">
              {formatBandwidth(session.session.bandwidth)}
            </ColorChip>
          )}
          <ColorChip className={`gap-1 ${(SERVER_TYPE_STYLES[session.serverType] ?? DEFAULT_SERVER_STYLE).classes}`}>
            <Server className="h-2.5 w-2.5" />
            {session.serverName}
          </ColorChip>
          {session.startedAt > 0 && (
            <ColorChip className="gap-1">
              <Clock className="h-2.5 w-2.5" />
              Started {formatTime(session.startedAt)}
            </ColorChip>
          )}
          {/* The session's location is "lan" or "wan" — the LAN/WAN chip above
              already says it; only another value (e.g. Plex's "cellular") adds
              anything. */}
          {session.session.location && !["lan", "wan"].includes(session.session.location.toLowerCase()) && (
            <ColorChip>{session.session.location}</ColorChip>
          )}
        </div>
      </div>

      {/* Media Info */}
      {(session.mediaWidth || session.videoCodec || session.audioCodec || session.container) && (
        <div className="space-y-2">
          <h4 className="eyebrow">Media Info</h4>
          <div className="flex flex-wrap gap-1.5">
            {session.mediaWidth && session.mediaHeight && (
              <ColorChip className="font-mono tabular-nums">
                {session.mediaWidth}x{session.mediaHeight}
              </ColorChip>
            )}
            {resolutionChipLabel(session.videoResolution) && (
              <QualityChip chip={{ category: "resolution", label: resolutionChipLabel(session.videoResolution)! }} />
            )}
            {session.aspectRatio && <ColorChip>{session.aspectRatio}</ColorChip>}
            {session.videoCodec && (
              <ColorChip>
                Video: {session.videoCodec.toUpperCase()}
                {session.videoProfile ? ` (${session.videoProfile})` : ""}
              </ColorChip>
            )}
            {/* A session's audio profile is the codec's own profile (Plex's
                "lc", "ma"), not a library audio profile such as Dolby Atmos,
                so it reads inside the codec chip rather than as one of its own. */}
            {qualityChips({ audioCodec: session.audioCodec }, "music").map((chip) => (
              <QualityChip
                key={chip.category}
                chip={session.audioProfile?.trim() ? { ...chip, detail: `(${session.audioProfile.trim()})` } : chip}
              />
            ))}
            {session.audioChannels != null && <ColorChip>{session.audioChannels}ch</ColorChip>}
            {session.container && <ColorChip>{session.container.toUpperCase()}</ColorChip>}
            {session.bitrate != null && (
              <ColorChip className="font-mono tabular-nums">
                {session.bitrate > 1000
                  ? `${(session.bitrate / 1000).toFixed(1)} Mbps`
                  : `${session.bitrate} kbps`}
              </ColorChip>
            )}
            {session.optimizedForStreaming != null && (
              <ColorChip>{session.optimizedForStreaming ? "Optimized" : "Not Optimized"}</ColorChip>
            )}
            {session.partSize != null && (
              <ColorChip className="font-mono tabular-nums">
                {session.partSize > 1073741824
                  ? `${(session.partSize / 1073741824).toFixed(1)} GB`
                  : `${(session.partSize / 1048576).toFixed(0)} MB`}
              </ColorChip>
            )}
          </div>
          {session.partFile && (
            <p className="text-[11px] text-muted-foreground break-all mt-1">{session.partFile}</p>
          )}
        </div>
      )}

      {/* Transcode Details */}
      {transcoding && (transcoding.videoDecision === "transcode" || transcoding.audioDecision === "transcode") && (
        <div className="space-y-2">
          <h4 className="eyebrow">Transcode Details</h4>
          <div className="flex flex-wrap gap-1.5">
            {/* Each stream coloured by its decision, as the card's stream
                chip is: a transcode amber, a copy sky, direct play green. */}
            {transcoding.sourceVideoCodec && (
              <ColorChip className={streamChipClass(transcoding.videoDecision)}>
                Video: {transcoding.sourceVideoCodec.toUpperCase()} &rarr; {transcoding.videoDecision}
              </ColorChip>
            )}
            {transcoding.sourceAudioCodec && (
              <ColorChip className={streamChipClass(transcoding.audioDecision)}>
                Audio: {transcoding.sourceAudioCodec.toUpperCase()} &rarr; {transcoding.audioDecision}
              </ColorChip>
            )}
            {/* HW encode/decode are Plex-only reliable signals; when
                absent we cannot tell HW from CPU (Jellyfin/Emby report
                only their configured accel), so show nothing rather
                than a misleading "No (CPU)". */}
            {hardwareEncoder(transcoding) && (
              <ColorChip>HW Encode: {hardwareEncoder(transcoding)!.toUpperCase()}</ColorChip>
            )}
            {hardwareDecoder(transcoding) && (
              <ColorChip>HW Decode: {hardwareDecoder(transcoding)!.toUpperCase()}</ColorChip>
            )}
            {transcoding.speed !== undefined && (
              <ColorChip
                className={cn(
                  "font-mono tabular-nums",
                  // Below realtime the transcode is losing ground and
                  // the viewer will buffer, hardware or not.
                  transcoding.speed < 1 && decisionChipClass("transcode"),
                )}
              >
                Speed: {transcoding.speed.toFixed(1)}x
                {transcoding.speed < 1 && " \u2014 below realtime"}
              </ColorChip>
            )}
            <ColorChip>Throttled: {transcoding.throttled ? "Yes" : "No"}</ColorChip>
          </div>
        </div>
      )}
    </div>
  );
}

// --- Session Card Component ---

function sessionKey(s: SessionWithServer): string {
  return `${s.serverId}-${s.sessionId}`;
}

/**
 * One stream's card, memoised: the session list re-renders on every message
 * the stream pushes (and on a selection change), and a card whose session
 * and selection are unchanged has nothing to redraw.
 */
const SessionCard = memo(function SessionCard({
  session,
  selected,
  onToggleSelect,
  onTerminate,
  onOpenDetail,
}: {
  session: SessionWithServer;
  selected: boolean;
  onToggleSelect: (session: SessionWithServer) => void;
  onTerminate: (session: SessionWithServer) => void;
  onOpenDetail: (session: SessionWithServer) => void;
}) {
  const stateConfig = getStateConfig(session.player.state);
  const StateIcon = stateConfig.icon;

  const streamInfo = sessionStreamDecision(session.transcoding);
  const direct = streamInfo.kind !== "transcode";
  const duration = session.duration ?? 0;
  const hasDuration = duration > 0;
  const progress = hasDuration
    ? Math.min(((session.viewOffset ?? 0) / duration) * 100, 100)
    : 0;
  const artUrl = getSessionArtworkUrl(session);
  const isTranscoding =
    !!session.transcoding &&
    (session.transcoding.videoDecision === "transcode" ||
      session.transcoding.audioDecision === "transcode");
  const { primary, secondary } = sessionTitleParts(session);
  const resolution = resolutionChipLabel(session.videoResolution);
  const eta = formatEstimatedEnd(session);
  const playerMeta = [session.player.product, session.player.platform, session.player.address]
    .filter(Boolean)
    .join(" · ");

  return (
    // A click anywhere on the card opens it; keyboards and screen readers
    // open it through the title's button, a sibling of the username link and
    // the select toggle rather than a role wrapped around them.
    <div
      onClick={() => onOpenDetail(session)}
      className={`group relative flex cursor-pointer overflow-hidden rounded-xl border bg-card text-left shadow-[var(--shadow-card)] transition-[border-color,box-shadow] duration-200 focus-within:ring-2 focus-within:ring-ring ${
        selected
          ? "border-primary/60 ring-1 ring-primary/60"
          : "border-white/6 hover:border-border-strong"
      }`}
    >
      {/* Blurred artwork wash behind the whole card */}
      {artUrl && (
        <div className="pointer-events-none absolute inset-0 z-0 overflow-hidden" aria-hidden>
          <FadeImage
            src={artUrl}
            alt=""
            loading="lazy"
            className="h-full w-full scale-110 object-cover opacity-[0.08] blur-xl"
          />
        </div>
      )}

      {/* Poster rail */}
      <div className="relative z-10 w-[96px] shrink-0 self-stretch overflow-hidden border-r border-white/5 bg-surface-2 sm:w-[104px]">
        {artUrl ? (
          <FadeImage
            src={artUrl}
            alt=""
            loading="lazy"
            className="absolute inset-0 h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
          />
        ) : (
          <div className="absolute inset-0 grid place-items-center">
            <MediaTypeIcon type={session.type} className="h-6 w-6 text-faint" />
          </div>
        )}
      </div>

      {/* Body */}
      <div className="relative z-10 flex min-w-0 flex-1 flex-col gap-2 p-3.5 pb-4">
        {/* Who + playback state */}
        <div className="flex items-center gap-2">
          <button
            type="button"
            aria-pressed={selected}
            aria-label={selected ? "Deselect stream" : "Select stream"}
            onClick={(e) => {
              e.stopPropagation();
              onToggleSelect(session);
            }}
            className="-ml-1 grid h-6 w-6 shrink-0 place-items-center"
          >
            <span
              className={`grid h-[18px] w-[18px] place-items-center rounded-[5px] border transition-colors ${
                selected
                  ? "border-primary bg-primary text-primary-foreground"
                  : "border-border-strong bg-surface-0/60 text-transparent hover:border-primary/60"
              }`}
            >
              <Check className="h-3 w-3" strokeWidth={3} />
            </span>
          </button>
          <UserAvatar
            name={session.username}
            src={mediaServerAvatarUrl(session.username, session.serverId, session.userId)}
            size="sm"
          />
          <span className="min-w-0 flex-1 truncate text-xs font-medium text-muted-foreground">
            {mediaUserUrl(session.username, session.serverId) ? (
              <Link
                href={mediaUserUrl(session.username, session.serverId)!}
                // The card's own click opens the session.
                onClick={(e) => e.stopPropagation()}
                className="rounded-sm hover:text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {session.username}
              </Link>
            ) : (
              session.username
            )}
          </span>
          <ColorChip className={`gap-1 text-[11px] ${stateConfig.chip}`}>
            <StateIcon className={`h-3 w-3 ${session.player.state === "buffering" ? "animate-spin" : ""}`} />
            {stateConfig.label}
          </ColorChip>
        </div>

        {/* What's playing */}
        <div className="min-w-0">
          <p className="line-clamp-2 text-sm leading-snug font-semibold">
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onOpenDetail(session);
              }}
              title={`View details for ${formatSessionMediaTitle(session)}`}
              className="rounded-sm text-left focus-visible:outline-none"
            >
              <span className="sr-only">View details for </span>
              {primary}
            </button>
          </p>
          {secondary && (
            <p className="mt-0.5 truncate text-xs text-muted-foreground">{secondary}</p>
          )}
        </div>

        {/* Stream facts */}
        <div className="flex flex-wrap items-center gap-1.5">
          <ColorChip className={`gap-1 ${decisionChipClass(streamInfo.kind)}`}>
            {direct ? (
              <Zap className="h-2.5 w-2.5" />
            ) : (
              <Radio className="h-2.5 w-2.5" />
            )}
            {streamInfo.label}
          </ColorChip>
          {resolution && (
            <QualityChip chip={{ category: "resolution", label: resolution }} />
          )}
          <ColorChip className="gap-1">
            {session.player.local ? (
              <Wifi className="h-2.5 w-2.5" />
            ) : (
              <WifiOff className="h-2.5 w-2.5" />
            )}
            {session.player.local ? "LAN" : "WAN"}
          </ColorChip>
          {session.session.bandwidth > 0 && (
            <ColorChip className="font-mono tabular-nums">
              {formatBandwidth(session.session.bandwidth)}
            </ColorChip>
          )}
          <ColorChip className={`gap-1 ${(SERVER_TYPE_STYLES[session.serverType] ?? DEFAULT_SERVER_STYLE).classes}`}>
            <Server className="h-2.5 w-2.5" />
            {session.serverName}
          </ColorChip>
        </div>

        {/* Transcode summary — only when actually transcoding */}
        {isTranscoding && session.transcoding && (
          <p className="flex items-center gap-1.5 text-amber">
            <Cpu className="h-3 w-3 shrink-0" />
            <span className="truncate font-mono text-[10.5px]">
              {transcodeSummary(session.transcoding)}
            </span>
          </p>
        )}

        {/* Player meta + times + terminate */}
        <div className="mt-auto flex items-end justify-between gap-3 pt-1.5">
          <div className="min-w-0 space-y-0.5 text-[11px] leading-tight text-faint">
            <p className="truncate">{playerMeta}</p>
            <p className="truncate font-mono text-[10.5px] tabular-nums">
              {hasDuration
                ? `${formatDurationClock(session.viewOffset ?? 0)} / ${formatDurationClock(duration)}${eta ? ` · ends ${eta}` : ""}`
                : session.startedAt > 0
                  ? `started ${formatTime(session.startedAt)}`
                  : "—"}
            </p>
          </div>
          <Button
            variant="ghost"
            size="sm"
            className="h-7 shrink-0 bg-destructive/15 text-xs text-destructive hover:bg-destructive hover:text-white"
            onClick={(e) => {
              e.stopPropagation();
              onTerminate(session);
            }}
          >
            <XCircle className="h-3.5 w-3.5 mr-1" />
            Terminate
          </Button>
        </div>
      </div>

      {/* Playback progress — flush along the bottom edge */}
      {hasDuration && (
        <div
          className="absolute inset-x-0 bottom-0 z-20 h-[3px] bg-white/8"
          role="progressbar"
          aria-valuenow={Math.round(progress)}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-label="Playback progress"
        >
          <div
            className={`h-full ${stateConfig.bar} transition-[width] duration-500`}
            style={{ width: `${progress}%` }}
          />
        </div>
      )}
    </div>
  );
});

// --- Active Sessions ---

type TerminateTarget = SessionWithServer | "all" | "selected";

/**
 * The live session list with its selection, the terminate dialog and the
 * detail panel. The list is pushed over `/api/tools/sessions/stream` every
 * time it changes, so it lives here, apart from the maintenance, transcode
 * and blackout panels, which a session update does not re-render.
 */
function ActiveSessionsSection() {
  const [sessions, setSessions] = useState<SessionWithServer[]>([]);
  const [loading, setLoading] = useState(true);
  const [terminating, setTerminating] = useState(false);

  // Selection state
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());

  // Terminate dialog state
  const [terminateDialogOpen, setTerminateDialogOpen] = useState(false);
  const [terminateTarget, setTerminateTarget] = useState<TerminateTarget | null>(null);
  const [selectedMessage, setSelectedMessage] = useState(PRESET_MESSAGES[0]);
  const [customMessage, setCustomMessage] = useState("");

  // Media detail: the shared library panel for a synced item, with the
  // session's playback details on top; the sheet only for an item the library
  // has not synced (nothing to open the panel on).
  const detailPanel = useMediaDetailPanel();
  const { open: openPanel, close: closePanel } = detailPanel;
  // The session the panel was opened for, with the item it resolved to: the
  // panel shows the previous item until the new record loads, and the new
  // session's details must not sit over it meanwhile.
  const [panelSession, setPanelSession] = useState<{ session: SessionWithServer; itemId: string } | null>(null);
  const [sheetSession, setSheetSession] = useState<SessionWithServer | null>(null);
  const detailLookupToken = useRef(0);

  const openSessionDetail = useCallback(async (s: SessionWithServer) => {
    const token = ++detailLookupToken.current;
    const mediaType = sessionMediaType(s.type);
    let itemId: string | null = null;
    if (s.ratingKey && mediaType) {
      try {
        const params = new URLSearchParams({ serverId: s.serverId, ratingKey: s.ratingKey, type: s.type });
        const response = await fetch(`/api/media/by-rating-key?${params}`);
        if (response.ok) itemId = ((await response.json()) as { id?: string }).id ?? null;
      } catch {
        // Fall through to the session-only sheet.
      }
    }
    if (token !== detailLookupToken.current) return;
    if (itemId && mediaType) {
      setSheetSession(null);
      setPanelSession({ session: s, itemId });
      void openPanel({ id: itemId, mediaType });
    } else {
      closePanel();
      setPanelSession(null);
      setSheetSession(s);
    }
  }, [openPanel, closePanel]);

  const [connected, setConnected] = useState(false);
  const eventSourceRef = useRef<EventSource | null>(null);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reconnectDelayRef = useRef(SSE_RECONNECT_DELAY);

  // SSE connection for real-time session updates
  useEffect(() => {
    function connect() {
      if (eventSourceRef.current) {
        eventSourceRef.current.close();
      }

      const es = new EventSource("/api/tools/sessions/stream");
      eventSourceRef.current = es;

      es.onopen = () => {
        // Connection re-established — reset the backoff window.
        reconnectDelayRef.current = SSE_RECONNECT_DELAY;
      };

      es.addEventListener("sessions", (event) => {
        try {
          const data = JSON.parse(event.data);
          const incoming: SessionWithServer[] = data.sessions ?? [];
          setSessions(incoming);
          setLoading(false);
          setConnected(true);
          // The sidebar's stream badge reads this instead of asking every
          // media server again on each `session-changed`.
          publishLiveSessionCount(incoming.length);
          // Successful payload — reset the backoff window.
          reconnectDelayRef.current = SSE_RECONNECT_DELAY;

          // Prune selected keys that no longer exist
          const currentKeys = new Set(incoming.map(sessionKey));
          setSelectedKeys((prev) => {
            const next = new Set<string>();
            for (const k of prev) {
              if (currentKeys.has(k)) next.add(k);
            }
            return next.size === prev.size ? prev : next;
          });
        } catch {
          // Malformed event
        }
      });

      es.onerror = () => {
        setConnected(false);
        // While the stream is down the sidebar reads the count itself.
        publishLiveSessionCount(null);
        es.close();
        eventSourceRef.current = null;

        // Reconnect with exponential backoff (capped) to avoid hammering a
        // down endpoint; the delay is reset to the floor on a successful open.
        const delay = reconnectDelayRef.current;
        reconnectDelayRef.current = Math.min(delay * 2, SSE_RECONNECT_MAX_DELAY);
        reconnectTimerRef.current = setTimeout(connect, delay);
      };
    }

    connect();

    return () => {
      publishLiveSessionCount(null);
      if (eventSourceRef.current) {
        eventSourceRef.current.close();
        eventSourceRef.current = null;
      }
      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
    };
  }, []);

  // One-shot fetch for immediate refresh after termination
  const refreshSessions = useCallback(async () => {
    try {
      const res = await fetch("/api/tools/sessions");
      if (res.ok) {
        const data = await res.json();
        const next: SessionWithServer[] = data.sessions ?? [];
        setSessions(next);
        if (eventSourceRef.current) publishLiveSessionCount(next.length);
      }
    } catch {
      // SSE will pick up changes on next cycle
    }
  }, []);

  // Selection helpers
  const toggleSelect = useCallback((session: SessionWithServer) => {
    const key = sessionKey(session);
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const selectAll = () => {
    setSelectedKeys(new Set(sessions.map(sessionKey)));
  };

  const deselectAll = () => {
    setSelectedKeys(new Set());
  };

  const allSelected = sessions.length > 0 && selectedKeys.size === sessions.length;

  // Open terminate dialog
  const handleTerminateClick = useCallback((target: TerminateTarget) => {
    setTerminateTarget(target);
    setTerminateDialogOpen(true);
  }, []);

  // Resolve which sessions the current target refers to
  const getTargetSessions = (): SessionWithServer[] => {
    if (terminateTarget === "all") return sessions;
    if (terminateTarget === "selected") return sessions.filter((s) => selectedKeys.has(sessionKey(s)));
    if (terminateTarget) return [terminateTarget];
    return [];
  };

  // Execute termination
  const executeTerminate = async () => {
    if (!terminateTarget || !selectedMessage) return;
    setTerminating(true);
    const targetCount = getTargetSessions().length || (terminateTarget === "all" ? sessions.length : 0);

    try {
      // The terminate endpoint returns 200 with { terminated, errors } even
      // when individual terminations fail, so read the bodies rather than
      // assuming success from a resolved fetch.
      const requests: Array<Promise<Response>> = [];
      if (terminateTarget === "all") {
        requests.push(
          fetch("/api/tools/sessions/terminate", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ serverId: "all", message: selectedMessage }),
          })
        );
      } else {
        // Group target sessions by serverId for efficient batch calls
        const targets = getTargetSessions();
        const byServer = new Map<string, string[]>();
        for (const s of targets) {
          const ids = byServer.get(s.serverId) ?? [];
          ids.push(s.sessionId);
          byServer.set(s.serverId, ids);
        }

        for (const [serverId, sessionIds] of byServer) {
          requests.push(
            fetch("/api/tools/sessions/terminate", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ serverId, sessionIds, message: selectedMessage }),
            })
          );
        }
      }

      const responses = await Promise.all(requests);
      let terminated = 0;
      const failures: string[] = [];
      for (const res of responses) {
        if (!res.ok) {
          failures.push(`Request failed (${res.status})`);
          continue;
        }
        const body = (await res.json().catch(() => null)) as
          | { terminated?: number; errors?: string[] }
          | null;
        terminated += body?.terminated ?? 0;
        if (body?.errors?.length) failures.push(...body.errors);
      }

      setSelectedKeys(new Set());
      await refreshSessions();

      if (failures.length > 0) {
        toast.error(
          terminated > 0
            ? `Terminated ${terminated}, but ${failures.length} failed`
            : `Couldn't terminate ${failures.length === 1 ? "the session" : "sessions"}`
        );
      } else {
        toast.success(
          `Terminated ${terminated || targetCount} session${(terminated || targetCount) !== 1 ? "s" : ""}`
        );
      }
    } catch {
      // SSE stream will pick up changes on next cycle
      toast.error("Couldn't terminate sessions");
    } finally {
      setTerminating(false);
      setTerminateDialogOpen(false);
      setTerminateTarget(null);
    }
  };

  return (
    <>
      <div className="space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div className="flex items-center gap-2">
            <h2 className="text-xl font-bold font-display flex items-center gap-2">
              <Monitor className="h-5 w-5" />
              Active Sessions
            </h2>
            {!loading && (
              <Badge variant="secondary" className="text-xs">
                {sessions.length}
              </Badge>
            )}
            {loading && <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />}
            <span
              className={`h-2 w-2 rounded-full ${connected ? "bg-green animate-pulse shadow-[0_0_8px_var(--green)]" : "bg-muted-foreground"}`}
              title={connected ? "Live — connected to server" : "Connecting..."}
              role="status"
              aria-label={connected ? "Live — connected to server" : "Connecting to server"}
            />
            {connected && <span className="text-xs text-green hidden sm:inline">Live</span>}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {sessions.length > 0 && (
              <Button
                variant="outline"
                size="sm"
                onClick={allSelected ? deselectAll : selectAll}
              >
                {allSelected ? (
                  <SquareCheck className="h-4 w-4 mr-1.5" />
                ) : (
                  <Square className="h-4 w-4 mr-1.5" />
                )}
                {allSelected ? "Deselect All" : "Select All"}
              </Button>
            )}
            {selectedKeys.size > 0 && (
              <Button
                variant="destructive"
                size="sm"
                disabled={terminating}
                onClick={() => handleTerminateClick("selected")}
              >
                <XCircle className="h-4 w-4 mr-1.5" />
                Terminate Selected ({selectedKeys.size})
              </Button>
            )}
            <LoadingButton
              variant="outline"
              size="sm"
              className="text-destructive hover:text-destructive hover:bg-destructive/10"
              disabled={sessions.length === 0}
              loading={terminating}
              icon={XCircle}
              iconClassName="h-4 w-4 mr-1.5"
              onClick={() => handleTerminateClick("all")}
            >
              Terminate All
            </LoadingButton>
          </div>
        </div>

        {/* Session list */}
        {!loading && sessions.length === 0 ? (
          <EmptyState
            icon={Monitor}
            title="No active streams"
            description="Streams will appear here when users start playing media."
          />
        ) : (
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3 stagger-children">
            {sessions.map((s) => (
              <SessionCard
                key={sessionKey(s)}
                session={s}
                selected={selectedKeys.has(sessionKey(s))}
                onToggleSelect={toggleSelect}
                onTerminate={handleTerminateClick}
                onOpenDetail={openSessionDetail}
              />
            ))}
          </div>
        )}
      </div>

      {/* Terminate Dialog */}
      <ConfirmDialog
        open={terminateDialogOpen}
        onOpenChange={setTerminateDialogOpen}
        title={
          terminateTarget === "all"
            ? `Terminate All Streams (${sessions.length})`
            : terminateTarget === "selected"
              ? `Terminate Selected Streams (${selectedKeys.size})`
              : terminateTarget
                ? `Terminate Stream — ${terminateTarget.username}`
                : "Terminate Stream"
        }
        description="Select a message to display on the client when the stream is terminated."
        confirmLabel="Terminate"
        confirmIcon={XCircle}
        destructive
        pending={terminating}
        confirmDisabled={!selectedMessage}
        onConfirm={executeTerminate}
      >
        <MessageSelector
          selectedMessage={selectedMessage}
          onSelect={setSelectedMessage}
          customMessage={customMessage}
          onCustomChange={setCustomMessage}
        />
      </ConfirmDialog>

      {detailPanel.panelProps && (
        <MediaDetailSidePanel
          {...detailPanel.panelProps}
          contextSection={panelSession && panelSession.itemId === detailPanel.selectedId && (
            // The live session while it plays; the last one seen once it ends.
            <SessionStreamDetails
              session={sessions.find((x) => sessionKey(x) === sessionKey(panelSession.session)) ?? panelSession.session}
            />
          )}
        />
      )}

      {/* Media Detail Sheet — a session whose item the library has not synced */}
      <Sheet open={!!sheetSession} onOpenChange={(open) => { if (!open) setSheetSession(null); }}>
        <SheetContent side="right" className="pb-safe overflow-y-auto">
          {sheetSession && (
            <>
              <SheetHeader>
                <SheetTitle className="wrap-break-word">{formatSessionMediaTitle(sheetSession)}</SheetTitle>
                <SheetDescription>
                  {sheetSession.type === "episode" ? "TV Episode" : sheetSession.type === "movie" ? "Movie" : sheetSession.type === "track" ? "Track" : sheetSession.type}
                  {sheetSession.year ? ` (${sheetSession.year})` : ""}
                </SheetDescription>
              </SheetHeader>

              <div className="space-y-5 px-4 pb-4">
                {/* Large artwork */}
                {(() => {
                  const artUrl = getSessionArtworkUrl(sheetSession);
                  return artUrl ? (
                    <div className="flex justify-center px-4">
                      <div className="overflow-hidden rounded-xl">
                        <FadeImage
                          src={artUrl}
                          alt={formatSessionMediaTitle(sheetSession)}
                          loading="lazy"
                          className="block max-w-full"
                          style={{ maxHeight: "400px" }}
                          onError={(e) => {
                            (e.target as HTMLImageElement).style.display = "none";
                          }}
                        />
                      </div>
                    </div>
                  ) : null;
                })()}

                {/* Overview */}
                {(sheetSession.tagline || sheetSession.summary || sheetSession.contentRating || sheetSession.studio || sheetSession.genres) && (
                  <div className="space-y-2">
                    <h4 className="eyebrow">Overview</h4>
                    {sheetSession.tagline && (
                      <p className="text-xs italic text-muted-foreground">{sheetSession.tagline}</p>
                    )}
                    {sheetSession.summary && (
                      <p className="text-sm text-muted-foreground leading-relaxed">{sheetSession.summary}</p>
                    )}
                    <div className="flex flex-wrap gap-1.5">
                      {sheetSession.contentRating && <ColorChip>{sheetSession.contentRating}</ColorChip>}
                      {sheetSession.studio && <ColorChip>{sheetSession.studio}</ColorChip>}
                      {/* The ratings chips the detail pages show (ratingChipsOf). */}
                      <RatingChips item={sheetSession} serverType={sheetSession.serverType} />
                    </div>
                    {sheetSession.genres && sheetSession.genres.length > 0 && (
                      <div className="flex flex-wrap gap-1">
                        {sheetSession.genres.map(g => (
                          <ColorChip key={g}>{g}</ColorChip>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                <SessionStreamDetails session={sheetSession} />
              </div>
            </>
          )}
        </SheetContent>
      </Sheet>
    </>
  );
}

// --- Maintenance Mode ---

function MaintenanceModePanel({ knownUsers }: { knownUsers: string[] }) {
  // The layout read whether maintenance is on, so the switch is right in the
  // first paint; the rest of the form comes with the read below.
  const shell = useShellSnapshot();
  const [maintenanceEnabled, setMaintenanceEnabled] = useState(() => shell?.maintenanceActive ?? false);
  const [maintenanceMessage, setMaintenanceMessage] = useState(PRESET_MESSAGES[0]);
  const [maintenanceCustom, setMaintenanceCustom] = useState("");
  const [maintenanceDelay, setMaintenanceDelay] = useState(30);
  const [maintenanceLoading, setMaintenanceLoading] = useState(true);
  const [maintenanceSaving, setMaintenanceSaving] = useState(false);
  const [discordNotifyMaintenance, setDiscordNotifyMaintenance] = useState(false);
  const [maintenanceExcludedUsers, setMaintenanceExcludedUsers] = useState<string[]>([]);

  // Fetch maintenance mode. Shared with the shell's banner check, which reads
  // the same route.
  const fetchMaintenance = useCallback(async () => {
    try {
      const data = await fetchJsonShared<{
        enabled: boolean;
        delay?: number;
        message?: string;
        discordNotifyMaintenance?: boolean;
        excludedUsers?: string[];
      }>("/api/tools/maintenance");
      if (data) {
        setMaintenanceEnabled(data.enabled);
        setMaintenanceDelay(data.delay ?? 30);
        if (data.message) {
          setMaintenanceMessage(data.message);
          if (!PRESET_MESSAGES.includes(data.message)) {
            setMaintenanceCustom(data.message);
          }
        }
        setDiscordNotifyMaintenance(data.discordNotifyMaintenance ?? false);
        setMaintenanceExcludedUsers(data.excludedUsers ?? []);
      }
    } finally {
      setMaintenanceLoading(false);
    }
  }, []);

  useEffect(() => {
    void (async () => { await fetchMaintenance(); })();
  }, [fetchMaintenance]);

  // Sends exactly the fields given: the route keeps the rest, so a save that
  // lands late can never write back another field's stale value (or flip the
  // switch).
  const saveMaintenance = async (payload: { enabled?: boolean; message?: string; delay?: number; discordNotifyMaintenance?: boolean; excludedUsers?: string[] }) => {
    try {
      const res = await fetch("/api/tools/maintenance", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      return res.ok;
    } catch {
      return false;
    }
  };

  const toggleMaintenance = async (enabled: boolean) => {
    setMaintenanceSaving(true);
    setMaintenanceEnabled(enabled);
    try {
      // The message shown is what the enforcer should send, so it goes with the
      // toggle (a fresh row stores "" while the form shows the first preset).
      const ok = await saveMaintenance({ enabled, message: maintenanceMessage });
      if (!ok) {
        setMaintenanceEnabled(!enabled);
        toast.error("Couldn't update maintenance mode");
        return;
      }
      window.dispatchEvent(new CustomEvent("maintenance-changed", { detail: { enabled } }));
      toast.success(enabled ? "Maintenance mode enabled" : "Maintenance mode disabled");
    } finally {
      setMaintenanceSaving(false);
    }
  };

  // Persist a maintenance edit and, if the server rejects it, tell the user and
  // resync the form from the server so the UI never silently diverges from what
  // the enforcer will actually apply.
  const persistMaintenance = async (overrides: Parameters<typeof saveMaintenance>[0]) => {
    const ok = await saveMaintenance(overrides);
    if (!ok) {
      toast.error("Couldn't save maintenance settings");
      await fetchMaintenance();
      return;
    }
    toast.success("Maintenance settings saved", { id: "maintenance-settings-saved" });
  };

  // Saved whether or not maintenance is on, so edits made while it is off
  // survive a reload.
  const saveMaintenanceMessage = useDebouncedSave((message: string) => {
    void persistMaintenance({ message });
  });
  const saveMaintenanceDelay = useDebouncedSave((delay: number) => {
    void persistMaintenance({ delay });
  });

  const updateMaintenanceMessage = (message: string) => {
    setMaintenanceMessage(message);
    if (message) saveMaintenanceMessage(message);
  };

  const updateMaintenanceDelay = (delay: number) => {
    setMaintenanceDelay(delay);
    saveMaintenanceDelay(delay);
  };

  return (
    <div className="space-y-4 min-w-0">
      <h2 className="text-xl font-bold font-display flex items-center gap-2">
        <Shield className="h-5 w-5" />
        Maintenance Mode
      </h2>

      <Card className={`overflow-hidden transition-colors ${maintenanceEnabled ? "border-amber/40 bg-amber/5" : ""}`}>
        <CardHeader className="pb-3">
          <div className="flex items-center justify-between gap-3">
            <div className="space-y-1 min-w-0">
              <CardTitle className="text-base/6 flex items-center gap-2">
                {maintenanceEnabled && (
                  <AlertTriangle className="h-4 w-4 text-amber shrink-0" />
                )}
                {maintenanceEnabled ? "Maintenance Mode Active" : "Maintenance Mode"}
              </CardTitle>
              <CardDescription>
                {maintenanceEnabled
                  ? `Streams will be automatically terminated after ${maintenanceDelay} seconds`
                  : "When enabled, every stream from a non-excluded user is terminated after the delay with your chosen message"}
              </CardDescription>
            </div>
            <Switch
              checked={maintenanceEnabled}
              onCheckedChange={toggleMaintenance}
              disabled={maintenanceLoading || maintenanceSaving}
              className="shrink-0"
            />
          </div>
        </CardHeader>

        <CardContent>
          {/* Disabled until the saved settings load: an edit made before then
              would be saved over them with the form's defaults. */}
          <fieldset disabled={maintenanceLoading} className="space-y-4 min-w-0 border-0 p-0 m-0">
          {/* Delay input */}
          <div className="space-y-1.5">
            <Label className="eyebrow">
              Termination Delay (seconds)
            </Label>
            <DelayInput value={maintenanceDelay} onChange={updateMaintenanceDelay} />
            <p className="text-[11px] text-muted-foreground">
              Time before a stream is terminated (0 for immediate)
            </p>
          </div>

          {/* Message selector */}
          <MessageSelector
            selectedMessage={maintenanceMessage}
            onSelect={updateMaintenanceMessage}
            customMessage={maintenanceCustom}
            onCustomChange={(msg) => {
              setMaintenanceCustom(msg);
              updateMaintenanceMessage(msg);
            }}
          />

          {/* Discord notification toggle */}
          <div className="flex items-center justify-between gap-3 rounded-md bg-muted/30 px-3 py-2.5">
            <div className="min-w-0">
              <p className="text-sm font-medium">Notify Discord</p>
              <p className="text-[11px] text-muted-foreground">
                Send a Discord notification when maintenance mode is toggled
              </p>
            </div>
            <Switch
              checked={discordNotifyMaintenance}
              onCheckedChange={(checked) => {
                setDiscordNotifyMaintenance(checked);
                void persistMaintenance({ discordNotifyMaintenance: checked });
              }}
              disabled={maintenanceLoading}
              className="shrink-0"
            />
          </div>

          {/* Excluded users */}
          <ExcludedUsersSelect
            selected={maintenanceExcludedUsers}
            onChange={(users) => {
              setMaintenanceExcludedUsers(users);
              void persistMaintenance({ excludedUsers: users });
            }}
            knownUsers={knownUsers}
          />
          </fieldset>
        </CardContent>
      </Card>
    </div>
  );
}

// --- Transcode Manager ---

function TranscodeManagerPanel({ knownUsers }: { knownUsers: string[] }) {
  const [transcodeEnabled, setTranscodeEnabled] = useState(false);
  const [transcodeMessage, setTranscodeMessage] = useState(TRANSCODE_PRESET_MESSAGES[0]);
  const [transcodeCustom, setTranscodeCustom] = useState("");
  const [transcodeDelay, setTranscodeDelay] = useState(30);
  const [transcodeCriteria, setTranscodeCriteria] = useState<TranscodeCriteria>(DEFAULT_CRITERIA);
  const [transcodeLoading, setTranscodeLoading] = useState(true);
  const [transcodeSaving, setTranscodeSaving] = useState(false);
  const [transcodeExcludedUsers, setTranscodeExcludedUsers] = useState<string[]>([]);
  const [transcodeExemptHardware, setTranscodeExemptHardware] = useState(false);

  // Fetch transcode manager settings
  const fetchTranscodeManager = useCallback(async () => {
    try {
      const res = await fetch("/api/tools/transcode-manager");
      if (res.ok) {
        const data = await res.json();
        setTranscodeEnabled(data.enabled);
        setTranscodeDelay(data.delay ?? 30);
        setTranscodeCriteria(data.criteria ?? DEFAULT_CRITERIA);
        if (data.message) {
          setTranscodeMessage(data.message);
          if (!TRANSCODE_PRESET_MESSAGES.includes(data.message)) {
            setTranscodeCustom(data.message);
          }
        }
        setTranscodeExcludedUsers(data.excludedUsers ?? []);
        setTranscodeExemptHardware(data.exemptHardware ?? false);
      }
    } catch {
      // Silent
    } finally {
      setTranscodeLoading(false);
    }
  }, []);

  useEffect(() => {
    void (async () => { await fetchTranscodeManager(); })();
  }, [fetchTranscodeManager]);

  // Sends exactly the fields given (see saveMaintenance).
  const saveTranscodeManager = async (payload: {
    enabled?: boolean;
    message?: string;
    delay?: number;
    criteria?: TranscodeCriteria;
    excludedUsers?: string[];
    exemptHardware?: boolean;
  }) => {
    try {
      const res = await fetch("/api/tools/transcode-manager", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      return res.ok;
    } catch {
      return false;
    }
  };

  const toggleTranscodeManager = async (enabled: boolean) => {
    setTranscodeSaving(true);
    setTranscodeEnabled(enabled);
    try {
      const ok = await saveTranscodeManager({ enabled, message: transcodeMessage });
      if (!ok) {
        setTranscodeEnabled(!enabled);
        toast.error("Couldn't update transcode manager");
        return;
      }
      toast.success(enabled ? "Transcode manager enabled" : "Transcode manager disabled");
    } finally {
      setTranscodeSaving(false);
    }
  };

  // As persistMaintenance, but for the transcode manager.
  const persistTranscode = async (overrides: Parameters<typeof saveTranscodeManager>[0]) => {
    const ok = await saveTranscodeManager(overrides);
    if (!ok) {
      toast.error("Couldn't save transcode settings");
      await fetchTranscodeManager();
      return;
    }
    toast.success("Transcode settings saved", { id: "transcode-settings-saved" });
  };

  // Saved whether or not the manager is on, so edits made while it is off
  // survive a reload.
  const saveTranscodeMessage = useDebouncedSave((message: string) => {
    void persistTranscode({ message });
  });
  const saveTranscodeDelay = useDebouncedSave((delay: number) => {
    void persistTranscode({ delay });
  });

  const updateTranscodeMessage = (message: string) => {
    setTranscodeMessage(message);
    if (message) saveTranscodeMessage(message);
  };

  const updateTranscodeDelay = (delay: number) => {
    setTranscodeDelay(delay);
    saveTranscodeDelay(delay);
  };

  const updateTranscodeCriteria = (key: keyof TranscodeCriteria, checked: boolean) => {
    const updated = { ...transcodeCriteria, [key]: checked };
    setTranscodeCriteria(updated);
    void persistTranscode({ criteria: updated });
  };

  return (
    <div className="space-y-4 min-w-0">
      <h2 className="text-xl font-bold font-display flex items-center gap-2">
        <Radio className="h-5 w-5" />
        Transcode Manager
      </h2>

      <Card className={`overflow-hidden transition-colors ${transcodeEnabled ? "border-amber/40 bg-amber/5" : ""}`}>
        <CardHeader className="pb-3">
          <div className="flex items-center justify-between gap-3">
            <div className="space-y-1 min-w-0">
              <CardTitle className="text-base/6 flex items-center gap-2">
                {transcodeEnabled && (
                  <AlertTriangle className="h-4 w-4 text-amber shrink-0" />
                )}
                {transcodeEnabled ? "Transcode Manager Active" : "Transcode Manager"}
              </CardTitle>
              <CardDescription>
                {transcodeEnabled
                  ? `Matching transcoding streams will be terminated after ${transcodeDelay} seconds`
                  : "When enabled, streams matching selected criteria will be automatically terminated"}
              </CardDescription>
            </div>
            <Switch
              checked={transcodeEnabled}
              onCheckedChange={toggleTranscodeManager}
              disabled={transcodeLoading || transcodeSaving}
              className="shrink-0"
            />
          </div>
        </CardHeader>

        <CardContent>
          {/* Disabled until the saved settings load: an edit made before then
              would be saved over them with the form's defaults. */}
          <fieldset disabled={transcodeLoading} className="space-y-4 min-w-0 border-0 p-0 m-0">
          {/* Delay input */}
          <div className="space-y-1.5">
            <Label className="eyebrow">
              Termination Delay (seconds)
            </Label>
            <DelayInput value={transcodeDelay} onChange={updateTranscodeDelay} />
            <p className="text-[11px] text-muted-foreground">
              Time before a matching stream is terminated (0 for immediate)
            </p>
          </div>

          {/* Criteria toggles */}
          <div className="space-y-1.5">
            <Label className="eyebrow">
              Termination Criteria
            </Label>
            <p className="text-[11px] text-muted-foreground pb-1">
              If any enabled criterion matches a stream, it will be terminated after the delay
            </p>
            {CRITERIA_OPTIONS.map(({ key, label, desc }) => (
              <div key={key} className="flex items-center justify-between gap-3 rounded-md bg-muted/50 px-3 py-2">
                <div className="min-w-0">
                  <p className="text-sm font-medium">{label}</p>
                  <p className="text-[11px] text-muted-foreground">{desc}</p>
                </div>
                <Switch
                  checked={transcodeCriteria[key]}
                  onCheckedChange={(checked) => updateTranscodeCriteria(key, checked)}
                  className="shrink-0"
                />
              </div>
            ))}
          </div>

          {/* Hardware exemption */}
          <div className="flex items-center justify-between gap-3 rounded-md bg-muted/50 px-3 py-2">
            <div className="min-w-0">
              <p className="text-sm font-medium">Skip hardware transcodes</p>
              <p className="text-[11px] text-muted-foreground">
                Never terminate a stream the server is encoding on a GPU, whatever the criteria say.
                Hardware encoding spares the CPU but not the GPU &mdash; check the stream&apos;s speed
                (below 1.0&times; means it isn&apos;t keeping up).
              </p>
            </div>
            <Switch
              checked={transcodeExemptHardware}
              onCheckedChange={(checked) => {
                setTranscodeExemptHardware(checked);
                void persistTranscode({ exemptHardware: checked });
              }}
              className="shrink-0"
            />
          </div>

          {/* Termination message */}
          <MessageSelector
            selectedMessage={transcodeMessage}
            onSelect={updateTranscodeMessage}
            customMessage={transcodeCustom}
            messages={TRANSCODE_PRESET_MESSAGES}
            onCustomChange={(msg) => {
              setTranscodeCustom(msg);
              updateTranscodeMessage(msg);
            }}
          />

          {/* Excluded users */}
          <ExcludedUsersSelect
            selected={transcodeExcludedUsers}
            onChange={(users) => {
              setTranscodeExcludedUsers(users);
              void persistTranscode({ excludedUsers: users });
            }}
            knownUsers={knownUsers}
          />
          </fieldset>
        </CardContent>
      </Card>
    </div>
  );
}

// --- Blackout Schedules ---

function BlackoutSchedulesSection({ knownUsers }: { knownUsers: string[] }) {
  const [blackoutSchedules, setBlackoutSchedules] = useState<BlackoutSchedule[]>([]);
  const [blackoutLoading, setBlackoutLoading] = useState(false);
  const [showBlackoutDialog, setShowBlackoutDialog] = useState(false);
  const [editingBlackout, setEditingBlackout] = useState<BlackoutSchedule | null>(null);
  const [blackoutForm, setBlackoutForm] = useState({ ...DEFAULT_BLACKOUT_FORM });
  const [blackoutSaving, setBlackoutSaving] = useState(false);
  const [deleteBlackoutId, setDeleteBlackoutId] = useState<string | null>(null);

  // Fetch blackout schedules
  const fetchBlackoutSchedules = useCallback(async () => {
    setBlackoutLoading(true);
    try {
      const res = await fetch("/api/tools/blackout");
      if (res.ok) {
        const data = await res.json();
        setBlackoutSchedules(data.schedules ?? []);
      }
    } catch {
      // Silent
    } finally {
      setBlackoutLoading(false);
    }
  }, []);

  useEffect(() => {
    void (async () => { await fetchBlackoutSchedules(); })();
  }, [fetchBlackoutSchedules]);

  // Save (create or update) a blackout schedule
  const saveBlackout = async () => {
    setBlackoutSaving(true);
    try {
      const payload = {
        name: blackoutForm.name,
        scheduleType: blackoutForm.scheduleType,
        startDate:
          blackoutForm.scheduleType === "one_time" && blackoutForm.startDate
            ? new Date(blackoutForm.startDate).toISOString()
            : null,
        endDate:
          blackoutForm.scheduleType === "one_time" && blackoutForm.endDate
            ? new Date(blackoutForm.endDate).toISOString()
            : null,
        daysOfWeek: blackoutForm.scheduleType === "recurring" ? blackoutForm.daysOfWeek : null,
        startTime: blackoutForm.scheduleType === "recurring" ? blackoutForm.startTime || null : null,
        endTime: blackoutForm.scheduleType === "recurring" ? blackoutForm.endTime || null : null,
        action: blackoutForm.action,
        message: blackoutForm.message,
        delay: blackoutForm.action === "warn_then_terminate" ? blackoutForm.delay : 0,
        excludedUsers: blackoutForm.excludedUsers,
      };

      const url = editingBlackout
        ? `/api/tools/blackout/${editingBlackout.id}`
        : "/api/tools/blackout";
      const method = editingBlackout ? "PUT" : "POST";

      const res = await fetch(url, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      if (res.ok) {
        await fetchBlackoutSchedules();
        setShowBlackoutDialog(false);
        setEditingBlackout(null);
        toast.success(editingBlackout ? "Blackout schedule updated" : "Blackout schedule created");
      } else {
        const data = await res.json().catch(() => ({}));
        toast.error("Couldn't save blackout schedule", { description: data.error });
      }
    } catch {
      toast.error("Couldn't save blackout schedule");
    } finally {
      setBlackoutSaving(false);
    }
  };

  // Delete a blackout schedule
  const deleteBlackout = async (id: string) => {
    try {
      const res = await fetch(`/api/tools/blackout/${id}`, { method: "DELETE" });
      if (res.ok) {
        await fetchBlackoutSchedules();
        toast.success("Blackout schedule deleted");
      } else {
        toast.error("Couldn't delete blackout schedule");
      }
    } catch {
      toast.error("Couldn't delete blackout schedule");
    } finally {
      setDeleteBlackoutId(null);
    }
  };

  // Toggle a blackout schedule enabled/disabled
  const toggleBlackoutEnabled = async (id: string, currentEnabled: boolean) => {
    // Optimistic update
    setBlackoutSchedules((prev) =>
      prev.map((s) => (s.id === id ? { ...s, enabled: !currentEnabled } : s))
    );
    try {
      const res = await fetch(`/api/tools/blackout/${id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: !currentEnabled }),
      });
      if (!res.ok) throw new Error("request failed");
    } catch {
      // Revert on failure
      setBlackoutSchedules((prev) =>
        prev.map((s) => (s.id === id ? { ...s, enabled: currentEnabled } : s))
      );
      toast.error("Couldn't update blackout schedule");
    }
  };

  // Open dialog for new blackout schedule
  const openNewBlackout = () => {
    setEditingBlackout(null);
    setBlackoutForm({ ...DEFAULT_BLACKOUT_FORM });
    setShowBlackoutDialog(true);
  };

  // Open dialog for editing an existing blackout schedule
  const openEditBlackout = (schedule: BlackoutSchedule) => {
    setEditingBlackout(schedule);
    setBlackoutForm({
      name: schedule.name,
      scheduleType: schedule.scheduleType,
      startDate: schedule.startDate ? toDatetimeLocalValue(new Date(schedule.startDate)) : "",
      endDate: schedule.endDate ? toDatetimeLocalValue(new Date(schedule.endDate)) : "",
      daysOfWeek: schedule.daysOfWeek ?? [],
      startTime: schedule.startTime ?? "",
      endTime: schedule.endTime ?? "",
      action: schedule.action,
      message: schedule.message,
      delay: schedule.delay,
      excludedUsers: schedule.excludedUsers ?? [],
    });
    setShowBlackoutDialog(true);
  };

  // Toggle a day in/out of the daysOfWeek array
  const toggleBlackoutDay = (day: number) => {
    setBlackoutForm((prev) => {
      const days = prev.daysOfWeek.includes(day)
        ? prev.daysOfWeek.filter((d) => d !== day)
        : [...prev.daysOfWeek, day].sort((a, b) => a - b);
      return { ...prev, daysOfWeek: days };
    });
  };

  return (
    <>
      <div className="space-y-4">
        <div className="flex items-center justify-between">
          <h2 className="text-xl font-bold font-display flex items-center gap-2">
            <CalendarClock className="h-5 w-5" />
            Blackout Schedules
          </h2>
          <Button size="sm" onClick={openNewBlackout}>
            <Plus className="h-4 w-4 mr-1.5" />
            New Schedule
          </Button>
        </div>

        {blackoutLoading ? (
          <div className="flex items-center justify-center py-8">
            <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
          </div>
        ) : blackoutSchedules.length === 0 ? (
          <EmptyState
            icon={CalendarClock}
            title="No blackout schedules"
            description="Create schedules to automatically terminate streams during specific time periods."
          />
        ) : (
          <div className="space-y-3">
            {blackoutSchedules.map((schedule) => (
              <Card key={schedule.id} className={schedule.enabled ? "border-amber/30 bg-amber/5" : ""}>
                <CardContent className="p-4">
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex-1 min-w-0 space-y-1">
                      <div className="flex items-center gap-2">
                        <span className="font-medium text-sm">{schedule.name}</span>
                        <ColorChip className="bg-muted/40 text-muted-foreground">
                          {schedule.scheduleType === "one_time" ? "One-Time" : "Recurring"}
                        </ColorChip>
                        <ColorChip
                          className={
                            schedule.action === "terminate_immediate"
                              ? "border-red/25 bg-red-dim text-red"
                              : schedule.action === "warn_then_terminate"
                                ? "border-amber/25 bg-amber-dim text-amber"
                                : "border-sky/25 bg-sky-dim text-sky"
                          }
                        >
                          {BLACKOUT_ACTION_LABELS[schedule.action] ?? schedule.action}
                        </ColorChip>
                      </div>
                      <p className="text-xs text-muted-foreground">
                        {formatScheduleWindow(schedule)}
                      </p>
                      {schedule.action === "warn_then_terminate" && (
                        <p className="text-[10px] text-muted-foreground">
                          Delay: {schedule.delay}s
                        </p>
                      )}
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <Switch
                        checked={schedule.enabled}
                        onCheckedChange={() => toggleBlackoutEnabled(schedule.id, schedule.enabled)}
                      />
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        onClick={() => openEditBlackout(schedule)}
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        className="text-destructive hover:text-destructive hover:bg-destructive/10"
                        onClick={() => setDeleteBlackoutId(schedule.id)}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  </div>
                </CardContent>
              </Card>
            ))}
          </div>
        )}
      </div>

      {/* Blackout Create/Edit Dialog */}
      <Dialog open={showBlackoutDialog} onOpenChange={setShowBlackoutDialog}>
        <DialogContent className="max-w-lg max-h-[85dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>
              {editingBlackout ? "Edit Blackout Schedule" : "New Blackout Schedule"}
            </DialogTitle>
            <DialogDescription>
              {editingBlackout
                ? "Update the schedule settings below"
                : "Configure when streams should be automatically terminated"}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4">
            {/* Name */}
            <div className="space-y-1.5">
              <Label>Name</Label>
              <Input
                placeholder="e.g., Weekend Maintenance"
                value={blackoutForm.name}
                onChange={(e) => setBlackoutForm((f) => ({ ...f, name: e.target.value }))}
              />
            </div>

            {/* Schedule Type */}
            <div className="space-y-1.5">
              <Label>Schedule Type</Label>
              <Select
                value={blackoutForm.scheduleType}
                onValueChange={(v) => setBlackoutForm((f) => ({ ...f, scheduleType: v }))}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="one_time">One-Time</SelectItem>
                  <SelectItem value="recurring">Recurring</SelectItem>
                </SelectContent>
              </Select>
            </div>

            {/* One-time: date range */}
            {blackoutForm.scheduleType === "one_time" && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <Label>Start Date/Time</Label>
                  <Input
                    type="datetime-local"
                    value={blackoutForm.startDate}
                    onChange={(e) => setBlackoutForm((f) => ({ ...f, startDate: e.target.value }))}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label>End Date/Time</Label>
                  <Input
                    type="datetime-local"
                    value={blackoutForm.endDate}
                    onChange={(e) => setBlackoutForm((f) => ({ ...f, endDate: e.target.value }))}
                  />
                </div>
              </div>
            )}

            {/* Recurring: days of week + time range */}
            {blackoutForm.scheduleType === "recurring" && (
              <>
                <div className="space-y-1.5">
                  <Label>Days of Week</Label>
                  <DayOfWeekPicker value={blackoutForm.daysOfWeek} onToggle={toggleBlackoutDay} />
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="space-y-1.5">
                    <Label>Start Time</Label>
                    <Input
                      type="time"
                      value={blackoutForm.startTime}
                      onChange={(e) => setBlackoutForm((f) => ({ ...f, startTime: e.target.value }))}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label>End Time</Label>
                    <Input
                      type="time"
                      value={blackoutForm.endTime}
                      onChange={(e) => setBlackoutForm((f) => ({ ...f, endTime: e.target.value }))}
                    />
                  </div>
                </div>
              </>
            )}

            {/* Action */}
            <div className="space-y-1.5">
              <Label>Action</Label>
              <Select
                value={blackoutForm.action}
                onValueChange={(v) => setBlackoutForm((f) => ({ ...f, action: v }))}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="terminate_immediate">Terminate Immediately</SelectItem>
                  <SelectItem value="warn_then_terminate">Warn then Terminate</SelectItem>
                  <SelectItem value="block_new_only">Block New Only</SelectItem>
                </SelectContent>
              </Select>
              <p className="text-[11px] text-muted-foreground">
                {blackoutForm.action === "terminate_immediate" && "All active streams will be immediately terminated"}
                {blackoutForm.action === "warn_then_terminate" && "Streams will be terminated after the delay period"}
                {blackoutForm.action === "block_new_only" && "Existing streams continue, but new streams are terminated"}
              </p>
            </div>

            {/* Delay (only for warn_then_terminate) */}
            {blackoutForm.action === "warn_then_terminate" && (
              <div className="space-y-1.5">
                <Label>Delay (seconds)</Label>
                <Input
                  type="number"
                  min={0}
                  max={MAX_TERMINATION_DELAY_SECONDS}
                  value={blackoutForm.delay}
                  onChange={(e) => {
                    const val = parseInt(e.target.value, 10);
                    if (!isNaN(val) && val >= 0)
                      setBlackoutForm((f) => ({ ...f, delay: Math.min(val, MAX_TERMINATION_DELAY_SECONDS) }));
                  }}
                  className="w-full sm:w-24"
                />
              </div>
            )}

            {/* Message */}
            <div className="space-y-1.5">
              <Label>Termination Message</Label>
              <Input
                placeholder="Message shown to users..."
                value={blackoutForm.message}
                onChange={(e) => setBlackoutForm((f) => ({ ...f, message: e.target.value }))}
              />
            </div>

            {/* Excluded users */}
            <ExcludedUsersSelect
              selected={blackoutForm.excludedUsers}
              onChange={(users) => setBlackoutForm((f) => ({ ...f, excludedUsers: users }))}
              knownUsers={knownUsers}
            />
          </div>

          <DialogFooter>
            <Button variant="outline" onClick={() => setShowBlackoutDialog(false)}>
              Cancel
            </Button>
            <LoadingButton
              onClick={saveBlackout}
              loading={blackoutSaving}
              disabled={!blackoutForm.name.trim()}
              iconClassName="h-4 w-4 mr-1.5"
            >
              {editingBlackout ? "Update" : "Create"}
            </LoadingButton>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Blackout Delete Confirmation */}
      <ConfirmDialog
        open={!!deleteBlackoutId}
        onOpenChange={(open) => { if (!open) setDeleteBlackoutId(null); }}
        title="Delete Blackout Schedule"
        description="This will permanently delete this blackout schedule. This action cannot be undone."
        confirmLabel="Delete"
        destructive
        onConfirm={() => {
          if (deleteBlackoutId) void deleteBlackout(deleteBlackoutId);
        }}
      />
    </>
  );
}

// --- Main Page ---

export default function StreamManagerPage() {
  // Known users from media servers (for exclusion dropdowns)
  const [knownUsers, setKnownUsers] = useState<string[]>([]);

  useEffect(() => {
    fetch("/api/tools/users")
      .then((res) => (res.ok ? res.json() : { users: [] }))
      .then((data) => setKnownUsers(data.users ?? []))
      .catch(() => {});
  }, []);

  return (
    <div className="p-4 sm:p-6 lg:p-8 space-y-6 min-w-0">
      <PageHeader
        title="Stream Manager"
        description="Monitor and manage active streams across your media servers"
      />

      <ActiveSessionsSection />

      <Separator />

      {/* Maintenance Mode + Transcode Manager grid */}
      <div className="grid gap-6 lg:grid-cols-2 min-w-0 animate-fade-in-up">
        <MaintenanceModePanel knownUsers={knownUsers} />
        <TranscodeManagerPanel knownUsers={knownUsers} />
      </div>

      <Separator />

      <BlackoutSchedulesSection knownUsers={knownUsers} />
    </div>
  );
}
