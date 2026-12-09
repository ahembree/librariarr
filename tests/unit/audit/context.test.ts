import { describe, it, expect } from "vitest";
import {
  currentAuditActor,
  currentAuditScope,
  markAuditSignedIn,
  requestAuditScope,
  runWithAuditScope,
  withAuditRequest,
  withAuditRequestScope,
} from "@/lib/audit/context";
import { runAsApiKey } from "@/lib/api-keys/principal";

function request(url = "http://localhost/api/lifecycle/rules/rs1?code=secret", method = "PUT") {
  return new Request(url, { method, headers: { "x-forwarded-for": "10.0.0.5" } });
}

describe("currentAuditActor", () => {
  it("is the system outside any scope", () => {
    expect(currentAuditActor()).toEqual({ label: "system" });
  });

  it("names a job", () => {
    runWithAuditScope({ kind: "job", name: "lifecycle-detection" }, () => {
      expect(currentAuditActor()).toEqual({ label: "job lifecycle-detection" });
    });
  });

  it("is an unauthenticated request until the session checks out, then the admin", async () => {
    await withAuditRequestScope(request(), async () => {
      expect(currentAuditActor()).toEqual({
        label: "unauthenticated request",
        request: "PUT /api/lifecycle/rules/rs1",
        address: "10.0.0.5",
      });
      markAuditSignedIn();
      await Promise.resolve();
      expect(currentAuditActor().label).toBe("admin");
    });
    expect(currentAuditActor().label).toBe("system");
  });

  it("names the API key a request runs under", () => {
    const principal = { keyId: "k1", userId: "u1", name: "Homepage", prefix: "lbr_ab12", scopes: [] };
    runAsApiKey(principal, () =>
      withAuditRequestScope(request("http://localhost/api/v1/rule-sets/rs1"), () => {
        markAuditSignedIn();
        expect(currentAuditActor()).toMatchObject({
          label: 'API key "Homepage" (lbr_ab12)',
          request: "PUT /api/v1/rule-sets/rs1",
        });
      }),
    );
  });
});

describe("request scopes", () => {
  it("records the path without its query string", () => {
    expect(requestAuditScope(request())).toMatchObject({ kind: "request", method: "PUT", path: "/api/lifecycle/rules/rs1" });
  });

  it("keeps the outer scope when a handler is wrapped twice, or called without a request", () => {
    withAuditRequestScope(request("http://localhost/api/v1/x", "POST"), () => {
      markAuditSignedIn();
      withAuditRequestScope(request("http://localhost/api/inner", "DELETE"), () => {
        expect(currentAuditActor()).toMatchObject({ label: "admin", request: "POST /api/v1/x" });
      });
      withAuditRequestScope(undefined, () => {
        expect(currentAuditScope()).toMatchObject({ path: "/api/v1/x" });
      });
    });
  });

  it("is a no-op mark outside a request", () => {
    runWithAuditScope({ kind: "job", name: "x" }, () => {
      markAuditSignedIn();
      expect(currentAuditActor().label).toBe("job x");
    });
    markAuditSignedIn();
    expect(currentAuditActor().label).toBe("system");
  });

  it("withAuditRequest opens a scope from the handler's request argument", async () => {
    const handler = withAuditRequest(async (req: Request, extra: string) => `${currentAuditActor().request} ${extra}`);
    await expect(handler(request("http://localhost/api/auth/setup", "POST"), "ok")).resolves.toBe("POST /api/auth/setup ok");
    const noRequest = withAuditRequest(() => currentAuditActor().label);
    expect(noRequest()).toBe("system");
  });
});
