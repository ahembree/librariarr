import path from "path";
import { testDatabaseUrl, workerDatabaseName } from "./test-database";

// Runs in each worker before every test file's own imports. The integration
// files run side by side, so each worker gets a database and runtime
// directories of its own: global setup made `librariarr_test_<poolId>` for
// every worker, and the run's temporary directory (vitest.config.ts) is split
// per worker so two files never see each other's backups, cached images or log
// archives. A test file that sets one of these variables itself still wins: it
// does so after this file runs.
const poolId = process.env.VITEST_POOL_ID ?? "1";

// With VITEST_SKIP_DB_SETUP global setup made no databases: the caller's own
// DATABASE_URL (a database it built and migrated itself) stays, and such a run
// must keep its files serial (`--no-file-parallelism`).
if (process.env.VITEST_SKIP_DB_SETUP !== "true") {
  process.env.DATABASE_URL = testDatabaseUrl(workerDatabaseName(poolId));
}

const runtimeDir = process.env.TEST_RUNTIME_DIR;
if (runtimeDir) {
  const workerDir = path.join(runtimeDir, `worker-${poolId}`);
  process.env.BACKUP_DIR = path.join(workerDir, "backups");
  process.env.IMAGE_CACHE_DIR = path.join(workerDir, "cache", "images");
  process.env.LOG_ARCHIVE_DIR = path.join(workerDir, "logs");
}
