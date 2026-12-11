import { describe, it, expect } from "vitest";
import { PrismaPg } from "@prisma/adapter-pg";
import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { ENCRYPTED_FIELDS } from "@/lib/secrets/fields";
import { buildSecretIndex, decryptResult, encryptWriteArgs, withStoredSecrets } from "@/lib/secrets/prisma-secrets";
import { encryptStoredSecret, isEncryptedSecret } from "@/lib/secrets/stored-secrets";

// Never connects: the extension only needs the client's description of the schema.
const client = new PrismaClient({ adapter: new PrismaPg({ connectionString: "postgresql://unused:unused@localhost:1/unused" }) });
const index = buildSecretIndex(client);

type Obj = Record<string, unknown>;
const at = (value: unknown, ...keys: Array<string | number>): unknown =>
  keys.reduce<unknown>((current, key) => (current as Record<string | number, unknown>)[key], value);
const sealed = (field: string, value: string) => encryptStoredSecret(field, value);

describe("the client's data model", () => {
  it("is exposed the way the extension reads it", () => {
    const dataModel = Reflect.get(client, "_runtimeDataModel") as { models: Record<string, { fields: Obj[] }> };
    for (const [model, fields] of Object.entries(ENCRYPTED_FIELDS)) {
      for (const name of fields) {
        expect(dataModel.models[model]?.fields, `${model}.${name}`).toContainEqual(
          expect.objectContaining({ name, kind: "scalar", type: "String" }),
        );
      }
    }
    expect(dataModel.models.Library.fields).toContainEqual(
      expect.objectContaining({ name: "mediaServer", kind: "object", type: "MediaServer" }),
    );
    expect(dataModel.models.MediaServer.fields).toContainEqual(
      expect.objectContaining({ name: "accessToken", kind: "scalar", type: "String" }),
    );
    expect(dataModel.models.AppSettings.fields).toContainEqual(
      expect.objectContaining({ name: "previousSsoConfig", kind: "scalar", type: "Json" }),
    );
  });

  it("is still there on an extended client, and required", () => {
    expect(() => withStoredSecrets(client)).not.toThrow();
    expect(() => buildSecretIndex({} as PrismaClient)).toThrow(/does not expose its data model/);
  });

  it("indexes every encrypted column", () => {
    for (const [model, fields] of Object.entries(ENCRYPTED_FIELDS)) {
      expect([...index.get(model)!.secrets].sort(), model).toEqual([...fields].sort());
    }
    expect(index.get("Library")!.relations.get("mediaServer")).toBe("MediaServer");
    expect(index.get("MediaItem")!.secrets.size).toBe(0);
  });
});

