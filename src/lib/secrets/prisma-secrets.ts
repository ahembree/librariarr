import type { PrismaClient } from "@/generated/prisma/client";
import { ENCRYPTED_FIELDS, ENCRYPTED_JSON_KEYS } from "@/lib/secrets/fields";
import {
  StoredSecretError,
  decryptStoredSecret,
  encryptStoredSecret,
  isEncryptedSecret,
} from "@/lib/secrets/stored-secrets";

/**
 * Encryption at rest for stored credentials, as a Prisma query extension:
 * every write encrypts the columns of `ENCRYPTED_FIELDS` (and the JSON keys
 * of `ENCRYPTED_JSON_KEYS`) on its way to the database, and every read
 * decrypts them on the way back — at any depth of a nested write, `include`
 * or `select`. Callers keep reading and writing plaintext.
 *
 * It follows the schema rather than field names: which keys of a row are
 * relations, and to which model, comes from the client's data model, so a
 * JSON column that happens to hold an `apiKey` key is never touched.
 *
 * What it cannot see is raw SQL. A raw read of one of these columns decrypts
 * it with `decryptStoredSecret` (`tests/unit/secrets/raw-sql-readers.test.ts`
 * lists them); the startup pass (`./startup.ts`) is the one raw writer.
 *
 * Order matters where the audit trail is applied too: Prisma runs the
 * first-applied query extension outermost, and the audit trail must see what
 * the caller wrote and read (plaintext), so `src/lib/db.ts` applies it first
 * and this one inside it.
 */

interface DataModelField {
  name: string;
  kind: string;
  type: string;
}
interface DataModel {
  models: Record<string, { fields: DataModelField[] }>;
}

interface ModelSecrets {
  /** Every field of the model, to tell a wrapper's `data` key from a column of that name. */
  fields: Set<string>;
  secrets: Set<string>;
  /** JSON column → the keys of its object that are credentials. */
  json: Map<string, readonly string[]>;
  /** Relation field → the model it points at. */
  relations: Map<string, string>;
}
export type SecretIndex = Map<string, ModelSecrets>;

/**
 * The client's own description of the schema. `_runtimeDataModel` is not
 * part of Prisma's documented API; `tests/unit/secrets/prisma-secrets.test.ts`
 * pins its shape, and a client without it fails here, at startup, rather
 * than storing or returning a credential unencrypted.
 */
function dataModelOf(client: PrismaClient): DataModel {
  const model = Reflect.get(client, "_runtimeDataModel") as DataModel | undefined;
  if (!model || typeof model !== "object" || !model.models || Object.keys(model.models).length === 0) {
    throw new Error("Stored-secret encryption: this Prisma client does not expose its data model");
  }
  return model;
}

export function buildSecretIndex(client: PrismaClient): SecretIndex {
  const dataModel = dataModelOf(client);
  const index: SecretIndex = new Map();
  for (const [name, model] of Object.entries(dataModel.models)) {
    index.set(name, {
      fields: new Set(model.fields.map((field) => field.name)),
      secrets: new Set(),
      json: new Map(),
      relations: new Map(
        model.fields.filter((field) => field.kind === "object").map((field) => [field.name, field.type]),
      ),
    });
  }
  const typeOf = (model: string, field: string) =>
    dataModel.models[model]?.fields.find((f) => f.name === field && f.kind === "scalar")?.type;

  for (const [model, fields] of Object.entries(ENCRYPTED_FIELDS)) {
    for (const field of fields) {
      if (typeOf(model, field) !== "String") {
        throw new Error(`Stored-secret encryption: ${model}.${field} is not a String column of the schema`);
      }
      index.get(model)!.secrets.add(field);
    }
  }
  for (const [model, columns] of Object.entries(ENCRYPTED_JSON_KEYS)) {
    for (const [column, keys] of Object.entries(columns)) {
      if (typeOf(model, column) !== "Json") {
        throw new Error(`Stored-secret encryption: ${model}.${column} is not a Json column of the schema`);
      }
      index.get(model)!.json.set(column, keys);
    }
  }
  return index;
}

type Obj = Record<string, unknown>;

