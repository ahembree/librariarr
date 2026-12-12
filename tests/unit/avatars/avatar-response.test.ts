import { describe, it, expect } from "vitest";
import { avatarResponse } from "@/lib/avatars/avatar-response";

describe("avatarResponse", () => {
  it("serves an avatar as an inline WebP that can run nothing", async () => {
    const res = avatarResponse(Buffer.from("RIFF0000WEBP"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/webp");
    expect(res.headers.get("content-disposition")).toBe("inline");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(res.headers.get("cache-control")).toBe("private, max-age=3600");
    expect(Buffer.from(await res.arrayBuffer()).toString("latin1")).toBe("RIFF0000WEBP");
  });

  it("answers every failure with the same 404", async () => {
    const res = avatarResponse(null);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Not found" });
    expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(res.headers.get("cache-control")).toBe("private, max-age=600");
  });
});