describe("encryptWriteArgs", () => {
  it("encrypts a create's credentials without touching the caller's object", () => {
    const args = { data: { name: "Plex", url: "http://plex", accessToken: "tok" } };
    const out = encryptWriteArgs(index, "MediaServer", "create", args) as typeof args;
    expect(isEncryptedSecret(out.data.accessToken)).toBe(true);
    expect(out.data.name).toBe("Plex");
    expect(args.data.accessToken).toBe("tok");
  });

  it("returns the same arguments when there is nothing to encrypt", () => {
    const args = { where: { id: "1" }, data: { name: "renamed" } };
    expect(encryptWriteArgs(index, "MediaServer", "update", args)).toBe(args);
    const item = { data: { title: "x", apiKey: "not a column here" } };
    expect(encryptWriteArgs(index, "MediaItem", "create", item)).toBe(item);
    const read = { where: { accessToken: "tok" } };
    expect(encryptWriteArgs(index, "MediaServer", "findMany", read)).toBe(read);
    expect(encryptWriteArgs(index, "MediaServer", "deleteMany", undefined)).toBeUndefined();
  });

  it("leaves null, undefined and an empty string alone", () => {
    const args = { data: { plexToken: null, email: undefined } };
    expect(encryptWriteArgs(index, "User", "update", args)).toBe(args);
    const empty = { data: { apiKey: "" } };
    expect(encryptWriteArgs(index, "SonarrInstance", "update", empty)).toBe(empty);
  });

  it("encrypts the { set } form", () => {
    const out = encryptWriteArgs(index, "User", "updateMany", { where: {}, data: { plexToken: { set: "tok" } } });
    expect(isEncryptedSecret(at(out, "data", "plexToken", "set"))).toBe(true);
    const cleared = { data: { plexToken: { set: null } } };
    expect(encryptWriteArgs(index, "User", "update", cleared)).toBe(cleared);
  });

  it("encrypts every row of a createMany", () => {
    const out = encryptWriteArgs(index, "RadarrInstance", "createMany", {
      data: [{ name: "a", apiKey: "k1" }, { name: "b", apiKey: "k2" }],
    });
    expect(isEncryptedSecret(at(out, "data", 0, "apiKey"))).toBe(true);
    expect(isEncryptedSecret(at(out, "data", 1, "apiKey"))).toBe(true);
    expect(at(out, "data", 1, "name")).toBe("b");
  });

  it("encrypts both sides of an upsert and never the where", () => {
    const out = encryptWriteArgs(index, "AppSettings", "upsert", {
      where: { userId: "u" },
      create: { userId: "u", aiApiKey: "new" },
      update: { aiApiKey: "new", discordWebhookUrl: "https://discord.example/hook" },
    });
    expect(isEncryptedSecret(at(out, "create", "aiApiKey"))).toBe(true);
    expect(isEncryptedSecret(at(out, "update", "aiApiKey"))).toBe(true);
    expect(isEncryptedSecret(at(out, "update", "discordWebhookUrl"))).toBe(true);
    expect(at(out, "where")).toEqual({ userId: "u" });
  });

  it("encrypts the credential key of the SSO undo snapshot, and only that", () => {
    const out = encryptWriteArgs(index, "AppSettings", "update", {
      data: { previousSsoConfig: { ssoMode: "OIDC", oidcClientSecret: "old", oidcClientId: "id" } },
    });
    expect(isEncryptedSecret(at(out, "data", "previousSsoConfig", "oidcClientSecret"))).toBe(true);
    expect(at(out, "data", "previousSsoConfig", "oidcClientId")).toBe("id");
  });

  it("leaves Prisma's JSON null markers and other JSON columns alone", () => {
    const cleared = { data: { previousSsoConfig: Prisma.JsonNull } };
    expect(encryptWriteArgs(index, "AppSettings", "update", cleared)).toBe(cleared);
    const layout = { data: { dashboardLayout: { apiKey: "looks like one", accessToken: "x" } } };
    expect(encryptWriteArgs(index, "AppSettings", "update", layout)).toBe(layout);
    const log = { data: { level: "INFO", meta: { apiKey: "x", oidcClientSecret: "y" } } };
    expect(encryptWriteArgs(index, "LogEntry", "create", log)).toBe(log);
  });

  describe("nested writes", () => {
    it("create, as one row or several", () => {
      const one = encryptWriteArgs(index, "User", "create", {
        data: { username: "u", plexToken: "p", mediaServers: { create: { name: "s", accessToken: "tok" } } },
      });
      expect(isEncryptedSecret(at(one, "data", "plexToken"))).toBe(true);
      expect(isEncryptedSecret(at(one, "data", "mediaServers", "create", "accessToken"))).toBe(true);

      const many = encryptWriteArgs(index, "User", "update", {
        data: { sonarrInstances: { create: [{ name: "a", apiKey: "k1" }, { name: "b", apiKey: "k2" }] } },
      });
      expect(isEncryptedSecret(at(many, "data", "sonarrInstances", "create", 1, "apiKey"))).toBe(true);
    });

    it("createMany and connectOrCreate", () => {
      const out = encryptWriteArgs(index, "User", "update", {
        data: {
          seerrInstances: { createMany: { data: [{ name: "a", apiKey: "k1" }] } },
          lidarrInstances: { connectOrCreate: [{ where: { id: "x" }, create: { name: "l", apiKey: "k2" } }] },
          appSettings: { connectOrCreate: { where: { userId: "u" }, create: { aiApiKey: "k3" } } },
        },
      });
      expect(isEncryptedSecret(at(out, "data", "seerrInstances", "createMany", "data", 0, "apiKey"))).toBe(true);
      expect(isEncryptedSecret(at(out, "data", "lidarrInstances", "connectOrCreate", 0, "create", "apiKey"))).toBe(true);
      expect(isEncryptedSecret(at(out, "data", "appSettings", "connectOrCreate", "create", "aiApiKey"))).toBe(true);
    });

    it("update: a list's { where, data }, a single relation's data, and its { where, data } form", () => {
      const out = encryptWriteArgs(index, "User", "update", {
        data: {
          mediaServers: { update: [{ where: { id: "s" }, data: { accessToken: "tok" } }] },
          appSettings: { update: { oidcClientSecret: "sec" } },
        },
      });
      expect(isEncryptedSecret(at(out, "data", "mediaServers", "update", 0, "data", "accessToken"))).toBe(true);
      expect(at(out, "data", "mediaServers", "update", 0, "where")).toEqual({ id: "s" });
      expect(isEncryptedSecret(at(out, "data", "appSettings", "update", "oidcClientSecret"))).toBe(true);

      const wrapped = encryptWriteArgs(index, "Library", "update", {
        data: { mediaServer: { update: { where: { enabled: true }, data: { accessToken: "tok" } } } },
      });
      expect(isEncryptedSecret(at(wrapped, "data", "mediaServer", "update", "data", "accessToken"))).toBe(true);
    });

    it("updateMany and upsert", () => {
      const out = encryptWriteArgs(index, "User", "update", {
        data: {
          tracearrInstances: { updateMany: { where: {}, data: { apiKey: "k1" } } },
          radarrInstances: {
            upsert: [{ where: { id: "r" }, create: { name: "r", apiKey: "k2" }, update: { apiKey: "k3" } }],
          },
        },
      });
      expect(isEncryptedSecret(at(out, "data", "tracearrInstances", "updateMany", "data", "apiKey"))).toBe(true);
      expect(isEncryptedSecret(at(out, "data", "radarrInstances", "upsert", 0, "create", "apiKey"))).toBe(true);
      expect(isEncryptedSecret(at(out, "data", "radarrInstances", "upsert", 0, "update", "apiKey"))).toBe(true);
    });

    it("through a model that holds none itself", () => {
      const out = encryptWriteArgs(index, "MediaItem", "update", {
        data: { library: { update: { mediaServer: { update: { accessToken: "tok" } } } } },
      });
      expect(isEncryptedSecret(at(out, "data", "library", "update", "mediaServer", "update", "accessToken"))).toBe(true);
    });

    it("leaves connect, disconnect and delete alone", () => {
      const args = { data: { mediaServers: { connect: { id: "s" }, deleteMany: { name: "x" } } } };
      expect(encryptWriteArgs(index, "User", "update", args)).toBe(args);
    });
  });
});

