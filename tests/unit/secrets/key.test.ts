import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  getEncryptionKey,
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
