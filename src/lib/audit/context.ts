import { AsyncLocalStorage } from "node:async_hooks";
import { getApiKeyPrincipal } from "@/lib/api-keys/principal";
import { auditAddress } from "@/lib/rate-limit/client-ip";

/**
 * Who a database write is made for, so every audit line can name it.
 *
 * A request scope is opened by `withSession` (every signed-in route, and so
 * every `/api/v1` route, which `withApiKey` runs through one) and by
 * `withAuditRequest` on the routes that check the session themselves or run
 * before anyone is signed in. A job scope is opened by the worker around each
 * Graphile task. A write outside any scope (startup backfills, the realtime
 * manager) is the system's own.
 */
export type AuditScope =
  | {
      kind: "request";
      method: string;
      /** The path only: a query string can carry a code or state parameter. */
      path: string;
      address?: string;
      /** Set once the request's session has been checked as the admin's. */
      signedIn: boolean;
    }
  | { kind: "job"; name: string };

/**
 * Pinned to `globalThis` unconditionally: the route bundle and the job
 * worker's bundle each load this module, and the Prisma extension that reads
 * the scope must see the one the wrapper opened.
 */
const globalForAudit = globalThis as unknown as {
  __librariarrAuditScope?: AsyncLocalStorage<AuditScope>;
};
const storage = (globalForAudit.__librariarrAuditScope ??= new AsyncLocalStorage<AuditScope>());

/**
 * Writes made inside `withAuditSuppressed` leave no per-row lines: a backup
 * restore rewrites every table, and is logged as the one event it is.
 */
const globalForSuppress = globalThis as unknown as {
  __librariarrAuditSuppressed?: AsyncLocalStorage<string>;
};
const suppressed = (globalForSuppress.__librariarrAuditSuppressed ??= new AsyncLocalStorage<string>());

/** Runs `fn` without per-row audit lines; `reason` names the one line the caller writes instead. */
export function withAuditSuppressed<T>(reason: string, fn: () => T): T {
  return suppressed.run(reason, fn);
}

export function auditSuppressedFor(): string | undefined {
  return suppressed.getStore();
}

export function runWithAuditScope<T>(scope: AuditScope, fn: () => T): T {
  return storage.run(scope, fn);
}

export function currentAuditScope(): AuditScope | undefined {
  return storage.getStore();
}

/** The request scope for `request`: its method, path and client address. */
export function requestAuditScope(request: Request, signedIn = false): AuditScope {
  let path = "";
  try {
    path = new URL(request.url).pathname;
  } catch {
    path = "";
  }
  let address: string | undefined;
  try {
    address = auditAddress(request);
  } catch {
    address = undefined;
  }
  return { kind: "request", method: request.method, path, address, signedIn };
}

/**
 * Runs `fn` in the request scope of `request`. With no request (the settings
 * bundle runs handlers without one) the scope already open is kept.
 */
export function withAuditRequestScope<T>(request: Request | undefined, fn: () => T): T {
  if (!request) return fn();
  const current = storage.getStore();
  // A handler wrapped twice (withApiKey → withSession, or a route calling
  // another route's handler) keeps the outer scope and what it learned.
  if (current?.kind === "request") return fn();
  return storage.run(requestAuditScope(request), fn);
}

/** Records that the open request's session was checked as the admin's. */
export function markAuditSignedIn(): void {
  const scope = storage.getStore();
  if (scope?.kind === "request") scope.signedIn = true;
}

/**
 * Wraps a route handler that checks its session itself (or runs before
 * anyone is signed in) so the writes it makes are attributed to its request.
 */
export function withAuditRequest<A extends unknown[], R>(
  handler: (...args: A) => R,
): (...args: A) => R {
  return (...args: A) => {
    const request = args.find((arg): arg is Request => arg instanceof Request);
    return withAuditRequestScope(request, () => handler(...args));
  };
}

export interface AuditActor {
  /** One short phrase for the log line: `admin`, `API key "Homepage" (lbr_ab12)`, `job lifecycle-detection`. */
  label: string;
  /** `METHOD /path` of the request the write was made in, when there was one. */
  request?: string;
  address?: string;
}

/** The actor of a write made now, from the API key principal and the open scope. */
export function currentAuditActor(): AuditActor {
  const scope = storage.getStore();
  const request = scope?.kind === "request" ? `${scope.method} ${scope.path}` : undefined;
  const address = scope?.kind === "request" ? scope.address : undefined;
  const principal = getApiKeyPrincipal();
  if (principal) {
    return { label: `API key "${principal.name}" (${principal.prefix})`, request, address };
  }
  if (scope?.kind === "request") {
    return { label: scope.signedIn ? "admin" : "unauthenticated request", request, address };
  }
  if (scope?.kind === "job") return { label: `job ${scope.name}` };
  return { label: "system" };
}