describe("decryptResult", () => {
  it("decrypts a row and an array of rows in place", () => {
    const row = { id: "s", accessToken: sealed("accessToken", "tok") };
    expect(decryptResult(index, "MediaServer", {}, row)).toBe(row);
    expect(row.accessToken).toBe("tok");
    const rows = [{ apiKey: sealed("apiKey", "k1") }, { apiKey: "legacy plaintext" }, { apiKey: "" }];
    decryptResult(index, "SonarrInstance", undefined, rows);
    expect(rows.map((r) => r.apiKey)).toEqual(["k1", "legacy plaintext", ""]);
  });

  it("leaves null, counts and rows without the column alone", () => {
    expect(decryptResult(index, "MediaServer", {}, null)).toBeNull();
    expect(decryptResult(index, "MediaServer", {}, 3)).toBe(3);
    expect(decryptResult(index, "MediaServer", {}, { count: 2 })).toEqual({ count: 2 });
    expect(decryptResult(index, "MediaServer", { select: { name: true } }, { name: "s" })).toEqual({ name: "s" });
  });

  it("follows include and select into relations, at any depth", () => {
    const result = {
      title: "Movies",
      mediaServer: { accessToken: sealed("accessToken", "tok"), user: { plexToken: sealed("plexToken", "p") } },
    };
    decryptResult(index, "Library", { include: { mediaServer: { include: { user: true } } } }, result);
    expect(result.mediaServer.accessToken).toBe("tok");
    expect(result.mediaServer.user.plexToken).toBe("p");

    const selected = [{ library: { mediaServer: { accessToken: sealed("accessToken", "tok") } } }, { library: null }];
    decryptResult(
      index,
      "MediaItem",
      { select: { library: { select: { mediaServer: { select: { accessToken: true } } } } } },
      selected,
    );
    expect(selected[0].library?.mediaServer.accessToken).toBe("tok");

    const user = { mediaServers: [{ accessToken: sealed("accessToken", "a") }], appSettings: null, _count: { ruleSets: 2 } };
    decryptResult(index, "User", { include: { mediaServers: true, appSettings: true, _count: true } }, user);
    expect(user.mediaServers[0].accessToken).toBe("a");
  });

  it("decrypts the relation a fluent read answers with", () => {
    const servers = [{ accessToken: sealed("accessToken", "tok") }];
    decryptResult(index, "User", { where: { id: "u" }, select: { mediaServers: true } }, servers, ["select", "mediaServers"]);
    expect(servers[0].accessToken).toBe("tok");
  });

  it("decrypts the credential key of the SSO undo snapshot", () => {
    const row = { previousSsoConfig: { ssoMode: "OIDC", oidcClientSecret: sealed("oidcClientSecret", "old") } };
    decryptResult(index, "AppSettings", {}, row);
    expect(row.previousSsoConfig.oidcClientSecret).toBe("old");
    expect(decryptResult(index, "AppSettings", {}, { previousSsoConfig: null })).toEqual({ previousSsoConfig: null });
  });

  it("never looks inside other JSON columns or other models' rows", () => {
    const garbage = "enc:v1:not-a-real-ciphertext";
    const log = { meta: { apiKey: garbage, accessToken: garbage } };
    decryptResult(index, "LogEntry", {}, log);
    expect(log.meta).toEqual({ apiKey: garbage, accessToken: garbage });
    const settings = { dashboardLayout: { apiKey: garbage } };
    decryptResult(index, "AppSettings", {}, settings);
    expect(settings.dashboardLayout.apiKey).toBe(garbage);
    const item = { title: "x", apiKey: garbage };
    decryptResult(index, "MediaItem", {}, item);
    expect(item.apiKey).toBe(garbage);
  });

  it("throws for a credential it cannot open rather than returning the ciphertext", () => {
    expect(() => decryptResult(index, "MediaServer", {}, { accessToken: "enc:v1:not-a-real-ciphertext" })).toThrow(
      /accessToken could not be decrypted/,
    );
  });
});
