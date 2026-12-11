import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  getEncryptionKey,
  isPersistentDirectory,
  resetEncryptionKeyForTests,
  resolveEncryptionKey,
  secretEncryptionDisabled,
} from "@/lib/secrets/key";

let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "librariarr-key-"));
  file = path.join(dir, "nested", ".encryption-key");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
  resetEncryptionKeyForTests();
});

function ready(state: ReturnType<typeof resolveEncryptionKey>) {
  if (state.status !== "ready") throw new Error(`expected a key, got: ${state.reason}`);
  return state;
}

describe("resolveEncryptionKey", () => {
  it("prefers ENCRYPTION_KEY and writes no file", () => {
    const state = ready(resolveEncryptionKey({ env: "e".repeat(32), file }));
    expect(state.source).toBe("env");
    expect(state.key).toHaveLength(32);
    expect(existsSync(file)).toBe(false);
  });

  it("refuses an ENCRYPTION_KEY shorter than 32 characters", () => {
    expect(() => resolveEncryptionKey({ env: "short", file })).toThrow(/at least 32 characters/);
    expect(existsSync(file)).toBe(false);
  });

  it("generates a key file, owner-only, and reads the same key back", () => {
    const first = ready(resolveEncryptionKey({ env: "", file }));
    expect(first.source).toBe("generated");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, "utf-8").trim()).toMatch(/^[0-9a-f]{64}$/);

    const second = ready(resolveEncryptionKey({ env: "", file }));
    expect(second.source).toBe("file");
    expect(second.key.equals(first.key)).toBe(true);
  });

  it("derives the same key from the file's contents given as ENCRYPTION_KEY", () => {
    const generated = ready(resolveEncryptionKey({ env: "", file }));
    const fromEnv = ready(resolveEncryptionKey({ env: readFileSync(file, "utf-8").trim(), file }));
    expect(fromEnv.key.equals(generated.key)).toBe(true);
  });

  it("reads ENCRYPTION_KEY trimmed, as it reads the file", () => {
    const generated = ready(resolveEncryptionKey({ env: "", file }));
    const padded = ` ${readFileSync(file, "utf-8").trim()}\n`;
    expect(ready(resolveEncryptionKey({ env: padded, file })).key.equals(generated.key)).toBe(true);
    // Only whitespace is not a key: the file is used.
    expect(ready(resolveEncryptionKey({ env: "   ", file })).source).toBe("file");
  });

  it("leaves nothing but the key file behind", () => {
    resolveEncryptionKey({ env: "", file });
    expect(readdirSync(path.dirname(file))).toEqual([".encryption-key"]);
  });

  it("uses the key another process created first, never its own", () => {
    const first = ready(resolveEncryptionKey({ env: "", file }));
    // A second resolution that believes the file is missing loses the race to create it.
    const second = ready(resolveEncryptionKey({ env: "", file }));
    expect(second.key.equals(first.key)).toBe(true);
    expect(readdirSync(path.dirname(file))).toEqual([".encryption-key"]);
  });

  it("generates no key where it would not outlive the container", () => {
    const state = resolveEncryptionKey({ env: "", file, persistent: () => false });
    expect(state).toEqual({ status: "unavailable", reason: expect.stringContaining("not a mounted volume") });
    expect(existsSync(file)).toBe(false);
    // A key already there is still used: someone put it there.
    resolveEncryptionKey({ env: "", file });
    expect(ready(resolveEncryptionKey({ env: "", file, persistent: () => false })).source).toBe("file");
  });

  it("derives different keys from different secrets", () => {
    const a = ready(resolveEncryptionKey({ env: "a".repeat(32), file }));
    const b = ready(resolveEncryptionKey({ env: "b".repeat(32), file }));
    expect(a.key.equals(b.key)).toBe(false);
  });

  it("never replaces a key file it cannot use", () => {
    resolveEncryptionKey({ env: "", file });
    writeFileSync(file, "too-short\n");
    const state = resolveEncryptionKey({ env: "", file });
    expect(state).toEqual({ status: "unavailable", reason: expect.stringContaining("holds no usable key") });
    expect(readFileSync(file, "utf-8")).toBe("too-short\n");
  });

  it("creates no file when told not to generate", () => {
    const state = resolveEncryptionKey({ env: "", file, generate: false });
    expect(state.status).toBe("unavailable");
    expect(existsSync(file)).toBe(false);
  });

  it("is unavailable, not ephemeral, when the key cannot be saved", () => {
    // Root ignores directory permissions; a path under a regular file fails for everyone.
    const blocker = path.join(dir, "blocker");
    writeFileSync(blocker, "");
    chmodSync(blocker, 0o400);
    const state = resolveEncryptionKey({ env: "", file: path.join(blocker, ".encryption-key") });
    expect(state).toEqual({ status: "unavailable", reason: expect.stringContaining("could not be saved") });
  });
});

describe("isPersistentDirectory", () => {
  const MOUNTS = [
    "1 0 0:50 / / rw,relatime - overlay overlay rw",
    "2 1 0:51 / /proc rw - proc proc rw",
    "3 1 8:1 /srv/appdata/librariarr /config rw,relatime - ext4 /dev/sda1 rw",
    "4 1 8:1 /srv/with\\040space /mnt/with\\040space rw - ext4 /dev/sda1 rw",
  ].join("\n");
  const inContainer = (mountInfo: string | null) => ({ inContainer: () => true, mountInfo: () => mountInfo });

  it("is true outside a container, whatever is mounted", () => {
    expect(isPersistentDirectory("/config", { inContainer: () => false, mountInfo: () => "" })).toBe(true);
  });

  it("is true in a container for a directory on a mounted volume, or below one", () => {
    expect(isPersistentDirectory("/config", inContainer(MOUNTS))).toBe(true);
    expect(isPersistentDirectory("/config/keys", inContainer(MOUNTS))).toBe(true);
    expect(isPersistentDirectory("/mnt/with space/keys", inContainer(MOUNTS))).toBe(true);
  });

  it("is false in a container for a directory in the container's own filesystem", () => {
    const withoutConfig = MOUNTS.split("\n").filter((line) => !line.includes(" /config ")).join("\n");
    expect(isPersistentDirectory("/config", inContainer(withoutConfig))).toBe(false);
    expect(isPersistentDirectory("/configuration", inContainer(MOUNTS))).toBe(false);
    expect(isPersistentDirectory("/", inContainer(MOUNTS))).toBe(false);
  });

  it("assumes yes when the mounts cannot be read", () => {
    expect(isPersistentDirectory("/config", inContainer(null))).toBe(true);
  });
});

describe("getEncryptionKey", () => {
  it("resolves once per process", () => {
    vi.stubEnv("ENCRYPTION_KEY", "first-key-that-is-at-least-32-chars!!");
    resetEncryptionKeyForTests();
    const first = ready(getEncryptionKey());
    vi.stubEnv("ENCRYPTION_KEY", "second-key-that-is-at-least-32-chars!");
    expect(ready(getEncryptionKey()).key.equals(first.key)).toBe(true);
  });
});

describe("secretEncryptionDisabled", () => {
  it("follows DISABLE_SECRET_ENCRYPTION", () => {
    expect(secretEncryptionDisabled()).toBe(false);
    vi.stubEnv("DISABLE_SECRET_ENCRYPTION", "true");
    expect(secretEncryptionDisabled()).toBe(true);
    vi.stubEnv("DISABLE_SECRET_ENCRYPTION", "false");
    expect(secretEncryptionDisabled()).toBe(false);
  });
});
