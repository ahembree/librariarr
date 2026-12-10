import { AsyncLocalStorage } from "node:async_hooks";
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
 * How it reads the previous values: a read just before the write — through
 * the transaction's own client inside an interactive transaction (so it sees
 * the transaction's earlier writes, waits on no lock the transaction holds
 * and takes no second pool connection), else through the base client.
 * `actor`-mode models are logged from the operation's own arguments and
 * count, with no read.
 *
 * Inside a transaction (interactive or batch) the lines are held until it
 * commits and dropped when it rolls back, so the trail never records a
 * change that did not happen. `$transaction` is wrapped for that.
 *
 * What it cannot see: raw SQL (`$executeRaw`) and database cascades. A raw
 * write to an audited model logs its own line through `logAuditChange`; a
 * cascade follows from the parent's delete, which is logged.
 *
 * The line is written after the write succeeds and never fails it: a failed
 * read or log is reported on the console only.
 */

/** The transaction a write runs in: its client (interactive only) and the lines it holds until commit. */
interface TransactionScope {
  tx: PrismaClient | null;
  pending: Array<() => Promise<void>>;
}

// Pinned: the worker and the routes load their own copy of this module in a production build.
const globalForTransactions = globalThis as unknown as {
  __librariarrAuditTransaction?: AsyncLocalStorage<TransactionScope>;
};
const transactionScopes = (globalForTransactions.__librariarrAuditTransaction ??= new AsyncLocalStorage<TransactionScope>());

interface InternalParams {
  __internalParams?: { transaction?: { kind?: string } };
}

/**
 * The transaction this statement runs in. Prisma marks a statement run in a
 * transaction (`__internalParams.transaction`); a statement made on the
 * global client inside a transaction's callback is not in it, and is logged
 * at once. Without that mark (a later Prisma), the scope alone decides.
 */
function transactionOf(params: InternalParams): TransactionScope | undefined {
  const scope = transactionScopes.getStore();
  if (!scope) return undefined;
  if (!("__internalParams" in params) || !params.__internalParams) return scope;
  return params.__internalParams.transaction ? scope : undefined;
}