/** A plain object literal — not an array, a Date, a Buffer or one of Prisma's null markers. */
function isPlainObject(value: unknown): value is Obj {
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** `fn` over one value or each of an array, returning the input itself when nothing changed. */
function mapEach(value: unknown, fn: (item: unknown) => unknown): unknown {
  if (!Array.isArray(value)) return fn(value);
  let changed = false;
  const out = value.map((item) => {
    const next = fn(item);
    if (next !== item) changed = true;
    return next;
  });
  return changed ? out : value;
}

/** `object` with `key` replaced by `fn(object[key])`, or `object` itself when the key is absent or unchanged. */
function withKey(object: Obj, key: string, fn: (value: unknown) => unknown): Obj {
  if (!(key in object)) return object;
  const next = fn(object[key]);
  return next === object[key] ? object : { ...object, [key]: next };
}

function encryptScalar(field: string, value: unknown): unknown {
  if (typeof value === "string") return encryptStoredSecret(field, value);
  // `{ set: "…" }`, the long form of a scalar update.
  if (isPlainObject(value) && typeof value.set === "string") {
    return { ...value, set: encryptStoredSecret(field, value.set) };
  }
  return value;
}

function encryptJsonKeys(keys: readonly string[], value: unknown): unknown {
  if (!isPlainObject(value)) return value;
  let out = value;
  for (const key of keys) {
    const current = out[key];
    if (typeof current === "string") out = { ...out, [key]: encryptStoredSecret(key, current) };
  }
  return out;
}

function decryptJsonKeys(keys: readonly string[], value: unknown) {
  if (!isPlainObject(value)) return;
  for (const key of keys) {
    const current = value[key];
    if (isEncryptedSecret(current)) value[key] = decryptStoredSecret(key, current);
  }
}

/**
 * A row's `data` (or an array of them) for `model`, with its credentials
 * encrypted. Copies only what it changes: the caller's own objects — which
 * the audit trail goes on to read — are never modified.
 */
function encryptData(index: SecretIndex, model: string, data: unknown): unknown {
  return mapEach(data, (row) => {
    const info = index.get(model);
    if (!info || !isPlainObject(row)) return row;
    let out = row;
    for (const [key, value] of Object.entries(row)) {
      let next = value;
      const jsonKeys = info.json.get(key);
      const target = info.relations.get(key);
      if (info.secrets.has(key)) next = encryptScalar(key, value);
      else if (jsonKeys) next = encryptJsonKeys(jsonKeys, value);
      else if (target) next = encryptRelationWrite(index, target, value);
      if (next !== value) {
        if (out === row) out = { ...row };
        out[key] = next;
      }
    }
    return out;
  });
}

/** The nested-write operations under a relation field: `create`, `update`, `upsert`, … */
function encryptRelationWrite(index: SecretIndex, target: string, value: unknown): unknown {
  if (!isPlainObject(value)) return value;
  const data = (rows: unknown) => encryptData(index, target, rows);
  const wrapped = (key: string) => (items: unknown) =>
    mapEach(items, (item) => (isPlainObject(item) ? withKey(item, key, data) : item));

  let out = value;
  out = withKey(out, "create", data);
  out = withKey(out, "createMany", (many) => (isPlainObject(many) ? withKey(many, "data", data) : many));
  out = withKey(out, "connectOrCreate", wrapped("create"));
  out = withKey(out, "updateMany", wrapped("data"));
  out = withKey(out, "upsert", (items) =>
    mapEach(items, (item) => (isPlainObject(item) ? withKey(withKey(item, "create", data), "update", data) : item)),
  );
  out = withKey(out, "update", (items) =>
    mapEach(items, (item) => {
      if (!isPlainObject(item)) return item;
      // `{ where, data }` (always for a list, optional for a single relation) or the row's data itself.
      const isWrapper = "data" in item && !index.get(target)?.fields.has("data");
      return isWrapper ? withKey(item, "data", data) : data(item);
    }),
  );
  return out;
}

/** Where each write operation carries row data. */
const DATA_KEYS: Record<string, readonly string[]> = {
  create: ["data"],
  createMany: ["data"],
  createManyAndReturn: ["data"],
  update: ["data"],
  updateMany: ["data"],
  updateManyAndReturn: ["data"],
  upsert: ["create", "update"],
};

/** The writes that answer with rows, which are decrypted after the statement has run. */
const ROW_WRITES = new Set([...Object.keys(DATA_KEYS), "delete"]);

/** A write's arguments with every credential in them encrypted; the arguments themselves when there is none. */
export function encryptWriteArgs(index: SecretIndex, model: string, operation: string, args: unknown): unknown {
  const keys = DATA_KEYS[operation];
  if (!keys || !isPlainObject(args)) return args;
  let out = args;
  for (const key of keys) out = withKey(out, key, (data) => encryptData(index, model, data));
  return out;
}

/** Where a result holds credentials: the row's own, and those of the relations the query asked for. */
interface DecryptPlan {
  secrets: readonly string[];
  json: ReadonlyArray<readonly [string, readonly string[]]>;
  children: ReadonlyArray<readonly [string, DecryptPlan]>;
}

function planFor(index: SecretIndex, model: string, args: unknown): DecryptPlan | null {
  const info = index.get(model);
  if (!info) return null;
  const selection = isPlainObject(args) ? args : {};
  const children: Array<readonly [string, DecryptPlan]> = [];
  for (const source of [selection.select, selection.include]) {
    if (!isPlainObject(source)) continue;
    for (const [key, chosen] of Object.entries(source)) {
      const target = info.relations.get(key);
      if (!target || !chosen) continue;
      const child = planFor(index, target, chosen);
      if (child) children.push([key, child]);
    }
  }
  if (info.secrets.size === 0 && info.json.size === 0 && children.length === 0) return null;
  return { secrets: [...info.secrets], json: [...info.json], children };
}

/**
 * The plan for what a query returns. A fluent relation read
 * (`findUnique(…).mediaServers()`) answers with the relation's rows; Prisma
 * says which through the request's `dataPath` (`["select", "mediaServers"]`).
 */
function resultPlan(index: SecretIndex, model: string, args: unknown, dataPath: unknown): DecryptPlan | null {
  let plan = planFor(index, model, args);
  if (!Array.isArray(dataPath)) return plan;
  for (const step of dataPath) {
    if (step === "select" || step === "include") continue;
    plan = plan?.children.find(([key]) => key === step)?.[1] ?? null;
  }
  return plan;
}

function decryptWithPlan(plan: DecryptPlan, value: unknown) {
  if (Array.isArray(value)) {
    for (const item of value) decryptWithPlan(plan, item);
    return;
  }
  if (value === null || typeof value !== "object") return;
  const row = value as Obj;
  for (const field of plan.secrets) {
    const stored = row[field];
    if (isEncryptedSecret(stored)) row[field] = decryptStoredSecret(field, stored);
  }
  for (const [column, keys] of plan.json) decryptJsonKeys(keys, row[column]);
  for (const [key, child] of plan.children) decryptWithPlan(child, row[key]);
}

/** A query's result with every credential in it decrypted, in place (the rows are this query's own). */
export function decryptResult(index: SecretIndex, model: string, args: unknown, result: unknown, dataPath?: unknown) {
  const plan = resultPlan(index, model, args, dataPath);
  if (plan) decryptWithPlan(plan, result);
  return result;
}

/**
 * `client` storing its credentials encrypted. Query extensions change no
 * types, so the result is typed as the plain client; interactive transactions
 * opened on it run the extension for each statement too.
 */
export function withStoredSecrets(client: PrismaClient): PrismaClient {
  const index = buildSecretIndex(client);
  return client.$extends({
    query: {
      $allModels: {
        async $allOperations(params) {
          const { model, operation, args, query } = params;
          const result = await query(encryptWriteArgs(index, model, operation, args) as typeof args);
          const dataPath = (params as { __internalParams?: { dataPath?: unknown } }).__internalParams?.dataPath;
          try {
            return decryptResult(index, model, args, result, dataPath);
          } catch (error) {
            // The statement has run: say so, for the audit trail around this layer.
            if (error instanceof StoredSecretError && ROW_WRITES.has(operation)) error.afterWrite = true;
            throw error;
          }
        },
      },
    },
  }) as unknown as PrismaClient;
}
