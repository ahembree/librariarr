import { isSecretField, isUrlField, type AuditPolicy } from "@/lib/audit/models";

/**
 * Pure helpers of the audit layer: what changed between a row and the data a
 * write sends, and how each value is printed. No database access here.
 */

export const MASKED = "••••••••";
/** Longest value printed in the message line itself; longer ones say how long they are. */
export const MAX_INLINE_VALUE = 120;
/** Longest value kept in the line's `meta`; longer ones keep a prefix and their length. */
export const MAX_META_VALUE = 20_000;
/** Most rows a bulk write lists by name (the count is always given). */
export const MAX_LISTED_ROWS = 50;

const ALWAYS_IGNORED = new Set(["updatedAt", "createdAt"]);

/** Prisma's atomic update operators on scalar and list fields. */
const SCALAR_OPS = new Set(["set", "increment", "decrement", "multiply", "divide", "push", "unset"]);
/** Prisma's nested-write operators on relation fields. */
const RELATION_OPS = new Set([
  "create",
  "createMany",
  "connect",
  "connectOrCreate",
  "disconnect",
  "delete",
  "deleteMany",
  "update",
  "updateMany",
  "upsert",
  "set",
]);

export interface FieldChange {
  field: string;
  from: unknown;
  to: unknown;
}

type Row = Record<string, unknown>;

function isPlainObject(value: unknown): value is Row {
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isScalarOp(value: unknown): value is Row {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 1 && SCALAR_OPS.has(keys[0]);
}

/** A nested relation write (`{ connect: { id } }`, `{ create: {...} }`), not a Json value. */
export function isRelationWrite(value: unknown): value is Row {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  return keys.length > 0 && keys.every((key) => RELATION_OPS.has(key)) && !isScalarOp(value);
}

/** Canonical JSON of a value for comparing and printing: dates as ISO, bigints as strings. */
export function canonical(value: unknown): string {
  if (value === undefined) return "undefined";
  return JSON.stringify(value, (_key, v) => {
    if (typeof v === "bigint") return v.toString();
    if (isPlainObject(v)) {
      return Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]]));
    }
    return v;
  });
}

/** Comparable form of a value: Prisma's `Decimal`/`Date` and plain values alike. */
function comparable(value: unknown): string {
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  return canonical(value);
}

/**
 * The value a field holds after the write: the returned row's when the write
 * returned it (it applies increments and defaults), else what the data sets.
 */
function resolveNewValue(field: string, value: unknown, after?: Row | null): unknown {
  if (after && Object.prototype.hasOwnProperty.call(after, field)) return after[field];
  if (isScalarOp(value)) {
    const [op, operand] = Object.entries(value)[0];
    if (op === "set") return operand;
    if (op === "unset") return null;
    return `(${op} ${canonical(operand)})`;
  }
  return value;
}

function describeRelationWrite(value: Row): string {
  return `(nested ${Object.keys(value).join("/")}: ${canonical(maskNestedSecrets(value))})`;
}

/**
 * The fields a write changes on `before`, under the model's policy. With no
 * `before` (a create, or a row the audit could not read) every field the data
 * sets is listed with `from: undefined`.
 */
export function diffFields(
  before: Row | null | undefined,
  data: Row | null | undefined,
  policy: AuditPolicy,
  after?: Row | null,
): FieldChange[] {
  if (!data || !isPlainObject(data)) return [];
  const ignore = new Set(policy.ignore ?? []);
  const transitionsOnly = new Set(policy.transitionsOnly ?? []);
  const changes: FieldChange[] = [];
  for (const [field, raw] of Object.entries(data)) {
    if (raw === undefined || ALWAYS_IGNORED.has(field) || ignore.has(field)) continue;
    if (isRelationWrite(raw)) {
      changes.push({ field, from: undefined, to: describeRelationWrite(raw) });
      continue;
    }
    const to = resolveNewValue(field, raw, after);
    const from = before ? before[field] : undefined;
    if (before && comparable(from) === comparable(to)) continue;
    if (before && transitionsOnly.has(field) && (from == null) === (to == null)) continue;
    changes.push({ field, from, to });
  }
  return changes;
}

/** A row's values as a create or delete lists them: bookkeeping and secrets left out or masked. */
export function snapshotFields(row: Row | null | undefined, policy: AuditPolicy): FieldChange[] {
  if (!row || !isPlainObject(row)) return [];
  const ignore = new Set(policy.ignore ?? []);
  return Object.entries(row)
    .filter(([field, value]) => value !== undefined && !ALWAYS_IGNORED.has(field) && !ignore.has(field))
    .filter(([, value]) => !isRelationWrite(value))
    .map(([field, value]) => ({ field, from: undefined, to: value }));
}

