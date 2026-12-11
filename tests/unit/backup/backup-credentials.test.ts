import { describe, it, expect, afterEach, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  holdsCredentials,
  openBackupCredentials,
  sealBackupCredentials,
  summarizeDroppedCredentials,
} from "@/lib/backup/backup-credentials";
import { resetEncryptionKeyForTests } from "@/lib/secrets/key";
import {
  decryptStoredSecret,
  encryptionKeyId,
  isEncryptedSecret,
  markSecretsUnreadable,
  readableKeyId,
  secretEncryptionStatus,
} from "@/lib/secrets/stored-secrets";

const OTHER_KEY = "another-encryption-key-of-32-characters!";

function useOtherKey() {
  vi.stubEnv("ENCRYPTION_KEY", OTHER_KEY);
  resetEncryptionKeyForTests();
}

afterEach(() => {
  vi.unstubAllEnvs();
  resetEncryptionKeyForTests();
  markSecretsUnreadable(false);
});

describe("holdsCredentials", () => {
  it("knows the backup tables that hold a credential", () => {
    for (const table of ["user", "appSettings", "mediaServer", "sonarrInstance", "tracearrInstance"]) {
      expect(holdsCredentials(table), table).toBe(true);
    }
    for (const table of ["library", "ruleSet", "mediaItem", "logEntry"]) expect(holdsCredentials(table), table).toBe(false);
  });
});

describe("sealBackupCredentials", () => {
  it("encrypts every credential column and leaves the rest, without touching the rows given", () => {
    const rows = [{ id: "s1", name: "Plex", url: "http://plex", accessToken: "server-token" }];
    const sealed = sealBackupCredentials("mediaServer", rows) as typeof rows;
    expect(isEncryptedSecret(sealed[0].accessToken)).toBe(true);
    expect(decryptStoredSecret("accessToken", sealed[0].accessToken)).toBe("server-token");
    expect(sealed[0]).toMatchObject({ id: "s1", name: "Plex", url: "http://plex" });
    expect(rows[0].accessToken).toBe("server-token");
  });

  it("encrypts the client secret inside the SSO undo snapshot", () => {
    const rows = [{ id: "a", oidcClientSecret: "now", aiApiKey: null, previousSsoConfig: { ssoMode: "OIDC", oidcClientSecret: "before" } }];
    const [sealed] = sealBackupCredentials("appSettings", rows) as typeof rows;
    expect(isEncryptedSecret(sealed.oidcClientSecret)).toBe(true);
    expect(sealed.aiApiKey).toBeNull();
    expect(isEncryptedSecret(sealed.previousSsoConfig.oidcClientSecret)).toBe(true);
    expect(sealed.previousSsoConfig.ssoMode).toBe("OIDC");
    expect(rows[0].previousSsoConfig.oidcClientSecret).toBe("before");
  });

  it("returns the rows of a table without credentials as they are", () => {
    const rows = [{ id: "r", apiKey: "not a credential column here" }];
    expect(sealBackupCredentials("ruleSet", rows)).toBe(rows);
  });

  it("leaves an empty credential empty", () => {
    expect(sealBackupCredentials("sonarrInstance", [{ apiKey: "" }])).toEqual([{ apiKey: "" }]);
  });
});

