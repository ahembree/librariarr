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

/**
 * The databases this harness makes: the template and the workers' copies.
 * Exact names only, so a developer's own `librariarr_test_snapshot` on the
 * same server is never touched.
 */
const OWN_DATABASES = `^${TEST_DB_TEMPLATE}(_[0-9]+)?$`;

/**
 * Close a database to new sessions and end the ones it has. Plain SQL every
 * supported Postgres runs (`DROP … WITH (FORCE)` needs 13+), and closing it
 * first keeps a client that reconnects at once (a GUI, a monitoring agent)
 * from slipping back in before the next statement.
 */
async function closeDatabase(client: pg.Client, name: string) {
  await client.query(`ALTER DATABASE "${name}" WITH ALLOW_CONNECTIONS false`);
  await client.query(
    `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
     WHERE datname = $1 AND pid <> pg_backend_pid()`,
    [name],
  );
}

/** Drop the template and every worker's copy, a previous run's included. */
async function dropTestDatabases(client: pg.Client) {
  const { rows } = await client.query<{ datname: string }>(
    `SELECT datname FROM pg_database WHERE datname ~ $1`,
    [OWN_DATABASES],
  );
  for (const { datname } of rows) {
    await closeDatabase(client, datname);
    await client.query(`DROP DATABASE IF EXISTS "${datname}"`);
  }
}

export async function setup(project: TestProject) {
  // Skip DB setup when running unit tests (no database available)
  if (process.env.VITEST_SKIP_DB_SETUP === "true") return;

  // Only the integration project uses a database, and one per worker: its
  // maxWorkers bounds VITEST_POOL_ID while it runs. A run that leaves it out
  // (`--project unit`) needs none.
  const integration = project.vitest.projects.find((p) => p.name === "integration");
  if (!integration) return;
  const workers = Math.max(1, integration.config.maxWorkers ?? 1);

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

    // … then copy it for each worker; a copy takes a fraction of a second where
    // a push takes several. Postgres refuses to copy a template anyone is
    // connected to, so close it first: a client that reconnected to the new
    // `librariarr_test` during the push would otherwise fail the whole run.
    // The copies accept connections as usual.
    await closeDatabase(client, TEST_DB_TEMPLATE);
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
