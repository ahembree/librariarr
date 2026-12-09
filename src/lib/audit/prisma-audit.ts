import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { auditSuppressedFor, currentAuditActor, type AuditActor } from "@/lib/audit/context";
import {
  MAX_LISTED_ROWS,
  changesMeta,
  diffFields,
  formatChanges,
  formatMeta,
  rowLabel,
  snapshotFields,
  type FieldChange,
} from "@/lib/audit/diff";
import { AUDIT_POLICIES, type AuditPolicy } from "@/lib/audit/models";

/**
 * The audit trail: one `Audit` log line for every write to a model
 * `AUDIT_POLICIES` audits, made through the Prisma client — by any route,
 * job or startup step, now or added later — naming the row, who made the
 * change (`currentAuditActor`), the request, and each field's previous and
 * new value (credentials masked).
 *
 * How it reads the previous values: a separate read through the base client
 * just before the write. Inside an interactive transaction that read is not
 * part of the transaction, so it sees the committed row (a second update of
 * one row in one transaction is diffed against the committed values), and it
 * takes its own pool connection for a moment. `actor`-mode models are logged
 * from the operation's own arguments and count, with no read.
 *
 * What it cannot see: raw SQL (`$executeRaw`) and database cascades. A raw
 * write to an audited model logs its own line through `logAuditChange`; a
 * cascade follows from the parent's delete, which is logged.
 *
 * The line is written after the write succeeds and never fails it: a failed
 * read or log is reported on the console only.
 */

export type AuditSink = (message: string, meta: Record<string, unknown>) => void | Promise<void>;

/**
 * Writes through `apiLogger`, imported when first needed: the logger itself
 * imports `@/lib/db`, which applies this extension.
 */
const logSink: AuditSink = async (message, meta) => {
  const { apiLogger } = await import("@/lib/logger");
  await apiLogger.info("Audit", message, meta);
};

const WRITE_OPERATIONS = new Set([
  "create",
  "createMany",
  "createManyAndReturn",
  "update",
  "updateMany",
  "updateManyAndReturn",
  "upsert",
  "delete",
  "deleteMany",
]);

type Row = Record<string, unknown>;
interface Delegate {
  findUnique(args: { where: unknown }): Promise<Row | null>;
  findMany(args: { where?: unknown; take?: number }): Promise<Row[]>;
}

function delegateOf(base: PrismaClient, model: string): Delegate | undefined {
  const key = model.charAt(0).toLowerCase() + model.slice(1);
  return (base as unknown as Record<string, Delegate | undefined>)[key];
}

function asRow(value: unknown): Row | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Row) : null;
}

function rowsOf(value: unknown): Row[] {
  if (Array.isArray(value)) return value.filter((v): v is Row => asRow(v) !== null);
  const row = asRow(value);
  return row ? [row] : [];
}

function countOf(result: unknown, fallback: number): number {
  if (Array.isArray(result)) return result.length;
  const row = asRow(result);
  return typeof row?.count === "number" ? row.count : fallback;
}

function byActor(actor: AuditActor): string {
  return `by ${actor.label}${actor.request ? ` via ${actor.request}` : ""}`;
}

function baseMeta(model: string, operation: string, actor: AuditActor): Record<string, unknown> {
  return {
    model,
    operation,
    actor: actor.label,
    ...(actor.request ? { request: actor.request } : {}),
    ...(actor.address ? { address: actor.address } : {}),
  };
}

/** Readable names for rows whose label is a media item id (an exception names its item). */
async function mediaItemTitles(base: PrismaClient, rows: Row[]): Promise<Map<string, string>> {
  const ids = [...new Set(rows.map((r) => r.mediaItemId).filter((id): id is string => typeof id === "string"))];
  if (ids.length === 0) return new Map();
  const items = await base.mediaItem.findMany({
    where: { id: { in: ids.slice(0, MAX_LISTED_ROWS) } },
    select: { id: true, title: true, parentTitle: true, type: true },
  });
  return new Map(
    items.map((item) => [
      item.id,
      item.type !== "MOVIE" && item.parentTitle ? `${item.parentTitle} — ${item.title}` : item.title,
    ]),
  );
}

