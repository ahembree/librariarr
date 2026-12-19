import { NextRequest, NextResponse } from "next/server";
import { withSession } from "@/lib/auth/with-session";
import { prisma } from "@/lib/db";
import { sanitizeErrorDetail } from "@/lib/api/sanitize";
import { withTimeout } from "@/lib/api/bounded";
import { RadarrClient } from "@/lib/arr/radarr-client";
import { fetchArrMetadataForPreview } from "@/lib/lifecycle/fetch-arr-metadata";
import {
  learnPathMappings,
  loadFileObservations,
  normalizePath,
  parsePathMappingOverrides,
  pathKey,
} from "@/lib/lifecycle/path-mapping";
import { judgesMoviesPerVersion } from "@/lib/conditions/version-fields";
import { validateRequest, radarrPathMappingsSchema } from "@/lib/validation";

/**
 * Where a Radarr instance's root folders are on the media servers
 * (src/lib/lifecycle/path-mapping.ts): what the library teaches, and the
 * mappings set by hand, which a movie with several versions is placed through.
 */

type RouteContext = { params: Promise<{ id: string }> };

/** How long the instance may take to list its root folders. */
const ROOT_FOLDERS_TIMEOUT_MS = 10_000;

function errorText(error: unknown): string {
  return sanitizeErrorDetail(error instanceof Error ? error.message : String(error)) ?? "Unknown error";
}

export const GET = withSession(async (session, _request: NextRequest, { params }: RouteContext) => {
  const { id } = await params;
  const instance = await prisma.radarrInstance.findFirst({
    where: { id, userId: session.userId },
    select: { id: true, url: true, apiKey: true, pathMappings: true },
  });
  if (!instance) return NextResponse.json({ error: "Not found" }, { status: 404 });

  let rootFolders: string[] = [];
  let rootFoldersError: string | null = null;
  try {
    const folders = await withTimeout(new RadarrClient(instance.url, instance.apiKey).getRootFolders(), ROOT_FOLDERS_TIMEOUT_MS);
    if (folders === null) rootFoldersError = "Radarr did not answer in time";
    else rootFolders = folders.map((folder) => normalizePath(folder.path));
  } catch (error) {
    rootFoldersError = errorText(error);
  }

  let learned: Array<ReturnType<typeof learnPathMappings>[number] & { serverName: string }> = [];
  let learnError: string | null = null;
  try {
    const servers = await prisma.mediaServer.findMany({
      where: { userId: session.userId, enabled: true },
      select: { id: true, name: true },
      orderBy: { name: "asc" },
    });
    const names = new Map(servers.map((server) => [server.id, server.name]));
    const [arrData, observations] = await Promise.all([
      fetchArrMetadataForPreview(session.userId, "MOVIE", undefined, instance.id),
      loadFileObservations(servers.map((server) => server.id)),
    ]);
    learned = learnPathMappings(arrData, observations).map((mapping) => ({
      ...mapping,
      serverName: names.get(mapping.serverId) ?? mapping.serverId,
    }));
  } catch (error) {
    learnError = errorText(error);
  }

  return NextResponse.json({
    overrides: parsePathMappingOverrides(instance.pathMappings),
    rootFolders,
    rootFoldersError,
    learned,
    learnError,
  });
});

export const PUT = withSession(async (session, request: NextRequest, { params }: RouteContext) => {
  const { id } = await params;
  const { data, error } = await validateRequest(request, radarrPathMappingsSchema);
  if (error) return error;

  const instance = await prisma.radarrInstance.findFirst({
    where: { id, userId: session.userId },
    select: { id: true, pathMappings: true },
  });
  if (!instance) return NextResponse.json({ error: "Not found" }, { status: 404 });

  // One mapping per root folder: the last one given wins.
  const byRoot = new Map<string, { radarrRoot: string; serverRoot: string }>();
  for (const mapping of parsePathMappingOverrides(data.mappings)) byRoot.set(pathKey(mapping.radarrRoot), mapping);
  const overrides = [...byRoot.values()];
  const before = JSON.stringify(parsePathMappingOverrides(instance.pathMappings));
  const changed = before !== JSON.stringify(overrides);

  let heldRuleSets = 0;
  if (changed) {
    await prisma.$transaction(async (tx) => {
      await tx.radarrInstance.update({
        where: { id: instance.id },
        data: { pathMappings: overrides.length > 0 ? overrides : [] },
      });
      // The rule sets whose movies are placed through these mappings judged
      // them on the old ones: their actions are held until detection re-checks
      // their matches, as a rule change holds them.
      const ruleSets = await tx.ruleSet.findMany({
        where: { userId: session.userId, type: "MOVIE", arrInstanceId: instance.id },
        select: { id: true, type: true, rules: true },
      });
      const affected = ruleSets.filter((rs) => judgesMoviesPerVersion(rs.type, rs.rules)).map((rs) => rs.id);
      if (affected.length > 0) {
        await tx.ruleSet.updateMany({ where: { id: { in: affected } }, data: { actionsHeldSince: new Date() } });
      }
      heldRuleSets = affected.length;
    });
  }

  return NextResponse.json({ overrides, heldRuleSets });
});
