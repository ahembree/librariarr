/**
 * The audit trail against a real database: every write to an audited model
 * leaves one line naming the row, the actor, the request and each changed
 * field's previous and new value — and a write is never failed or slowed into
 * failing by it.
 */
import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import { cleanDatabase, disconnectTestDb, getTestPrisma } from "../../setup/test-db";
import {
  createTestUser,
  createTestServer,
  createTestLibrary,
  createTestMediaItem,
  createTestRuleSet,
  createTestSonarrInstance,
} from "../../setup/test-helpers";
import { withAuditTrail, logAuditChange, logAuditEvent } from "@/lib/audit/prisma-audit";
import { markAuditSignedIn, runWithAuditScope, withAuditRequestScope, withAuditSuppressed } from "@/lib/audit/context";
import { MASKED } from "@/lib/audit/diff";

vi.mock("@/lib/db", async () => {
  const { getTestPrisma } = await import("../../setup/test-db");
  return { prisma: getTestPrisma() };
});
vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  apiLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  dbLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

interface Line {
  message: string;
  meta: Record<string, unknown>;
}
const lines: Line[] = [];
const sink = vi.fn((message: string, meta: Record<string, unknown>) => {
  lines.push({ message, meta });
});
const audited = withAuditTrail(getTestPrisma(), sink);

/** The lines are written after the write returns; wait for the expected number. */
async function settled(count: number): Promise<Line[]> {
  await vi.waitFor(() => expect(lines.length).toBeGreaterThanOrEqual(count));
  // Give a stray extra line the chance to appear before asserting on the set.
  await new Promise((resolve) => setTimeout(resolve, 20));
  return lines;
}

async function asAdmin<T>(method: string, path: string, fn: () => Promise<T>): Promise<T> {
  return withAuditRequestScope(new Request(`http://localhost${path}`, { method }), async () => {
    markAuditSignedIn();
    return fn();
  });
}

beforeEach(async () => {
  await cleanDatabase();
  lines.length = 0;
  sink.mockClear();
});

afterAll(async () => {
  await cleanDatabase();
  await disconnectTestDb();
});

