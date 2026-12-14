import type { ActivityPoint } from "@/components/activity-line-chart";
import type { UserRange } from "@/lib/media/user-url";

// The JSON of GET /api/users/profile.

export interface ProfileServer {
  id: string;
  name: string;
  type: string;
  plays: number;
  firstPlayedAt: string | null;
  lastPlayedAt: string | null;
}

export interface TopTitle {
  mediaItemId: string;
  title: string;
  year: number | null;
  plays: number;
  items: number;
  lastPlayedAt: string | null;
  seriesKey: string | null;
}

export interface BreakdownEntry {
  name: string;
  plays: number;
}

export interface Profile {
  username: string;
  servers: ProfileServer[];
  totals: {
    plays: number;
    completedPlays: number;
    items: number;
    movies: number;
    episodes: number;
    shows: number;
    tracks: number;
    artists: number;
    watchTimeMs: number;
    firstPlayedAt: string | null;
    lastPlayedAt: string | null;
  };
  playsByType: { MOVIE: number; SERIES: number; MUSIC: number };
  range: UserRange;
  serverId: string | null;
  since: string | null;
  activity: { unit: "day" | "week" | "month"; buckets: ActivityPoint[] };
  topMovies: TopTitle[];
  topShows: TopTitle[];
  topArtists: TopTitle[];
  platforms: BreakdownEntry[];
  devices: BreakdownEntry[];
  streams: { directPlay: number; directStream: number; transcode: number; unknown: number };
}

export const PROFILE_EVENTS = ["watch-history:updated", "server:changed", "sync:completed"] as const;

export function plural(n: number, one: string, many: string = `${one}s`): string {
  return `${n.toLocaleString()} ${n === 1 ? one : many}`;
}
