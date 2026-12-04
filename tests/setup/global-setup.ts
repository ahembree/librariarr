import { execSync } from "child_process";
import pg from "pg";
import type { TestProject } from "vitest/node";
import {
  TEST_DB_BASE_URL,
  TEST_DB_TEMPLATE,
  testDatabaseUrl,
  workerDatabaseName,
} from "./test-database";

const ADMIN_URL = `${TEST_DB_BASE_URL}/postgres`;

/** Drop the template and every worker's copy, a previous run's included. */
async function dropTestDatabases(client: pg.Client) {
  const { rows } = await client.query<{ datname: string }>(
    `SELECT datname FROM pg_database WHERE datname = $1 OR datname LIKE $2`,
    [TEST_DB_TEMPLATE, `${TEST_DB_TEMPLATE}\\_%`],
  );
  for (const { datname } of rows) {
    // WITH (FORCE) ends any connection a previous, interrupted run left open.
    await client.query(`DROP DATABASE IF EXISTS "${datname}" WITH (FORCE)`);
  }
}

export async function setup(project: TestProject) {
  // Skip DB setup when running unit tests (no database available)
  if (process.env.VITEST_SKIP_DB_SETUP === "true") return;

  const client = new pg.Client({ connectionString: ADMIN_URL });
  await client.connect();
  try {
    await dropTestDatabases(client);
    await client.query(`CREATE DATABASE "${TEST_DB_TEMPLATE}"`);

    // Push the schema once (Prisma 7: --url flag, no --skip-generate) …
    execSync(
      `pnpm exec prisma db push --url "${testDatabaseUrl(TEST_DB_TEMPLATE)}" --accept-data-loss`,
      { stdio: "pipe", env: { ...process.env }, cwd: process.cwd() },
    );

    // … then copy it for each worker. VITEST_POOL_ID runs 1…maxWorkers, and a
    // copy from a template takes a fraction of a second where a push takes
    // several. Postgres refuses to copy a template someone is connected to,
    // and nothing is: the push has exited.
    const workers = Math.max(
      1,
      ...project.vitest.projects.map((p) => p.config.maxWorkers ?? 1),
      project.vitest.config.maxWorkers ?? 1,
    );
    for (let poolId = 1; poolId <= workers; poolId++) {
      await client.query(
        `CREATE DATABASE "${workerDatabaseName(poolId)}" TEMPLATE "${TEST_DB_TEMPLATE}"`,
      );
    }
  } finally {
    await client.end();
  }
}

export async function teardown() {
  if (process.env.VITEST_SKIP_DB_SETUP === "true") return;

  try {
    const client = new pg.Client({ connectionString: ADMIN_URL });
    await client.connect();
    try {
      await dropTestDatabases(client);
    } finally {
      await client.end();
    }
  } catch {
    // Best effort cleanup
  }
}
