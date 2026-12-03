import { NextRequest, NextResponse } from "next/server";
import { withSession } from "@/lib/auth/with-session";
import { apiLogger } from "@/lib/logger";
import { isSystemFixId } from "@/lib/system-fixes/catalog";
import { runSystemFix } from "@/lib/system-fixes/run";

/** Runs one data fix from Settings → System → Data Fixes (`SYSTEM_FIXES`). Takes no body. */
export const POST = withSession(async (
  session,
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) => {
  const { id } = await params;
  if (!isSystemFixId(id)) {
    return NextResponse.json({ error: "Unknown fix" }, { status: 404 });
  }
  try {
    const result = await runSystemFix(id, session.userId);
    apiLogger.info("System", `Data fix "${id}" changed ${result.changed} row(s)`);
    return NextResponse.json(result);
  } catch (error) {
    apiLogger.error("System", `Data fix "${id}" failed`, { error: String(error) });
    return NextResponse.json({ error: "Failed to run the fix" }, { status: 500 });
  }
});
