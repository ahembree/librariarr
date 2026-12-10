import { describe, it, expect, afterEach, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { resetEncryptionKeyForTests } from "@/lib/secrets/key";
import {
  StoredSecretError,
  decryptRawRow,
  decryptStoredSecret,
  encryptStoredSecret,
  isEncryptedSecret,
  markSecretsUnreadable,
  secretEncryptionStatus,
} from "@/lib/secrets/stored-secrets";

const OTHER_KEY = "another-encryption-key-of-32-characters!";

afterEach(() => {
  vi.unstubAllEnvs();
  resetEncryptionKeyForTests();
  markSecretsUnreadable(false);
});

describe("encryptStoredSecret / decryptStoredSecret", () => {
  it("round-trips through the configured key", () => {
    const stored = encryptStoredSecret("accessToken", "plex-token");
    expect(isEncryptedSecret(stored)).toBe(true);
    expect(decryptStoredSecret("accessToken", stored)).toBe("plex-token");
  });

  it("leaves an empty string, null and undefined as they are", () => {
    expect(encryptStoredSecret("apiKey", "")).toBe("");
    expect(decryptStoredSecret("apiKey", "")).toBe("");
    expect(decryptStoredSecret("apiKey", null)).toBeNull();
    expect(decryptStoredSecret("apiKey", undefined)).toBeUndefined();
  });

  it("reads a plaintext value from before encryption as it is", () => {
    expect(decryptStoredSecret("apiKey", "legacy-plaintext-key")).toBe("legacy-plaintext-key");
  });

  it("encrypts a value that only looks encrypted, so it reads back as written", () => {
    const stored = encryptStoredSecret("apiKey", "enc:v1:not-really");
    expect(stored).not.toBe("enc:v1:not-really");
    expect(decryptStoredSecret("apiKey", stored)).toBe("enc:v1:not-really");
  });

  it("stores plaintext while encryption is disabled, and still reads what was encrypted", () => {
    const stored = encryptStoredSecret("apiKey", "key");
    vi.stubEnv("DISABLE_SECRET_ENCRYPTION", "true");
    expect(encryptStoredSecret("apiKey", "key")).toBe("key");
    expect(decryptStoredSecret("apiKey", stored)).toBe("key");
    expect(secretEncryptionStatus().mode).toBe("disabled");
  });

  it("refuses a value that looks encrypted while it would be stored as given", () => {
    vi.stubEnv("DISABLE_SECRET_ENCRYPTION", "true");
    expect(() => encryptStoredSecret("apiKey", "enc:v1:typed-by-hand")).toThrow(/cannot start with "enc:v1:"/);
    expect(encryptStoredSecret("apiKey", "ordinary-key")).toBe("ordinary-key");
  });

  it("throws, and flags the status, for a value another key encrypted", () => {
    const stored = encryptStoredSecret("apiKey", "key");
    vi.stubEnv("ENCRYPTION_KEY", OTHER_KEY);
    resetEncryptionKeyForTests();
    expect(secretEncryptionStatus()).toEqual({ mode: "active", unreadable: false });
    expect(() => decryptStoredSecret("apiKey", stored)).toThrow(StoredSecretError);
    expect(secretEncryptionStatus()).toEqual({ mode: "active", unreadable: true });
  });

  it("reports a too-short ENCRYPTION_KEY as unavailable and refuses to use it", () => {
    vi.stubEnv("ENCRYPTION_KEY", "short");
    resetEncryptionKeyForTests();
    expect(secretEncryptionStatus().mode).toBe("unavailable");
    expect(() => encryptStoredSecret("apiKey", "key")).toThrow(/at least 32 characters/);
  });
});

describe("decryptRawRow", () => {
  it("decrypts the named columns of a copy and leaves the rest", () => {
    const row = { id: "s1", name: "Plex", accessToken: encryptStoredSecret("accessToken", "tok"), note: null as string | null };
    const out = decryptRawRow(row, ["accessToken", "note"]);
    expect(out).toEqual({ id: "s1", name: "Plex", accessToken: "tok", note: null });
    expect(isEncryptedSecret(row.accessToken)).toBe(true);
  });

  it("passes a plaintext column through", () => {
    expect(decryptRawRow({ accessToken: "plain" }, ["accessToken"])).toEqual({ accessToken: "plain" });
  });
});
