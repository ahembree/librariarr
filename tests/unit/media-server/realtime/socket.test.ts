import { describe, it, expect } from "vitest";
import { toWsBase, buildRealtimeUrl, buildRealtimeHeaders } from "@/lib/media-server/realtime/socket";

describe("toWsBase", () => {
  it("maps http→ws and https→wss and strips trailing slashes", () => {
    expect(toWsBase("http://plex:32400")).toBe("ws://plex:32400");
    expect(toWsBase("https://jf.example.com/")).toBe("wss://jf.example.com");
    expect(toWsBase("https://host//")).toBe("wss://host");
  });

  it("passes through ws/wss and defaults a bare host to ws", () => {
    expect(toWsBase("wss://host")).toBe("wss://host");
    expect(toWsBase("ws://host")).toBe("ws://host");
    expect(toWsBase("host:8096")).toBe("ws://host:8096");
  });
});

describe("buildRealtimeUrl", () => {
  it("builds the Plex notifications URL", () => {
    expect(buildRealtimeUrl("PLEX", "http://plex:32400")).toBe("ws://plex:32400/:/websockets/notifications");
  });

  it("builds the Jellyfin socket URL", () => {
    expect(buildRealtimeUrl("JELLYFIN", "https://jf/")).toBe("wss://jf/socket?deviceId=librariarr");
  });

  // A URL is written to reverse-proxy access logs and quoted in `ws` errors
  // (`Invalid URL: <url>`), so the token goes in the handshake header only.
  it.each(["PLEX", "JELLYFIN", "EMBY"] as const)("never puts the token in the %s URL", (type) => {
    const url = buildRealtimeUrl(type, "http://media:8096");
    expect(url).not.toMatch(/token|api_key/i);
    expect(Object.values(buildRealtimeHeaders(type, "SECRET")).join(" ")).toContain("SECRET");
  });

  it("builds the Emby websocket URL", () => {
    expect(buildRealtimeUrl("EMBY", "http://emby:8096")).toBe("ws://emby:8096/embywebsocket?deviceId=librariarr");
  });
});

describe("buildRealtimeHeaders", () => {
  it("carries the token in the per-type auth header", () => {
    expect(buildRealtimeHeaders("PLEX", "t")).toEqual({ "X-Plex-Token": "t", "X-Plex-Client-Identifier": "librariarr" });
    expect(buildRealtimeHeaders("JELLYFIN", "t")).toEqual({
      Authorization: 'MediaBrowser Client="Librariarr", Device="Server", DeviceId="librariarr", Version="1.0.0", Token="t"',
    });
    expect(buildRealtimeHeaders("EMBY", "t")).toEqual({ "X-Emby-Token": "t" });
  });
});