function shorten(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}… (${text.length} chars)` : text;
}

/**
 * A JSON value with every secret-named key inside it masked, at any depth: a
 * JSON column can hold a copy of a credential (`previousSsoConfig` keeps the
 * OIDC client secret it replaced).
 */
export function maskNestedSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(maskNestedSecrets);
  if (!isPlainObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, inner]) => [
      key,
      isSecretField(key) && inner !== null && inner !== undefined
        ? MASKED
        : isUrlField(key) && typeof inner === "string"
          ? redactUrl(inner)
          : maskNestedSecrets(inner),
    ]),
  );
}

/**
 * A URL with its user info, query and fragment masked: the address stays
 * readable, while a password or token carried in it (`user:pass@`,
 * `?X-Plex-Token=`, `?key=`) does not reach the log. Text that does not parse
 * as a URL is masked whole when it holds `@`, `?` or `#`.
 */
export function redactUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return /[@?#]/.test(value) ? MASKED : value;
  }
  const auth = url.username || url.password ? `${MASKED}@` : "";
  const path = url.pathname === "/" && !value.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, "").startsWith("/") ? "" : url.pathname;
  return `${url.protocol}//${auth}${url.host}${path}${url.search ? `?${MASKED}` : ""}${url.hash ? `#${MASKED}` : ""}`;
}

/** One value as the message line prints it. */
export function formatInline(field: string, value: unknown): string {
  if (value === undefined) return "unset";
  if (isSecretField(field) && value !== null) return MASKED;
  if (value === null) return "null";
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") return JSON.stringify(shorten(isUrlField(field) ? redactUrl(value) : value, MAX_INLINE_VALUE));
  const text = canonical(maskNestedSecrets(value));
  return text.length > MAX_INLINE_VALUE ? `(${text.length} chars)` : text;
}

/** One value as the line's `meta` keeps it: whole, unless it is a secret or runaway. */
export function formatMeta(field: string, value: unknown): unknown {
  if (value === undefined) return null;
  if (isSecretField(field) && value !== null) return MASKED;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "string" && isUrlField(field)) return redactUrl(value);
  const text = typeof value === "string" ? value : canonical(maskNestedSecrets(value));
  if (text.length <= MAX_META_VALUE) return typeof value === "string" ? value : JSON.parse(text);
  return { truncated: true, length: text.length, preview: text.slice(0, MAX_META_VALUE) };
}

/** `field: from → to` for each change (a secret only says it changed), `; `-separated. */
export function formatChanges(changes: FieldChange[], mode: "diff" | "values"): string {
  return changes
    .map(({ field, from, to }) => {
      if (mode === "values") return `${field}: ${formatInline(field, to)}`;
      if (isSecretField(field)) {
        if (from == null && to != null) return `${field}: set`;
        if (from != null && to == null) return `${field}: cleared`;
        return `${field}: changed`;
      }
      return `${field}: ${formatInline(field, from)} → ${formatInline(field, to)}`;
    })
    .join("; ");
}

/** The changes as `meta` keeps them: `{ field: { from, to } }`. */
export function changesMeta(changes: FieldChange[]): Record<string, { from: unknown; to: unknown }> {
  return Object.fromEntries(
    changes.map(({ field, from, to }) => [field, { from: formatMeta(field, from), to: formatMeta(field, to) }]),
  );
}

/**
 * How a row is named in a line: its first non-empty label field quoted, then
 * its qualifiers and id in brackets — `"Requested and Unwatched" [MOVIE, cmn…]`.
 * Two rule sets may share a name across media types, so the type and id are
 * always printed.
 */
export function rowLabel(row: Row | null | undefined, policy: AuditPolicy, extraLabel?: string): string {
  const values = row ?? {};
  let name: string | undefined = extraLabel;
  if (!name) {
    for (const field of policy.label ?? []) {
      const value = values[field];
      if (typeof value === "string" && value.trim()) {
        name = value;
        break;
      }
    }
  }
  const tags = (policy.qualifiers ?? [])
    .map((field) => values[field])
    .filter((value): value is string => typeof value === "string" && value.length > 0);
  if (typeof values.id === "string") tags.push(values.id);
  const quoted = name ? ` ${JSON.stringify(shorten(name, MAX_INLINE_VALUE))}` : "";
  return `${quoted}${tags.length ? ` [${tags.join(", ")}]` : ""}`;
}
