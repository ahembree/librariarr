import { describe, it, expect } from "vitest";
import { randomBytes } from "node:crypto";
import { ENCRYPTED_PREFIX, StoredSecretError, isEncryptedSecret, openSecret, sealSecret } from "@/lib/secrets/secret-box";

const key = randomBytes(32);

function failure(fn: () => unknown): StoredSecretError {
  try {
    fn();
  } catch (error) {
    if (error instanceof StoredSecretError) return error;
    throw error;
  }
  throw new Error("expected a StoredSecretError");
}

describe("sealSecret / openSecret", () => {
  it("round-trips a value, unicode included", () => {
    for (const value of ["plex-token-123", "pässwörd ✓ 🔑", "a".repeat(5000)]) {
      const sealed = sealSecret(key, "apiKey", value);
      expect(isEncryptedSecret(sealed)).toBe(true);
      expect(sealed).not.toContain(value);
      expect(openSecret(key, "apiKey", sealed)).toBe(value);
    }
  });

  it("never produces the same ciphertext twice", () => {
    expect(sealSecret(key, "apiKey", "same")).not.toBe(sealSecret(key, "apiKey", "same"));
  });

  it("refuses a value sealed with another key", () => {
    const sealed = sealSecret(randomBytes(32), "apiKey", "secret");
    const error = failure(() => openSecret(key, "apiKey", sealed));
    expect(error.reason).toBe("wrong-key");
    expect(error.field).toBe("apiKey");
  });

  it("refuses a ciphertext moved to another field", () => {
    const sealed = sealSecret(key, "accessToken", "secret");
    expect(failure(() => openSecret(key, "discordWebhookUrl", sealed)).reason).toBe("wrong-key");
  });

  it("refuses a tampered ciphertext", () => {
    const sealed = sealSecret(key, "apiKey", "secret-value");
    const body = Buffer.from(sealed.slice(ENCRYPTED_PREFIX.length), "base64url");
    body[body.length - 1] ^= 1;
    expect(failure(() => openSecret(key, "apiKey", ENCRYPTED_PREFIX + body.toString("base64url"))).reason).toBe("wrong-key");
  });

  it("refuses a truncated tag rather than accepting a shorter one", () => {
    const sealed = sealSecret(key, "apiKey", "");
    const body = Buffer.from(sealed.slice(ENCRYPTED_PREFIX.length), "base64url");
    const short = ENCRYPTED_PREFIX + body.subarray(0, body.length - 4).toString("base64url");
    expect(failure(() => openSecret(key, "apiKey", short)).reason).toBe("malformed");
  });

  it.each(["enc:v1:", "enc:v1:abc", "enc:v1:not base64!!", "enc:v1:" + "A".repeat(10)])(
    "calls %j malformed",
    (stored) => {
      expect(failure(() => openSecret(key, "apiKey", stored)).reason).toBe("malformed");
    },
  );

  it("never puts the stored value in the error", () => {
    const sealed = sealSecret(randomBytes(32), "apiKey", "secret");
    const error = failure(() => openSecret(key, "apiKey", sealed));
    expect(error.message).not.toContain(sealed.slice(ENCRYPTED_PREFIX.length));
    expect(error.message).toContain("apiKey");
  });
});

describe("isEncryptedSecret", () => {
  it("is true only for a string carrying the envelope prefix", () => {
    expect(isEncryptedSecret("enc:v1:abc")).toBe(true);
    for (const value of ["plain", "", "ENC:V1:abc", "xenc:v1:", null, undefined, 5, { set: "enc:v1:" }]) {
      expect(isEncryptedSecret(value)).toBe(false);
    }
  });
});
