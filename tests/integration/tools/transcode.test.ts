import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import { cleanDatabase, disconnectTestDb, getTestPrisma } from "../../setup/test-db";
import { setMockSession, clearMockSession } from "../../setup/mock-session";
import {
  callRoute,
  expectJson,
  createTestUser,
} from "../../setup/test-helpers";

// Redirect prisma to test database
vi.mock("@/lib/db", async () => {
  const { getTestPrisma } = await import("../../setup/test-db");
  return { prisma: getTestPrisma() };
});

vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  apiLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  dbLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

// Import route handlers AFTER mocks
import { GET, PUT } from "@/app/api/tools/transcode-manager/route";

const DEFAULT_CRITERIA = {
  anyTranscoding: false,
  videoTranscoding: false,
  audioTranscoding: false,
  fourKTranscoding: false,
  remoteTranscoding: false,
};

describe("Tools transcode manager endpoints", () => {
  beforeEach(async () => {
    await cleanDatabase();
    clearMockSession();
    vi.clearAllMocks();
  });

  afterAll(async () => {
    await disconnectTestDb();
  });

  // ----- GET /api/tools/transcode-manager -----

  describe("GET /api/tools/transcode-manager", () => {
    it("returns 401 without auth", async () => {
      const response = await callRoute(GET, { url: "/api/tools/transcode-manager" });
      const body = await expectJson<{ error: string }>(response, 401);
      expect(body.error).toBe("Unauthorized");
    });

    it("returns defaults when no settings exist", async () => {
      const user = await createTestUser();
      setMockSession({ userId: user.id, isLoggedIn: true });

      const response = await callRoute(GET, { url: "/api/tools/transcode-manager" });
      const body = await expectJson<{
        enabled: boolean;
        message: string;
        delay: number;
        criteria: Record<string, boolean>;
      }>(response, 200);

      expect(body).toEqual({
        enabled: false,
        message: "",
        delay: 30,
        criteria: DEFAULT_CRITERIA,
        excludedUsers: [],
        exemptHardware: false,
      });
    });

    it("returns saved settings", async () => {
      const user = await createTestUser();
      setMockSession({ userId: user.id, isLoggedIn: true });

      const customCriteria = {
        anyTranscoding: false,
        videoTranscoding: true,
        audioTranscoding: false,
        fourKTranscoding: true,
        remoteTranscoding: false,
      };

      // Save settings first
      await callRoute(PUT, {
        url: "/api/tools/transcode-manager",
        method: "PUT",
        body: {
          enabled: true,
          message: "Transcoding not allowed",
          delay: 15,
          criteria: customCriteria,
          excludedUsers: ["alice"],
        },
      });

      const response = await callRoute(GET, { url: "/api/tools/transcode-manager" });
      const body = await expectJson<{
        enabled: boolean;
        message: string;
        delay: number;
        criteria: Record<string, boolean>;
      }>(response, 200);

      expect(body).toEqual({
        enabled: true,
        message: "Transcoding not allowed",
        delay: 15,
        criteria: customCriteria,
        excludedUsers: ["alice"],
        exemptHardware: false,
      });
    });
  });

  // ----- PUT /api/tools/transcode-manager -----

  describe("PUT /api/tools/transcode-manager", () => {
    it("returns 401 without auth", async () => {
      const response = await callRoute(PUT, {
        url: "/api/tools/transcode-manager",
        method: "PUT",
        body: { enabled: true, message: "Test" },
      });
      const body = await expectJson<{ error: string }>(response, 401);
      expect(body.error).toBe("Unauthorized");
    });

    it("creates settings when none exist (upsert create)", async () => {
      const user = await createTestUser();
      setMockSession({ userId: user.id, isLoggedIn: true });

      const response = await callRoute(PUT, {
        url: "/api/tools/transcode-manager",
        method: "PUT",
        body: { enabled: true, message: "No transcoding" },
      });
      const body = await expectJson<{
        enabled: boolean;
        message: string;
        delay: number;
        criteria: Record<string, boolean>;
      }>(response, 200);

      expect(body.enabled).toBe(true);
      expect(body.message).toBe("No transcoding");
      expect(body.delay).toBe(30);
      expect(body.criteria).toEqual(DEFAULT_CRITERIA);
    });

    it("updates existing settings (upsert update)", async () => {
      const user = await createTestUser();
      setMockSession({ userId: user.id, isLoggedIn: true });

      // Create initial settings
      await callRoute(PUT, {
        url: "/api/tools/transcode-manager",
        method: "PUT",
        body: { enabled: true, message: "Initial", delay: 30 },
      });

      // Update settings
      const response = await callRoute(PUT, {
        url: "/api/tools/transcode-manager",
        method: "PUT",
        body: { enabled: false, message: "Updated", delay: 60 },
      });
      const body = await expectJson<{
        enabled: boolean;
        message: string;
        delay: number;
      }>(response, 200);

      expect(body.enabled).toBe(false);
      expect(body.message).toBe("Updated");
      expect(body.delay).toBe(60);
    });

    it("updates criteria independently", async () => {
      const user = await createTestUser();
      setMockSession({ userId: user.id, isLoggedIn: true });

      // Create initial
      await callRoute(PUT, {
        url: "/api/tools/transcode-manager",
        method: "PUT",
        body: { enabled: true, message: "Test", criteria: DEFAULT_CRITERIA },
      });

      // Update with new criteria
      const newCriteria = {
        anyTranscoding: true,
        videoTranscoding: false,
        audioTranscoding: false,
        fourKTranscoding: false,
        remoteTranscoding: false,
      };

      const response = await callRoute(PUT, {
        url: "/api/tools/transcode-manager",
        method: "PUT",
        body: { enabled: true, message: "Test", criteria: newCriteria },
      });
      const body = await expectJson<{
        criteria: Record<string, boolean>;
      }>(response, 200);

      expect(body.criteria).toEqual(newCriteria);
    });

    it("preserves delay and criteria when not provided in update", async () => {
      const user = await createTestUser();
      setMockSession({ userId: user.id, isLoggedIn: true });

      const customCriteria = {
        anyTranscoding: false,
        videoTranscoding: true,
        audioTranscoding: true,
        fourKTranscoding: false,
        remoteTranscoding: false,
      };

      // Create with specific delay and criteria
      await callRoute(PUT, {
        url: "/api/tools/transcode-manager",
        method: "PUT",
        body: { enabled: true, message: "Initial", delay: 120, criteria: customCriteria },
      });

      // Update without delay or criteria
      const response = await callRoute(PUT, {
        url: "/api/tools/transcode-manager",
        method: "PUT",
        body: { enabled: false, message: "Updated" },
      });
      const body = await expectJson<{
        enabled: boolean;
        message: string;
        delay: number;
        criteria: Record<string, boolean>;
      }>(response, 200);

      expect(body.enabled).toBe(false);
      expect(body.message).toBe("Updated");
      // delay should remain at 120
      expect(body.delay).toBe(120);
      // criteria should remain unchanged
      expect(body.criteria).toEqual(customCriteria);
    });

    it("refuses a partial criteria object and saves nothing", async () => {
      const user = await createTestUser();
      setMockSession({ userId: user.id, isLoggedIn: true });

      const response = await callRoute(PUT, {
        url: "/api/tools/transcode-manager",
        method: "PUT",
        body: { criteria: { videoTranscoding: true } },
      });
      await expectJson(response, 400);
      expect(await getTestPrisma().appSettings.findUnique({ where: { userId: user.id } })).toBeNull();
    });

    it("fills criteria a stored row lacks with the defaults", async () => {
      const user = await createTestUser();
      setMockSession({ userId: user.id, isLoggedIn: true });
      await getTestPrisma().appSettings.create({
        data: { userId: user.id, transcodeManagerCriteria: { videoTranscoding: true } },
      });

      const response = await callRoute(GET, { url: "/api/tools/transcode-manager" });
      const body = await expectJson<{ criteria: Record<string, boolean> }>(response, 200);
      expect(body.criteria).toEqual({ ...DEFAULT_CRITERIA, videoTranscoding: true });
    });

    it("sets custom delay on creation", async () => {
      const user = await createTestUser();
      setMockSession({ userId: user.id, isLoggedIn: true });

      const response = await callRoute(PUT, {
        url: "/api/tools/transcode-manager",
        method: "PUT",
        body: { enabled: true, message: "Custom delay", delay: 5 },
      });
      const body = await expectJson<{ delay: number }>(response, 200);

      expect(body.delay).toBe(5);
    });

    it("defaults the hardware exemption to off", async () => {
      const user = await createTestUser();
      setMockSession({ userId: user.id, isLoggedIn: true });

      const response = await callRoute(GET, { url: "/api/tools/transcode-manager" });
      const body = await expectJson<{ exemptHardware: boolean }>(response, 200);

      expect(body.exemptHardware).toBe(false);
    });

    it("persists the hardware exemption", async () => {
      const user = await createTestUser();
      setMockSession({ userId: user.id, isLoggedIn: true });

      const put = await callRoute(PUT, {
        url: "/api/tools/transcode-manager",
        method: "PUT",
        body: { enabled: true, message: "No transcoding", exemptHardware: true },
      });
      const putBody = await expectJson<{ exemptHardware: boolean }>(put, 200);
      expect(putBody.exemptHardware).toBe(true);

      const get = await callRoute(GET, { url: "/api/tools/transcode-manager" });
      const getBody = await expectJson<{ exemptHardware: boolean }>(get, 200);
      expect(getBody.exemptHardware).toBe(true);
    });

    it("leaves the hardware exemption untouched when the field is omitted", async () => {
      const user = await createTestUser();
      setMockSession({ userId: user.id, isLoggedIn: true });

      await callRoute(PUT, {
        url: "/api/tools/transcode-manager",
        method: "PUT",
        body: { enabled: true, message: "No transcoding", exemptHardware: true },
      });

      // A partial update (e.g. toggling enabled) must not silently clear it.
      await callRoute(PUT, {
        url: "/api/tools/transcode-manager",
        method: "PUT",
        body: { enabled: false, message: "No transcoding" },
      });

      const get = await callRoute(GET, { url: "/api/tools/transcode-manager" });
      const body = await expectJson<{ exemptHardware: boolean }>(get, 200);
      expect(body.exemptHardware).toBe(true);
    });

    it("rejects a non-boolean hardware exemption", async () => {
      const user = await createTestUser();
      setMockSession({ userId: user.id, isLoggedIn: true });

      const response = await callRoute(PUT, {
        url: "/api/tools/transcode-manager",
        method: "PUT",
        body: { enabled: true, message: "x", exemptHardware: "yes" },
      });

      const body = await expectJson<{ error: string; details: string[] }>(response, 400);
      expect(body.error).toBe("Validation failed");
      expect(body.details).toEqual([expect.stringMatching(/^exemptHardware: /)]);
      expect(await getTestPrisma().appSettings.count()).toBe(0);
    });
  });
});