describe("withAuditTrail", () => {
  it("logs a rule set update with each changed field's previous and new value, the actor and the request", async () => {
    const user = await createTestUser();
    const ruleSet = await createTestRuleSet(user.id, { name: "Requested and Unwatched", type: "MOVIE" });
    await getTestPrisma().ruleSet.update({ where: { id: ruleSet.id }, data: { stickyMatches: true } });

    await asAdmin("PUT", `/api/lifecycle/rules/${ruleSet.id}`, () =>
      audited.ruleSet.update({ where: { id: ruleSet.id }, data: { stickyMatches: false, name: "Requested and Unwatched" } }),
    );

    const [line] = await settled(1);
    expect(lines).toHaveLength(1);
    expect(line.message).toBe(
      `RuleSet "Requested and Unwatched" [MOVIE, ${ruleSet.id}] updated by admin via PUT /api/lifecycle/rules/${ruleSet.id}: stickyMatches: true → false`,
    );
    expect(line.meta).toMatchObject({
      model: "RuleSet",
      operation: "update",
      actor: "admin",
      request: `PUT /api/lifecycle/rules/${ruleSet.id}`,
      id: ruleSet.id,
      changes: { stickyMatches: { from: true, to: false } },
    });
  });

  it("logs nothing for a save that changes nothing", async () => {
    const user = await createTestUser();
    const ruleSet = await createTestRuleSet(user.id, { name: "Same" });
    await audited.ruleSet.update({ where: { id: ruleSet.id }, data: { name: "Same", enabled: ruleSet.enabled } });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(lines).toHaveLength(0);
  });

  it("keeps the whole rule tree in meta and only its size in the line", async () => {
    const user = await createTestUser();
    const ruleSet = await createTestRuleSet(user.id);
    const rules = Array.from({ length: 10 }, (_, i) => ({ id: `r${i}`, field: "playCount", operator: "equals", value: String(i), condition: "AND" }));
    await audited.ruleSet.update({ where: { id: ruleSet.id }, data: { rules } });
    const [line] = await settled(1);
    expect(line.message).toMatch(/rules: \[\] → \(\d+ chars\)$/);
    expect((line.meta.changes as Record<string, { to: unknown }>).rules.to).toEqual(rules);
  });

  it("names creates and deletes, attributed to a job or the system", async () => {
    const user = await createTestUser();
    // Awaited inside the scope, as a job's own code awaits its writes: a Prisma
    // query runs when it is awaited, in the context of whoever awaits it.
    const created = await runWithAuditScope({ kind: "job", name: "trash-sync" }, async () =>
      await audited.collection.create({ data: { userId: user.id, name: "Leaving Soon", type: "MOVIE" } }),
    );
    await audited.collection.delete({ where: { id: created.id } });
    await settled(2);
    expect(lines[0].message).toMatch(new RegExp(`^Collection "Leaving Soon" \\[MOVIE, ${created.id}\\] created by job trash-sync: `));
    expect(lines[0].message).toContain('name: "Leaving Soon"');
    expect(lines[0].message).not.toContain(`id: "${created.id}"`);
    expect(lines[1].message).toBe(`Collection "Leaving Soon" [MOVIE, ${created.id}] deleted by system`);
    expect(lines[1].meta).toMatchObject({ count: 1, deleted: [expect.objectContaining({ name: "Leaving Soon" })] });
  });

  it("never logs a credential, only that it changed", async () => {
    const user = await createTestUser();
    const sonarr = await createTestSonarrInstance(user.id, { apiKey: "old-secret-key" });
    await audited.sonarrInstance.update({ where: { id: sonarr.id }, data: { apiKey: "new-secret-key", url: "http://sonarr:8990" } });
    const [line] = await settled(1);
    expect(line.message).toContain("apiKey: changed");
    expect(line.message).toContain('url: "http://sonarr.test:8989" → "http://sonarr:8990"');
    expect(JSON.stringify(line)).not.toMatch(/secret-key/);
    expect((line.meta.changes as Record<string, unknown>).apiKey).toEqual({ from: MASKED, to: MASKED });
  });

  it("logs each row a bulk update changes, and the count", async () => {
    const user = await createTestUser();
    const a = await createTestRuleSet(user.id, { name: "A" });
    const b = await createTestRuleSet(user.id, { name: "B" });
    await audited.ruleSet.updateMany({ where: { userId: user.id }, data: { actionEnabled: false, enabled: false } });
    const [line] = await settled(1);
    expect(line.message).toMatch(/^2 RuleSet row\(s\) updated by system: /);
    expect(line.message).toContain(`"A" [MOVIE, ${a.id}] (enabled: true → false)`);
    expect(line.message).toContain(`"B" [MOVIE, ${b.id}] (enabled: true → false)`);
    expect(line.meta).toMatchObject({ count: 2 });
  });

  it("logs a hold being set and released, but not a timestamp moving", async () => {
    const user = await createTestUser();
    const ruleSet = await createTestRuleSet(user.id);
    await audited.ruleSet.update({ where: { id: ruleSet.id }, data: { actionsHeldSince: new Date("2026-12-09T04:00:00Z") } });
    await audited.ruleSet.update({ where: { id: ruleSet.id }, data: { actionsHeldSince: new Date("2026-12-09T05:00:00Z") } });
    await audited.ruleSet.updateMany({ where: { id: ruleSet.id }, data: { actionsHeldSince: null } });
    await settled(2);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(lines.map((l) => l.message)).toEqual([
      expect.stringContaining("actionsHeldSince: null → 2026-12-09T04:00:00.000Z"),
      expect.stringContaining("actionsHeldSince: 2026-12-09T05:00:00.000Z → null"),
    ]);
  });

  it("logs an upsert as a create the first time and an update after", async () => {
    const user = await createTestUser();
    const server = await createTestServer(user.id);
    const where = { mediaServerId_key: { mediaServerId: server.id, key: "9" } };
    const create = { mediaServerId: server.id, key: "9", title: "Movies", type: "MOVIE" as const };
    await audited.library.upsert({ where, create, update: { title: "Movies" } });
    await audited.library.upsert({ where, create, update: { title: "Films", enabled: false } });
    await settled(2);
    expect(lines[0].message).toMatch(/^Library "Movies" \[MOVIE, \w+\] created by system: /);
    expect(lines[1].message).toMatch(/^Library "Films" \[MOVIE, \w+\] updated by system: title: "Movies" → "Films"; enabled: true → false$/);
  });

  it("names the media item an exception protects", async () => {
    const user = await createTestUser();
    const server = await createTestServer(user.id);
    const library = await createTestLibrary(server.id);
    const item = await createTestMediaItem(library.id, { title: "The Machinist" });
    await asAdmin("POST", "/api/lifecycle/exceptions", () =>
      audited.lifecycleException.create({ data: { userId: user.id, mediaItemId: item.id, reason: "keep" } }),
    );
    const [line] = await settled(1);
    expect(line.message).toMatch(new RegExp(`^LifecycleException "The Machinist" \\[\\w+\\] \\(item ${item.id}\\) created by admin via POST /api/lifecycle/exceptions: `));
  });

  it("logs bulk creates and deletes by count, listing the rows", async () => {
    const user = await createTestUser();
    await audited.savedQuery.createMany({
      data: [
        { userId: user.id, name: "One", query: {} },
        { userId: user.id, name: "Two", query: {} },
      ],
    });
    await audited.savedQuery.deleteMany({ where: { userId: user.id } });
    await audited.savedQuery.deleteMany({ where: { userId: user.id } });
    await settled(2);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(lines).toHaveLength(2);
    expect(lines[0].message).toBe('2 SavedQuery row(s) created by system: "One", "Two"');
    expect(lines[1].message).toMatch(/^2 SavedQuery row\(s\) deleted by system: "One" \[\w+\], "Two" \[\w+\]$/);
  });

  it("works inside an interactive transaction, and logs nothing for one rolled back before the write", async () => {
    const user = await createTestUser();
    const ruleSet = await createTestRuleSet(user.id, { name: "In tx" });
    await audited.$transaction(async (tx) => {
      await tx.ruleSet.update({ where: { id: ruleSet.id }, data: { enabled: false } });
    });
    await expect(
      audited.$transaction(async () => {
        throw new Error("abort");
      }),
    ).rejects.toThrow("abort");
    const [line] = await settled(1);
    expect(line.message).toContain("enabled: true → false");
    expect(lines).toHaveLength(1);
  });

  it("reads the previous values through the transaction: no deadlock on its own lock, and its earlier writes seen", async () => {
    const user = await createTestUser();
    const ruleSet = await createTestRuleSet(user.id, { name: "Locked" });
    const started = Date.now();
    await audited.$transaction(async (tx) => {
      // What a restore's TRUNCATE takes: a read outside the transaction would wait for it.
      await tx.$executeRawUnsafe('LOCK TABLE "RuleSet" IN ACCESS EXCLUSIVE MODE');
      await tx.ruleSet.update({ where: { id: ruleSet.id }, data: { name: "Renamed" } });
      await tx.ruleSet.update({ where: { id: ruleSet.id }, data: { enabled: false } });
    }, { timeout: 10_000 });
    expect(Date.now() - started).toBeLessThan(1_500);
    await settled(2);
    expect(lines.map((l) => l.message)).toEqual([
      `RuleSet "Renamed" [MOVIE, ${ruleSet.id}] updated by system: name: "Locked" → "Renamed"`,
      `RuleSet "Renamed" [MOVIE, ${ruleSet.id}] updated by system: enabled: true → false`,
    ]);
  });

  it("writes a transaction's lines only once it commits", async () => {
    const user = await createTestUser();
    const ruleSet = await createTestRuleSet(user.id, { name: "Held" });
    let linesBeforeCommit = -1;
    await audited.$transaction(async (tx) => {
      await tx.ruleSet.update({ where: { id: ruleSet.id }, data: { enabled: false } });
      await new Promise((resolve) => setTimeout(resolve, 30));
      linesBeforeCommit = lines.length;
    });
    expect(linesBeforeCommit).toBe(0);
    await settled(1);
    expect(lines).toHaveLength(1);
  });

  it("never logs a change a rolled-back transaction did not make", async () => {
    const user = await createTestUser();
    const ruleSet = await createTestRuleSet(user.id, { name: "Rolled back" });
    await expect(
      audited.$transaction(async (tx) => {
        await tx.ruleSet.update({ where: { id: ruleSet.id }, data: { enabled: false } });
        await logAuditChange("RuleSet", "raw write in the transaction", {}, sink);
        throw new Error("later step failed");
      }),
    ).rejects.toThrow("later step failed");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(lines).toEqual([]);
    expect((await getTestPrisma().ruleSet.findUniqueOrThrow({ where: { id: ruleSet.id } })).enabled).toBe(true);
  });

  it("holds a batch transaction's lines until it commits, and drops them when it fails", async () => {
    const user = await createTestUser();
    const ruleSet = await createTestRuleSet(user.id, { name: "Batch" });
    await expect(
      audited.$transaction([
        audited.ruleSet.update({ where: { id: ruleSet.id }, data: { enabled: false } }),
        audited.ruleSet.update({ where: { id: "missing" }, data: { enabled: false } }),
      ]),
    ).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(lines).toEqual([]);

    await audited.$transaction([audited.ruleSet.update({ where: { id: ruleSet.id }, data: { enabled: false } })]);
    const [line] = await settled(1);
    expect(line.message).toContain("enabled: true → false");
  });

  it("logs a write made on the global client inside a transaction's callback at once: it is not in the transaction", async () => {
    const user = await createTestUser();
    const ruleSet = await createTestRuleSet(user.id, { name: "Outside" });
    await expect(
      audited.$transaction(async () => {
        await audited.ruleSet.update({ where: { id: ruleSet.id }, data: { enabled: false } });
        throw new Error("rolled back");
      }),
    ).rejects.toThrow("rolled back");
    const [line] = await settled(1);
    expect(line.message).toContain("enabled: true → false");
  });

  it("serves a $transaction set on the client (a spy) as set, and its own again once restored", async () => {
    const spy = vi.spyOn(audited, "$transaction").mockRejectedValueOnce(new Error("connection reset"));
    await expect(audited.$transaction(async () => 1)).rejects.toThrow("connection reset");
    spy.mockRestore();
    const user = await createTestUser();
    const ruleSet = await createTestRuleSet(user.id, { name: "After" });
    await expect(
      audited.$transaction(async (tx) => {
        await tx.ruleSet.update({ where: { id: ruleSet.id }, data: { enabled: false } });
        throw new Error("rolled back");
      }),
    ).rejects.toThrow("rolled back");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(lines).toEqual([]);
  });

  it("does not name rows skipDuplicates left out as created", async () => {
    const user = await createTestUser();
    const server = await createTestServer(user.id);
    const library = await createTestLibrary(server.id);
    const items = await Promise.all([1, 2, 3].map((n) => createTestMediaItem(library.id, { title: `Item ${n}` })));
    await getTestPrisma().lifecycleException.createMany({
      data: items.slice(0, 2).map((item) => ({ userId: user.id, mediaItemId: item.id })),
    });

    await audited.lifecycleException.createMany({
      data: items.map((item) => ({ userId: user.id, mediaItemId: item.id })),
      skipDuplicates: true,
    });

    const [line] = await settled(1);
    expect(line.message).toMatch(/^1 LifecycleException row\(s\) created by system \(2 of the 3 requested already existed\); requested: /);
    expect(line.meta).toMatchObject({ count: 1, requested: 3 });
  });

  it("counts rows an updateMany matched but left unchanged apart from the changed ones", async () => {
    const user = await createTestUser();
    await createTestRuleSet(user.id, { name: "A" });
    await createTestRuleSet(user.id, { name: "B" });
    const c = await createTestRuleSet(user.id, { name: "C" });
    await getTestPrisma().ruleSet.update({ where: { id: c.id }, data: { enabled: false } });

    await audited.ruleSet.updateMany({ where: { userId: user.id }, data: { enabled: false } });

    const [line] = await settled(1);
    expect(line.message).toMatch(/^3 RuleSet row\(s\) updated by system: .*\(enabled: true → false\), .*\(enabled: true → false\) \(1 matched but unchanged\)$/);
    expect(line.message).not.toContain("more");
  });

  it("logs actor-mode models only for writes made in a request", async () => {
    const user = await createTestUser();
    const ruleSet = await createTestRuleSet(user.id);
    const base = getTestPrisma();
    const action = await base.lifecycleAction.create({
      data: { userId: user.id, ruleSetId: ruleSet.id, actionType: "DELETE_RADARR", scheduledFor: new Date() },
    });
    await audited.lifecycleAction.updateMany({ where: { id: action.id }, data: { scheduledFor: new Date("2027-01-01T00:00:00Z") } });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(lines).toHaveLength(0);

    await asAdmin("DELETE", `/api/lifecycle/actions/${action.id}`, () =>
      audited.lifecycleAction.deleteMany({ where: { id: action.id, status: "PENDING" } }),
    );
    const [line] = await settled(1);
    expect(line.message).toBe(`1 LifecycleAction row(s) deleted by admin via DELETE /api/lifecycle/actions/${action.id}`);
    expect(line.meta).toMatchObject({ where: { id: action.id, status: "PENDING" } });
  });

  it("never logs a never-mode model", async () => {
    const user = await createTestUser();
    const ruleSet = await createTestRuleSet(user.id);
    const server = await createTestServer(user.id);
    const library = await createTestLibrary(server.id);
    const item = await createTestMediaItem(library.id);
    await asAdmin("POST", "/api/lifecycle/rules/run", async () => {
      await audited.ruleMatch.create({ data: { ruleSetId: ruleSet.id, mediaItemId: item.id, itemData: {} } });
      await audited.ruleMatch.deleteMany({ where: { ruleSetId: ruleSet.id } });
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(lines).toHaveLength(0);
  });

  it("still makes the write when the line cannot be written", async () => {
    const failing = withAuditTrail(getTestPrisma(), () => {
      throw new Error("log down");
    });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const user = await createTestUser();
    const ruleSet = await createTestRuleSet(user.id);
    const updated = await failing.ruleSet.update({ where: { id: ruleSet.id }, data: { enabled: false } });
    expect(updated.enabled).toBe(false);
    await vi.waitFor(() => expect(errors).toHaveBeenCalledWith("[Audit] Failed to record a change (Error: log down)"));
    errors.mockRestore();
  });

  it("lets a failing write fail as before, and logs nothing for it", async () => {
    await expect(audited.ruleSet.update({ where: { id: "missing" }, data: { enabled: false } })).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(lines).toHaveLength(0);
  });
});

describe("withAuditSuppressed", () => {
  it("leaves no per-row lines for writes made inside it (a restore logs itself once)", async () => {
    const user = await createTestUser();
    await withAuditSuppressed("backup restore", async () => {
      await audited.collection.createMany({ data: [{ userId: user.id, name: "A", type: "MOVIE" }] });
      await audited.collection.updateMany({ where: { userId: user.id }, data: { name: "B" } });
    });
    await audited.collection.updateMany({ where: { userId: user.id }, data: { name: "C" } });
    const [line] = await settled(1);
    expect(lines).toHaveLength(1);
    expect(line.message).toContain('name: "B" → "C"');
  });
});

describe("logAuditEvent", () => {
  it("logs a whole-instance change with the actor and the caller's meta", async () => {
    await asAdmin("POST", "/api/backup/restore", () =>
      logAuditEvent('Backup "b.json.gz" restored — every table replaced', { operation: "restore", rows: { ruleSet: 2 } }, sink),
    );
    expect(lines).toEqual([
      {
        message: 'Backup "b.json.gz" restored — every table replaced by admin via POST /api/backup/restore',
        meta: { operation: "restore", actor: "admin", request: "POST /api/backup/restore", address: "unknown", rows: { ruleSet: 2 } },
      },
    ]);
  });
});

describe("logAuditChange", () => {
  it("logs a raw write in the same shape, with the actor", async () => {
    await asAdmin("DELETE", "/api/servers/s1", () =>
      logAuditChange("RuleSet", '"A" [MOVIE, rs1] lost deleted media server "Plex" from serverIds', { id: "rs1" }, sink),
    );
    expect(lines).toEqual([
      {
        message: 'RuleSet "A" [MOVIE, rs1] lost deleted media server "Plex" from serverIds by admin via DELETE /api/servers/s1',
        meta: expect.objectContaining({ model: "RuleSet", operation: "raw", actor: "admin", id: "rs1" }),
      },
    ]);
  });

  it("never throws", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(logAuditChange("RuleSet", "x", {}, () => { throw new Error("down"); })).resolves.toBeUndefined();
    errors.mockRestore();
  });
});
