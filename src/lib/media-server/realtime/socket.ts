import WebSocket, { type RawData } from "ws";
import type { MediaServerType } from "@/generated/prisma/client";
import { stripTrailingSlashes } from "@/lib/url-normalize";

/**
 * Minimal transport interface the connection layer depends on, so unit tests
 * can inject a fake socket instead of opening a real WebSocket.
 */
export interface RealtimeSocket {
  send(data: string): void;
  close(): void;
  ping(): void;
  onOpen(cb: () => void): void;
  onMessage(cb: (data: string) => void): void;
  onClose(cb: (code: number, reason: string) => void): void;
  onError(cb: (err: Error) => void): void;
}

export type SocketFactory = (
  url: string,
  options: { rejectUnauthorized: boolean; headers?: Record<string, string> },
) => RealtimeSocket;

/** Convert an http(s) base URL to a ws(s) URL, stripping trailing slashes. */
export function toWsBase(url: string): string {
  const trimmed = stripTrailingSlashes(url);
  if (trimmed.startsWith("https://")) return "wss://" + trimmed.slice("https://".length);
  if (trimmed.startsWith("http://")) return "ws://" + trimmed.slice("http://".length);
  if (trimmed.startsWith("wss://") || trimmed.startsWith("ws://")) return trimmed;
  // Bare host — default to plaintext ws (LAN media servers are commonly http).
  return "ws://" + trimmed;
}

/**
 * Build the per-server realtime WebSocket URL. It never carries the access
 * token: the handshake authenticates with the header from
 * `buildRealtimeHeaders`, because a URL ends up in reverse-proxy access logs
 * and in error messages (`ws` throws `Invalid URL: <url>`).
 */
export function buildRealtimeUrl(type: MediaServerType, url: string): string {
  const wsBase = toWsBase(url);
  switch (type) {
    case "PLEX":
      return `${wsBase}/:/websockets/notifications`;
    case "JELLYFIN":
      return `${wsBase}/socket?deviceId=librariarr`;
    case "EMBY":
      return `${wsBase}/embywebsocket?deviceId=librariarr`;
    default:
      throw new Error(`Unsupported media server type for realtime: ${type}`);
  }
}

/** Auth headers sent on the handshake: the only place the token travels. */
export function buildRealtimeHeaders(type: MediaServerType, token: string): Record<string, string> {
  switch (type) {
    case "PLEX":
      return { "X-Plex-Token": token, "X-Plex-Client-Identifier": "librariarr" };
    case "JELLYFIN":
      return {
        Authorization: `MediaBrowser Client="Librariarr", Device="Server", DeviceId="librariarr", Version="1.0.0", Token="${token}"`,
      };
    case "EMBY":
      return { "X-Emby-Token": token };
    default:
      return {};
  }
}

function rawToString(data: RawData): string {
  if (typeof data === "string") return data;
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  return (data as Buffer).toString("utf8");
}

const TOKEN_PARAM = /((?:X-Plex-Token|api_key)=)[^&\s"']+/gi;

/**
 * `text` with the server's token masked wherever it appears — as itself, URL
 * encoded, or as the value of a `X-Plex-Token` / `api_key` parameter. The URL
 * `buildRealtimeUrl` makes no longer carries the token; this is the backstop
 * for an error that quotes it some other way.
 */
export function redactRealtimeToken(text: string, token: string | null | undefined): string {
  let out = text.replace(TOKEN_PARAM, "$1••••••••");
  if (token && token.length >= 4) {
    for (const form of new Set([token, encodeURIComponent(token)])) out = out.split(form).join("••••••••");
  }
  return out;
}

/** Production socket factory backed by the `ws` package. */
export const wsSocketFactory: SocketFactory = (url, options) => {
  const socket = new WebSocket(url, {
    rejectUnauthorized: options.rejectUnauthorized,
    headers: options.headers,
    handshakeTimeout: 15_000,
  });

  return {
    send: (data) => {
      try {
        socket.send(data);
      } catch {
        // Socket not open (racing a close) — drop the frame.
      }
    },
    close: () => {
      try {
        socket.close();
      } catch {
        // Already closing/closed.
      }
    },
    ping: () => {
      try {
        socket.ping();
      } catch {
        // Not open — the keepalive interval will be torn down on close.
      }
    },
    onOpen: (cb) => socket.on("open", cb),
    onMessage: (cb) => socket.on("message", (data: RawData) => cb(rawToString(data))),
    onClose: (cb) =>
      socket.on("close", (code: number, reason: Buffer) => cb(code, reason?.toString?.("utf8") ?? "")),
    onError: (cb) => socket.on("error", cb),
  };
};
