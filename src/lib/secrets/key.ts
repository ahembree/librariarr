import { hkdfSync, randomBytes } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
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
 * without a key the app keeps storing them as plaintext and says so. For the
 * same reason no key is generated in a container whose key directory is not
 * a mounted volume: it would be gone, with every credential it encrypted, the
 * next time the container is recreated. A key file that exists but cannot be
 * used is never replaced either: the values already encrypted with it would
 * be lost with it.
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
  /** Whether a file saved in this directory outlives the container (`isPersistentDirectory`). */
  persistent?: (dir: string) => boolean;
}

/** What `isPersistentDirectory` asks the system; replaced in tests. */
export interface ContainerProbes {
  inContainer: () => boolean;
  /** The contents of `/proc/self/mountinfo`, or null when it cannot be read. */
  mountInfo: () => string | null;
}

const SYSTEM_PROBES: ContainerProbes = {
  // Docker and Podman each leave one of these at the container's root.
  inContainer: () => existsSync("/.dockerenv") || existsSync("/run/.containerenv"),
  mountInfo: () => {
    try {
      return readFileSync("/proc/self/mountinfo", "utf-8");
    } catch {
      return null;
    }
  },
};

/**
 * Whether a file saved in `dir` survives the container being recreated:
 * anywhere outside a container, and inside one only under a mount other than
 * the root filesystem (a bind mount or a volume). When the mounts cannot be
 * read the answer is yes — the same as before this check existed.
 */
export function isPersistentDirectory(dir: string, probes: ContainerProbes = SYSTEM_PROBES): boolean {
  if (!probes.inContainer()) return true;
  const info = probes.mountInfo();
  if (info === null) return true;
  const target = resolve(dir);
  return info.split("\n").some((line) => {
    // The fifth field is the mount point, with spaces and the like as octal escapes.
    const field = line.split(" ")[4];
    if (!field) return false;
    const mountPoint = field.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
    return mountPoint !== "/" && (target === mountPoint || target.startsWith(mountPoint + "/"));
  });
}

/** Blocks for `ms`: resolving the key is synchronous (it is first needed inside a query). */
function pause(ms: number) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Creates the key file with `contents` unless it already exists; false when
 * another process created it first. Written beside it and linked into place,
 * so the file is never seen half-written; where the filesystem has no hard
 * links, created directly.
 */
function createKeyFile(file: string, contents: string): boolean {
  // A random name: a file left by a run that died here must not block the next one.
  const temporary = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(temporary, contents, { encoding: "utf-8", mode: 0o600, flag: "wx" });
  try {
    linkSync(temporary, file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    try {
      writeFileSync(file, contents, { encoding: "utf-8", mode: 0o600, flag: "wx" });
      return true;
    } catch (fallback) {
      if ((fallback as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw fallback;
    }
  } finally {
    try {
      unlinkSync(temporary);
    } catch {
      // Nothing to remove.
    }
  }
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
  persistent = isPersistentDirectory,
}: KeySources = {}): EncryptionKeyState {
  // Trimmed like the file's contents, so the two give the same key.
  const configured = env?.trim();
  if (configured) {
    if (configured.length < MIN_SECRET_LENGTH) {
      throw new Error(
        "ENCRYPTION_KEY is set but must be at least 32 characters long. Generate one with: openssl rand -hex 32",
      );
    }
    return { status: "ready", key: deriveKey(configured), source: "env" };
  }

  const existing = readKeyFile(file);
  if (existing) return existing;
  if (!generate) return { status: "unavailable", reason: `no ENCRYPTION_KEY is set and ${file} does not exist` };
  if (!persistent(dirname(file))) {
    return {
      status: "unavailable",
      reason:
        `no ENCRYPTION_KEY is set and ${dirname(file)} is not a mounted volume, ` +
        "so a key saved there would be lost when the container is recreated",
    };
  }

  const generated = randomBytes(32).toString("hex");
  let created: boolean;
  try {
    mkdirSync(dirname(file), { recursive: true });
    created = createKeyFile(file, generated + "\n");
  } catch {
    return { status: "unavailable", reason: `no ENCRYPTION_KEY is set and a key could not be saved to ${file}` };
  }
  if (created) return { status: "ready", key: deriveKey(generated), source: "generated" };

  // Another process created it first. Where it could not be linked into place
  // it may still be writing, so give it a moment before calling the file unusable.
  let theirs = readKeyFile(file);
  for (let attempt = 0; attempt < 5 && theirs?.status !== "ready"; attempt++) {
    pause(100);
    theirs = readKeyFile(file);
  }
  return theirs ?? { status: "unavailable", reason: `${file} was created by another process and then removed` };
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
          `Stored credentials are not encrypted: ${state.reason}. Set ENCRYPTION_KEY, or mount /config as a writable volume.`,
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
