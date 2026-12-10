import { hkdfSync, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { isTruthyFlag } from "@/lib/env-flag";

/**
 * The key stored credentials are encrypted with (`./secret-box.ts`), from, in
 * order:
 *
 * 1. the `ENCRYPTION_KEY` environment variable (at least 32 characters);
 * 2. `/config/.encryption-key`, generated on first use.
 *
 * Deliberately not `SESSION_SECRET`: rotating that only signs everyone out,
 * and must never make every stored credential unreadable.
 *
 * Unlike the session secret there is no in-memory fallback. A key that cannot
 * be saved would encrypt credentials nothing can read after a restart, so
 * without a key the app keeps storing them as plaintext and says so. A key
 * file that exists but cannot be used is never replaced either: the values
 * already encrypted with it would be lost with it.
 */
export const ENCRYPTION_KEY_FILE = "/config/.encryption-key";

const MIN_SECRET_LENGTH = 32;

export type EncryptionKeyState =
  | { status: "ready"; key: Buffer; source: "env" | "file" | "generated" }
  | { status: "unavailable"; reason: string };

export interface KeySources {
  /** `ENCRYPTION_KEY` as set; empty means not set. */
  env?: string;
  file?: string;
  /** Whether a missing key file may be created. */
  generate?: boolean;
}

/** The AES-256 key for a configured secret: the same value in the variable and in the file is the same key. */
function deriveKey(secret: string): Buffer {
  return Buffer.from(hkdfSync("sha256", secret, Buffer.alloc(0), "librariarr stored secrets v1", 32));
}

function readKeyFile(file: string): EncryptionKeyState | null {
  if (!existsSync(file)) return null;
  let stored: string;
  try {
    stored = readFileSync(file, "utf-8").trim();
  } catch {
    return { status: "unavailable", reason: `${file} exists but could not be read` };
  }
  if (stored.length < MIN_SECRET_LENGTH) {
    return { status: "unavailable", reason: `${file} exists but holds no usable key` };
  }
  return { status: "ready", key: deriveKey(stored), source: "file" };
}

/** Where the key comes from, creating the key file when allowed. Reads no cached state. */
export function resolveEncryptionKey({
  env = process.env.ENCRYPTION_KEY,
  file = ENCRYPTION_KEY_FILE,
  generate = true,
}: KeySources = {}): EncryptionKeyState {
  if (env) {
    if (env.length < MIN_SECRET_LENGTH) {
      throw new Error(
        "ENCRYPTION_KEY is set but must be at least 32 characters long. Generate one with: openssl rand -hex 32",
      );
    }
    return { status: "ready", key: deriveKey(env), source: "env" };
  }

  const existing = readKeyFile(file);
  if (existing) return existing;
  if (!generate) return { status: "unavailable", reason: `no ENCRYPTION_KEY is set and ${file} does not exist` };

  const generated = randomBytes(32).toString("hex");
  try {
    mkdirSync(dirname(file), { recursive: true });
    // `wx`: never over an existing file. Another process that created it first wins.
    writeFileSync(file, generated + "\n", { encoding: "utf-8", mode: 0o600, flag: "wx" });
  } catch {
    return (
      readKeyFile(file) ?? {
        status: "unavailable",
        reason: `no ENCRYPTION_KEY is set and a key could not be saved to ${file}`,
      }
    );
  }
  return { status: "ready", key: deriveKey(generated), source: "generated" };
}

// Pinned: the worker and the routes load their own copy of this module in a
// production build, and both must use — and only one may create — the key.
const globalForKey = globalThis as unknown as { __librariarrEncryptionKey?: EncryptionKeyState };

/** `DISABLE_SECRET_ENCRYPTION=true`: store credentials as plaintext, and decrypt the ones already encrypted at the next start. */
export function secretEncryptionDisabled(): boolean {
  return isTruthyFlag(process.env.DISABLE_SECRET_ENCRYPTION);
}

function announce(state: EncryptionKeyState) {
  // Imported when needed: the logger imports `@/lib/db`, which loads this module.
  void import("@/lib/logger")
    .then(({ logger }) => {
      if (state.status === "unavailable") {
        return logger.warn(
          "Secrets",
          `Stored credentials are not encrypted: ${state.reason}. Set ENCRYPTION_KEY or make /config writable.`,
        );
      }
      if (state.source === "generated") {
        return logger.info(
          "Secrets",
          `No ENCRYPTION_KEY configured — generated one and saved it to ${ENCRYPTION_KEY_FILE}. ` +
            "Keep that file: stored credentials cannot be read without it.",
        );
      }
    })
    .catch(() => {});
}

/**
 * The key in use, resolved once per process. While encryption is disabled no
 * key is created — an existing one is still read, to decrypt what it
 * encrypted.
 */
export function getEncryptionKey(): EncryptionKeyState {
  const cached = globalForKey.__librariarrEncryptionKey;
  if (cached) return cached;
  const state = resolveEncryptionKey({ generate: !secretEncryptionDisabled() });
  globalForKey.__librariarrEncryptionKey = state;
  if (!secretEncryptionDisabled()) announce(state);
  return state;
}

/** Test seam: forget the resolved key so the next use reads the environment again. */
export function resetEncryptionKeyForTests() {
  delete globalForKey.__librariarrEncryptionKey;
}
