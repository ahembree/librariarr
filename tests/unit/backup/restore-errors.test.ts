import { describe, it, expect } from "vitest";
import {
  publicRestoreMessage,
  RestoreError,
  restoreCommitted,
  RESTORE_FAILED_UNCHANGED_MESSAGE,
} from "@/lib/backup/restore-errors";

describe("publicRestoreMessage", () => {
  it("passes an app-written RestoreError message through", () => {
    expect(publicRestoreMessage(new RestoreError("Backup not found."))).toBe("Backup not found.");
  });

  it("never repeats any other error's text", () => {
    const internal = new Error(
      "Failed to clear table logEntry: Invalid `prisma.$executeRawUnsafe()` invocation: Raw query failed. Code: `40P01`.",
    );
    expect(publicRestoreMessage(internal)).toBe(RESTORE_FAILED_UNCHANGED_MESSAGE);
    expect(publicRestoreMessage("a string")).toBe(RESTORE_FAILED_UNCHANGED_MESSAGE);
    expect(publicRestoreMessage(undefined)).toBe(RESTORE_FAILED_UNCHANGED_MESSAGE);
  });
});

describe("RestoreError", () => {
  it("is uncommitted unless told otherwise, and keeps its cause", () => {
    const cause = new Error("inner");
    const error = new RestoreError("x", { cause });
    expect(error.committed).toBe(false);
    expect(error.cause).toBe(cause);
    expect(error.name).toBe("RestoreError");
    expect(restoreCommitted(error)).toBe(false);
    expect(restoreCommitted(new RestoreError("y", { committed: true }))).toBe(true);
    expect(restoreCommitted(new Error("z"))).toBe(false);
  });
});
