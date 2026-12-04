import path from "path";
import { TEST_DB_TEMPLATE, testDatabaseUrl, workerDatabaseName } from "./test-database";

// Runs in each worker before every test file's own imports. The integration
// files run side by side, so each worker gets a database and runtime
// directories of its own. A test file that sets one of these variables itself
// still wins: it does so after this file runs.
const poolId = process.env.VITEST_POOL_ID ?? "1";

// Global setup made `librariarr_test_<poolId>` for every integration worker.
// With VITEST_SKIP_DB_SETUP it made none: the run uses `librariarr_test`, a
// database the caller built itself (the merge-dep-prs skill), and the
// integration project keeps its files serial (vitest.config.ts). Either way
// the URL is pinned here, never taken from the shell: `cleanDatabase()`
// truncates every table of whatever database it names.
process.env.DATABASE_URL = testDatabaseUrl(
  process.env.VITEST_SKIP_DB_SETUP === "true" ? TEST_DB_TEMPLATE : workerDatabaseName(poolId),
);

// The app falls back to /config for these when they are unset. /config is
// writable in a dev container and not on CI, so every run points them at its
// own temporary directory (vitest.config.ts), split per worker so two files
// never see each other's backups, cached images or log archives. A new
// env-overridable /config path goes here and in
// tests/unit/setup/runtime-dirs.test.ts.
const RUNTIME_DIRS: Record<string, string[]> = {
  BACKUP_DIR: ["backups"],
  IMAGE_CACHE_DIR: ["cache", "images"],
  LOG_ARCHIVE_DIR: ["logs"],
};

const runtimeDir = process.env.TEST_RUNTIME_DIR;
if (runtimeDir) {
  const workerDir = path.join(runtimeDir, `worker-${poolId}`);
  for (const [name, parts] of Object.entries(RUNTIME_DIRS)) {
    process.env[name] = path.join(workerDir, ...parts);
  }
}
