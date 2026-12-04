import { Pool } from "pg";

/**
 * A pg Pool on this worker's test database for handing to graphile-worker.
 *
 * graphile-worker warns ("Your pool doesn't have error handlers!") about a
 * pool with no `error` or `connect` listeners, so this attaches both, as
 * `getJobsPool()` (src/lib/jobs/client.ts) does for the app's pool: a backend
 * that drops an idle connection must not crash the worker. The error is still
 * printed, as graphile-worker's own handler would, so a test that fails after
 * losing its connection shows why.
 */
export function createJobsTestPool(max: number): Pool {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL!, max });
  const handleError = (error: Error) => {
    console.error(`jobs test pool: PostgreSQL client error: ${error.message}`);
  };
  pool.on("error", handleError);
  pool.on("connect", (client) => client.on("error", handleError));
  return pool;
}
