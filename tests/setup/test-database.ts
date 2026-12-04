/**
 * Where the integration tests' databases live.
 *
 * Global setup pushes the schema once into `librariarr_test` and copies it to
 * one database per worker (`librariarr_test_<poolId>`), so the integration
 * files run side by side without sharing rows. Each worker points
 * DATABASE_URL at its own copy (`tests/setup/worker-env.ts`).
 */
export const TEST_DB_BASE_URL =
  process.env.TEST_DATABASE_URL ?? "postgresql://librariarr:librariarr@localhost:5432";

/** The schema template every worker's database is copied from. */
export const TEST_DB_TEMPLATE = "librariarr_test";

/** Vitest numbers its workers 1…maxWorkers (`VITEST_POOL_ID`). */
export function workerDatabaseName(poolId: number | string): string {
  return `${TEST_DB_TEMPLATE}_${poolId}`;
}

export function testDatabaseUrl(name: string): string {
  return `${TEST_DB_BASE_URL}/${name}`;
}