function emitLater(scope: TransactionScope | undefined, emit: () => Promise<void>) {
  if (scope) {
    scope.pending.push(emit);
    return;
  }
  Promise.resolve().then(emit).catch(report);
}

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
  const more = Math.max(rows.length, total) - listed.length;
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

  const emitCreate = async (rows: Row[], count: number, exact = true) => {
    if (count === 0) return;
    const label = await labelsFor(base, policy, rows);
    if (!exact) {
      // `skipDuplicates` left some out and the result does not say which.
      await sink(
        `${count} ${model} row(s) created ${by} (${rows.length - count} of the ${rows.length} requested already existed); requested: ${listRows(rows, label, rows.length)}`,
        { ...meta, count, requested: rows.length, rows: snapshotMeta(rows, policy) },
      );
      return;
    }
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
      const count = countOf(result, data.length);
      await emitCreate(rows, count, returned.length > 0 || count === data.length);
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
      // Rows read but left as they were are not changes; rows past the read are unknown.
      const unread = count - Math.min(beforeRows.length, MAX_LISTED_ROWS);
      const unchanged = Math.min(beforeRows.length, MAX_LISTED_ROWS) - perRow.length;
      await sink(
        `${count} ${model} row(s) updated ${by}: ${perRow
          .map(({ row, changes }) => `${label(row).trim()} (${formatChanges(changes, "diff")})`)
          .join(", ")}${unread > 0 ? ` and ${unread} more` : ""}${unchanged > 0 ? ` (${unchanged} matched but unchanged)` : ""}`,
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
 * How long a previous-values read made outside a transaction may take before
 * the write goes ahead without it (the line then says the previous values
 * are unavailable). A read inside an interactive transaction goes through
 * that transaction and is not bounded: it waits on nothing the transaction
 * holds, and abandoning it would leave the transaction's connection busy.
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

/**
 * The console note for a line that could not be recorded: the error's name,
 * code and first line only. A Prisma error's message goes on to print the
 * query's arguments, which can hold a credential (a `where` on a key hash).
 */
export function describeAuditError(error: unknown): string {
  if (!(error instanceof Error)) return "unknown error";
  const code = (error as { code?: unknown }).code;
  const firstLine = error.message.split("\n").find((line) => line.trim().length > 0)?.trim() ?? "";
  return `${error.name}${typeof code === "string" ? ` ${code}` : ""}${firstLine ? `: ${firstLine.slice(0, 200)}` : ""}`;
}

function report(error: unknown) {
  console.error(`[Audit] Failed to record a change (${describeAuditError(error)})`);
}

/**
 * An error raised by the inner layer once the statement had run: the returned
 * row holds a stored credential that cannot be decrypted
 * (`StoredSecretError.afterWrite`). The change happened — or, inside a
 * transaction, happens if it commits — so it is logged from the arguments.
 */
function failedAfterWriting(error: unknown): boolean {
  return error instanceof Error && (error as { afterWrite?: unknown }).afterWrite === true;
}

/**
 * `base` with the audit trail applied. Query extensions change no types, so
 * the result is typed as the plain client (every `Prisma.TransactionClient`
 * parameter keeps accepting it); interactive transactions opened on it run
 * the extension for each statement too.
 *
 * `inner` is a layer that sits between the trail and the database — the
 * stored-secret encryption (`src/lib/secrets/prisma-secrets.ts`). Prisma runs
 * the first-applied query extension outermost, so the trail is applied first
 * and sees what the caller wrote and what it reads back; the previous values
 * are read through the same layer, so both sides of a comparison are what
 * the caller would see.
 */
export function withAuditTrail(
  base: PrismaClient,
  sink: AuditSink = logSink,
  inner?: (client: PrismaClient) => PrismaClient,
): PrismaClient {
  const reader = inner ? inner(base) : base;
  const audited = base.$extends({
    query: {
      $allModels: {
        async $allOperations(params) {
          const { model, operation, args, query } = params;
          if (!WRITE_OPERATIONS.has(operation)) return query(args);
          const policy = AUDIT_POLICIES[model as Prisma.ModelName];
          if (!policy || policy.mode === "never" || auditSuppressedFor()) return query(args);
          const writeArgs = (args ?? {}) as Row;

          const transaction = transactionOf(params as InternalParams);

          if (policy.mode === "actor") {
            const actor = currentAuditActor();
            if (!actor.request) return query(args);
            const record = (result: unknown) =>
              emitLater(transaction, () => emitActor(sink, model, operation, writeArgs, result, actor));
            const result = await query(args).catch((error: unknown) => {
              if (failedAfterWriting(error)) record(null);
              throw error;
            });
            record(result);
            return result;
          }

          const actor = currentAuditActor();
          let before: Row | Row[] | null | undefined;
          let beforeFailed = false;
          try {
            before = transaction?.tx
              ? await readBefore(delegateOf(transaction.tx, model), operation, writeArgs)
              : await withinBeforeReadTimeout(readBefore(delegateOf(reader, model), operation, writeArgs));
          } catch (error) {
            beforeFailed = true;
            report(error);
          }
          const record = (result: unknown) =>
            emitLater(transaction, () =>
              emitAlways(base, sink, policy, { model, operation, args: writeArgs, result, before, beforeFailed }, actor),
            );
          const result = await query(args).catch((error: unknown) => {
            if (failedAfterWriting(error)) record(null);
            throw error;
          });
          record(result);
          return result;
        },
      },
    },
  }) as unknown as PrismaClient;
  return holdLinesUntilCommit(inner ? inner(audited) : audited);
}

/**
 * `client` with `$transaction` holding the lines of the writes made in it
 * until it commits, and dropping them when it throws or rolls back. An
 * interactive transaction also hands its client to the previous-values read.
 */
function holdLinesUntilCommit(client: PrismaClient): PrismaClient {
  const original = client.$transaction.bind(client) as (input: unknown, options?: unknown) => Promise<unknown>;
  const $transaction = async (input: unknown, options?: unknown) => {
    const scope: TransactionScope = { tx: null, pending: [] };
    const result = await transactionScopes.run(scope, () =>
      typeof input === "function"
        ? original((tx: PrismaClient) => {
            scope.tx = tx;
            return (input as (tx: PrismaClient) => unknown)(tx);
          }, options)
        : original(input, options),
    );
    for (const emit of scope.pending) Promise.resolve().then(emit).catch(report);
    return result;
  };
  const builtIn = Reflect.get(client, "$transaction");
  return new Proxy(client, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      // Something set on the client since (a test's `vi.spyOn`) is served as set.
      return property === "$transaction" && value === builtIn ? $transaction : value;
    },
  });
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
 * Called inside a transaction, the line waits for it to commit like the
 * extension's lines.
 */
export async function logAuditEvent(
  description: string,
  meta: Record<string, unknown> = {},
  sink: AuditSink = logSink,
): Promise<void> {
  const actor = currentAuditActor();
  const { model, operation, ...rest } = meta;
  const emit = async () => {
    await sink(`${description} ${byActor(actor)}`, {
      ...(model !== undefined ? { model } : {}),
      ...(operation !== undefined ? { operation } : {}),
      actor: actor.label,
      ...(actor.request ? { request: actor.request } : {}),
      ...(actor.address ? { address: actor.address } : {}),
      ...rest,
    });
  };
  const transaction = transactionScopes.getStore();
  if (transaction) {
    transaction.pending.push(emit);
    return;
  }
  try {
    await emit();
  } catch (error) {
    report(error);
  }
}