async function labelsFor(base: PrismaClient, policy: AuditPolicy, rows: Row[]): Promise<(row: Row) => string> {
  if (!policy.label?.includes("mediaItemId")) return (row) => rowLabel(row, policy);
  const titles = await mediaItemTitles(base, rows).catch(() => new Map<string, string>());
  return (row) => {
    const title = typeof row.mediaItemId === "string" ? titles.get(row.mediaItemId) : undefined;
    return rowLabel({ ...row, ...(title ? { mediaItemId: title } : {}) }, policy) +
      (title ? ` (item ${row.mediaItemId as string})` : "");
  };
}

function listRows(rows: Row[], label: (row: Row) => string, total: number): string {
  const listed = rows.slice(0, MAX_LISTED_ROWS).map((row) => label(row).trim());
  const more = total - listed.length;
  return `${listed.join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

function snapshotMeta(rows: Row[], policy: AuditPolicy): Record<string, unknown>[] {
  return rows.slice(0, MAX_LISTED_ROWS).map((row) =>
    Object.fromEntries(snapshotFields(row, policy).map(({ field, to }) => [field, formatMeta(field, to)])),
  );
}

interface WriteRecord {
  model: string;
  operation: string;
  args: Row;
  result: unknown;
  before: Row | Row[] | null | undefined;
  beforeFailed: boolean;
}

/** Builds and writes the lines for one `always`-mode write. */
async function emitAlways(base: PrismaClient, sink: AuditSink, policy: AuditPolicy, w: WriteRecord, actor: AuditActor) {
  const { model, operation, args, result } = w;
  const meta = baseMeta(model, operation, actor);
  const by = byActor(actor);

  const emitCreate = async (rows: Row[], count: number) => {
    if (count === 0) return;
    const label = await labelsFor(base, policy, rows);
    if (rows.length === 1 && count === 1) {
      const changes = snapshotFields(rows[0], policy);
      // The id is in the label already.
      const listed = changes.filter((change) => change.field !== "id");
      await sink(`${model}${label(rows[0])} created ${by}: ${formatChanges(listed, "values")}`, {
        ...meta,
        id: rows[0].id ?? null,
        values: changesMeta(changes),
      });
      return;
    }
    await sink(`${count} ${model} row(s) created ${by}: ${listRows(rows, label, count)}`, {
      ...meta,
      count,
      rows: snapshotMeta(rows, policy),
    });
  };

  const emitUpdate = async (before: Row | null | undefined, data: Row, after: Row | null) => {
    const changes = diffFields(before, data, policy, after);
    if (changes.length === 0) return;
    const named = { ...(before ?? {}), ...(after ?? {}) };
    const label = await labelsFor(base, policy, [named]);
    const unknownBefore = !before ? " (previous values unavailable)" : "";
    await sink(`${model}${label(named)} updated ${by}${unknownBefore}: ${formatChanges(changes, "diff")}`, {
      ...meta,
      id: named.id ?? null,
      changes: changesMeta(changes),
    });
  };

  const emitDelete = async (rows: Row[], count: number) => {
    if (count === 0) return;
    const label = await labelsFor(base, policy, rows);
    const head = rows.length === 1 && count === 1
      ? `${model}${label(rows[0])} deleted ${by}`
      : `${count} ${model} row(s) deleted ${by}${rows.length ? `: ${listRows(rows, label, count)}` : ""}`;
    await sink(head, { ...meta, count, deleted: snapshotMeta(rows, policy) });
  };

  switch (operation) {
    case "create": {
      const row = { ...(asRow(args.data) ?? {}), ...(asRow(result) ?? {}) };
      await emitCreate([row], 1);
      return;
    }
    case "createMany":
    case "createManyAndReturn": {
      const data = rowsOf(args.data);
      const returned = Array.isArray(result) ? rowsOf(result) : [];
      const rows = returned.length ? returned : data;
      await emitCreate(rows, countOf(result, data.length));
      return;
    }
    case "update": {
      await emitUpdate(asRow(w.before), asRow(args.data) ?? {}, asRow(result));
      return;
    }
    case "upsert": {
      const before = asRow(w.before);
      if (!before && !w.beforeFailed) {
        const row = { ...(asRow(args.create) ?? {}), ...(asRow(result) ?? {}) };
        await emitCreate([row], 1);
      } else {
        await emitUpdate(before, asRow(args.update) ?? {}, asRow(result));
      }
      return;
    }
    case "updateMany":
    case "updateManyAndReturn": {
      const count = countOf(result, 0);
      if (count === 0) return;
      const data = asRow(args.data) ?? {};
      const beforeRows = rowsOf(w.before);
      if (beforeRows.length === 0) {
        const changes = diffFields(null, data, policy);
        if (changes.length === 0) return;
        await sink(`${count} ${model} row(s) updated ${by} (previous values unavailable): ${formatChanges(changes, "values")}`, {
          ...meta,
          count,
          where: formatMeta("where", args.where ?? null),
          changes: changesMeta(changes),
        });
        return;
      }
      const label = await labelsFor(base, policy, beforeRows);
      const perRow = beforeRows
        .slice(0, MAX_LISTED_ROWS)
        .map((row) => ({ row, changes: diffFields(row, data, policy) }))
        .filter(({ changes }) => changes.length > 0);
      if (perRow.length === 0) return;
      if (perRow.length === 1 && count === 1) {
        const { row, changes } = perRow[0];
        await sink(`${model}${label(row)} updated ${by}: ${formatChanges(changes, "diff")}`, {
          ...meta,
          id: row.id ?? null,
          changes: changesMeta(changes),
        });
        return;
      }
      const more = count - perRow.length;
      await sink(
        `${count} ${model} row(s) updated ${by}: ${perRow
          .map(({ row, changes }) => `${label(row).trim()} (${formatChanges(changes, "diff")})`)
          .join(", ")}${more > 0 ? ` and ${more} more` : ""}`,
        {
          ...meta,
          count,
          rows: perRow.map(({ row, changes }) => ({ id: row.id ?? null, changes: changesMeta(changes) })),
        },
      );
      return;
    }
    case "delete": {
      const before = asRow(w.before) ?? asRow(result);
      await emitDelete(before ? [before] : [], 1);
      return;
    }
    case "deleteMany": {
      await emitDelete(rowsOf(w.before), countOf(result, 0));
      return;
    }
  }
}

/** The line for an `actor`-mode write: what was asked, and how many rows it touched. */
async function emitActor(sink: AuditSink, model: string, operation: string, args: Row, result: unknown, actor: AuditActor) {
  const count = countOf(result, rowsOf(args.data).length || 1);
  if (count === 0) return;
  const verb = operation.startsWith("create") ? "created" : operation.startsWith("delete") ? "deleted" : operation === "upsert" ? "upserted" : "updated";
  const data = asRow(args.data) ?? asRow(args.update);
  const changes: FieldChange[] = data ? diffFields(null, data, AUDIT_POLICIES[model as Prisma.ModelName]) : [];
  const ids = rowsOf(result).map((r) => r.id).filter((id): id is string => typeof id === "string");
  const detail = operation.startsWith("create") ? "" : changes.length ? `: ${formatChanges(changes, "values")}` : "";
  await sink(`${count} ${model} row(s) ${verb} ${byActor(actor)}${detail}`, {
    ...baseMeta(model, operation, actor),
    count,
    ...(args.where !== undefined ? { where: formatMeta("where", args.where) } : {}),
    ...(changes.length ? { changes: changesMeta(changes) } : {}),
    ...(ids.length ? { ids: ids.slice(0, MAX_LISTED_ROWS) } : {}),
  });
}

async function readBefore(delegate: Delegate | undefined, operation: string, args: Row): Promise<Row | Row[] | null | undefined> {
  if (!delegate) return undefined;
  switch (operation) {
    case "update":
    case "upsert":
    case "delete":
      return delegate.findUnique({ where: args.where });
    case "updateMany":
    case "updateManyAndReturn":
    case "deleteMany":
      return delegate.findMany({ where: args.where, take: MAX_LISTED_ROWS + 1 });
    default:
      return undefined;
  }
}

/**
 * How long the previous-values read may take before the write goes ahead
 * without it. The read runs outside the caller's transaction: when that
 * transaction holds a table lock a plain read waits on (TRUNCATE, LOCK TABLE),
 * the read would wait for the transaction and the transaction for the read.
 * Past this the write proceeds and its line says the previous values are
 * unavailable; the abandoned read finishes when the lock is released.
 */
export const BEFORE_READ_TIMEOUT_MS = 2_000;

async function withinBeforeReadTimeout<T>(read: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`Audit: previous values not read within ${BEFORE_READ_TIMEOUT_MS} ms`)),
      BEFORE_READ_TIMEOUT_MS,
    );
  });
  // A read abandoned to the timeout may still fail later; that is not an error to report.
  read.catch(() => {});
  try {
    return await Promise.race([read, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function report(error: unknown) {
  console.error("[Audit] Failed to record a change", error);
}

/**
 * `base` with the audit trail applied. Query extensions change no types, so
 * the result is typed as the plain client (every `Prisma.TransactionClient`
 * parameter keeps accepting it); interactive transactions opened on it run
 * the extension for each statement too.
 */
export function withAuditTrail(base: PrismaClient, sink: AuditSink = logSink): PrismaClient {
  return base.$extends({
    query: {
      $allModels: {
        async $allOperations({ model, operation, args, query }) {
          if (!WRITE_OPERATIONS.has(operation)) return query(args);
          const policy = AUDIT_POLICIES[model as Prisma.ModelName];
          if (!policy || policy.mode === "never" || auditSuppressedFor()) return query(args);
          const writeArgs = (args ?? {}) as Row;

          if (policy.mode === "actor") {
            const actor = currentAuditActor();
            if (!actor.request) return query(args);
            const result = await query(args);
            Promise.resolve()
              .then(() => emitActor(sink, model, operation, writeArgs, result, actor))
              .catch(report);
            return result;
          }

          const actor = currentAuditActor();
          let before: Row | Row[] | null | undefined;
          let beforeFailed = false;
          try {
            before = await withinBeforeReadTimeout(readBefore(delegateOf(base, model), operation, writeArgs));
          } catch (error) {
            beforeFailed = true;
            report(error);
          }
          const result = await query(args);
          Promise.resolve()
            .then(() => emitAlways(base, sink, policy, { model, operation, args: writeArgs, result, before, beforeFailed }, actor))
            .catch(report);
          return result;
        },
      },
    },
  }) as unknown as PrismaClient;
}

/**
 * The line for a write the extension cannot see — raw SQL on an audited
 * model. Same shape as the extension's: model, row, actor, request, changes.
 */
export async function logAuditChange(
  model: Prisma.ModelName,
  description: string,
  meta: Record<string, unknown> = {},
  sink: AuditSink = logSink,
): Promise<void> {
  await logAuditEvent(`${model} ${description}`, { ...meta, model, operation: "raw" }, sink);
}

/**
 * One line for a change made as a whole rather than row by row (a backup
 * restore), with the same actor, request and address as the extension's.
 */
export async function logAuditEvent(
  description: string,
  meta: Record<string, unknown> = {},
  sink: AuditSink = logSink,
): Promise<void> {
  const actor = currentAuditActor();
  try {
    const { model, operation, ...rest } = meta;
    await sink(`${description} ${byActor(actor)}`, {
      ...(model !== undefined ? { model } : {}),
      ...(operation !== undefined ? { operation } : {}),
      actor: actor.label,
      ...(actor.request ? { request: actor.request } : {}),
      ...(actor.address ? { address: actor.address } : {}),
      ...rest,
    });
  } catch (error) {
    report(error);
  }
}