describe("openBackupCredentials", () => {
  it("opens what this install's key encrypted", () => {
    const sealed = sealBackupCredentials("sonarrInstance", [{ id: "a", apiKey: "arr-key" }]);
    expect(openBackupCredentials("sonarrInstance", sealed)).toEqual({ rows: [{ id: "a", apiKey: "arr-key" }], dropped: [] });
  });

  it("passes plaintext credentials through: a passphrase-protected or older backup", () => {
    const rows = [{ id: "u", plexToken: "plain-token" }];
    expect(openBackupCredentials("user", rows)).toEqual({ rows, dropped: [] });
  });

  it("drops what another key encrypted — NULL where the column allows it, empty where it does not", () => {
    const servers = sealBackupCredentials("mediaServer", [{ id: "s1", name: "Plex", accessToken: "t1" }, { id: "s2", name: "Jellyfin", accessToken: "t2" }]);
    const users = sealBackupCredentials("user", [{ id: "u", username: "admin", plexToken: "p" }]);
    const settings = sealBackupCredentials("appSettings", [
      { id: "a", backupEncryptionPassword: "pass", previousSsoConfig: { ssoMode: "OIDC", oidcClientSecret: "before" } },
    ]);
    useOtherKey();

    expect(openBackupCredentials("mediaServer", servers)).toEqual({
      rows: [{ id: "s1", name: "Plex", accessToken: "" }, { id: "s2", name: "Jellyfin", accessToken: "" }],
      dropped: ["MediaServer.accessToken", "MediaServer.accessToken"],
    });
    expect(openBackupCredentials("user", users)).toEqual({
      rows: [{ id: "u", username: "admin", plexToken: null }],
      dropped: ["User.plexToken"],
    });
    expect(openBackupCredentials("appSettings", settings)).toEqual({
      rows: [{ id: "a", backupEncryptionPassword: null, previousSsoConfig: { ssoMode: "OIDC", oidcClientSecret: null } }],
      dropped: ["AppSettings.backupEncryptionPassword", "AppSettings.previousSsoConfig.oidcClientSecret"],
    });
    // A backup from elsewhere is not this install's database: no "unreadable credentials" banner.
    expect(secretEncryptionStatus().unreadable).toBe(false);
  });

  it("drops encrypted credentials when this install has no key at all", () => {
    const sealed = sealBackupCredentials("radarrInstance", [{ id: "r", apiKey: "arr-key" }]);
    vi.stubEnv("DISABLE_SECRET_ENCRYPTION", "true");
    vi.stubEnv("ENCRYPTION_KEY", "");
    resetEncryptionKeyForTests();
    // No key file is created while encryption is disabled, so there is nothing to open it with.
    const opened = openBackupCredentials("radarrInstance", sealed);
    expect(opened.rows).toEqual([{ id: "r", apiKey: expect.not.stringContaining("enc:v1:") }]);
  });

  it("never touches a table without credentials, even for a value that looks encrypted", () => {
    const rows = [{ id: "l", meta: { apiKey: "enc:v1:whatever" }, apiKey: "enc:v1:whatever" }];
    expect(openBackupCredentials("logEntry", rows)).toEqual({ rows, dropped: [] });
  });
});

describe("summarizeDroppedCredentials", () => {
  it("counts repeats", () => {
    expect(summarizeDroppedCredentials(["MediaServer.accessToken", "User.plexToken", "MediaServer.accessToken"])).toBe(
      "MediaServer.accessToken ×2, User.plexToken",
    );
    expect(summarizeDroppedCredentials([])).toBe("");
  });
});

describe("encryptionKeyId", () => {
  it("is stable for a key, differs between keys, and shows nothing of the key", () => {
    const id = encryptionKeyId();
    expect(id).toMatch(/^[0-9a-f]{16}$/);
    expect(encryptionKeyId()).toBe(id);
    expect(process.env.ENCRYPTION_KEY).not.toContain(id!);
    useOtherKey();
    expect(encryptionKeyId()).not.toBe(id);
  });

  it("is null while credentials are not being encrypted", () => {
    const id = readableKeyId();
    vi.stubEnv("DISABLE_SECRET_ENCRYPTION", "true");
    expect(encryptionKeyId()).toBeNull();
    // The key is still there to read what it encrypted.
    expect(readableKeyId()).toBe(id);
    vi.unstubAllEnvs();
    vi.stubEnv("ENCRYPTION_KEY", "short");
    resetEncryptionKeyForTests();
    expect(encryptionKeyId()).toBeNull();
  });
});
