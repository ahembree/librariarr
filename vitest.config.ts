import { defineConfig } from "vitest/config";
import { mkdtempSync, rmSync } from "fs";
import os from "os";
import path from "path";

// The app keeps its runtime files under /config (backups, the image cache, the
// log archive) unless an env var points elsewhere. A test that reached one of
// those defaults passed wherever /config is writable — a dev container — and
// failed on CI, where it is not, so each test file had to remember to point the
// variable at a temporary directory itself. Every run gets its own directory
// instead; a test that needs a separate one still sets the variable itself.
const runtimeDir = mkdtempSync(path.join(os.tmpdir(), "librariarr-test-"));
process.on("exit", () => rmSync(runtimeDir, { recursive: true, force: true }));

export default defineConfig({
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  test: {
    globals: true,
    environment: "node",
    globalSetup: ["./tests/setup/global-setup.ts"],
    // worker-env first: it points DATABASE_URL and the runtime directories at
    // this worker's own before anything else loads.
    setupFiles: ["./tests/setup/worker-env.ts", "./tests/setup/mock-session.ts"],
    testTimeout: 15000,
    hookTimeout: 30000,
    pool: "forks",
    sequence: {
      concurrent: false,
    },
    // Two projects, both inheriting everything else here, and both running
    // their files side by side, each in its own forked process. The unit tests
    // touch no database. The integration tests truncate theirs between tests
    // (`cleanDatabase()`), so each worker has its own copy: global setup makes
    // `librariarr_test_<VITEST_POOL_ID>` for every worker and
    // `tests/setup/worker-env.ts` points DATABASE_URL at it. The unit project
    // runs to completion first (`groupOrder`) so its workers never compete
    // with the database run for the CPU.
    projects: [
      {
        test: {
          name: "unit",
          include: ["tests/unit/**/*.test.ts"],
          sequence: { groupOrder: 0 },
        },
      },
      {
        test: {
          name: "integration",
          include: ["tests/integration/**/*.test.ts"],
          sequence: { groupOrder: 1 },
        },
      },
    ],
    env: {
      // DATABASE_URL is set per worker by tests/setup/worker-env.ts.
      // file deepcode ignore HardcodedNonCryptoSecret/test: test file
      SESSION_SECRET:
        "test-secret-must-be-at-least-32-characters-long!!",
      // Split per worker by tests/setup/worker-env.ts.
      TEST_RUNTIME_DIR: runtimeDir,
      BACKUP_DIR: path.join(runtimeDir, "backups"),
      IMAGE_CACHE_DIR: path.join(runtimeDir, "cache", "images"),
      LOG_ARCHIVE_DIR: path.join(runtimeDir, "logs"),
    },
    coverage: {
      provider: "v8",
      include: ["src/lib/**/*.ts", "src/app/api/**/*.ts"],
      exclude: ["src/generated/**"],
    },
  },
});
