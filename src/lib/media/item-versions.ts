import { prisma } from "@/lib/db";
import type { MediaVersion } from "@/lib/media/versions";

/** What a version reads of its file — the same column names on an item and a stored version. */
const FILE_COLUMNS = {
  id: true, edition: true, resolution: true, videoWidth: true, videoHeight: true, videoCodec: true,
  videoProfile: true, videoBitDepth: true, videoBitrate: true, dynamicRange: true, audioCodec: true,
  audioProfile: true, audioChannels: true, container: true, fileSize: true, filePath: true, duration: true,
} as const;

type FileRow = Omit<
  MediaVersion,
  "mediaItemId" | "serverId" | "serverName" | "serverType" | "libraryTitle" | "isMain" | "name" | "fileSize"
> & { fileSize: bigint | null };

/** An item with its stored versions and where it lives. */
export interface VersionCopy extends FileRow {
  versionCount: number | null;
  versions: Array<FileRow & { name: string | null; position: number }>;
  library: { title: string; mediaServer: { id: string; name: string; type: string } | null };
}

/** The other copies of a title, by item id (the caller has checked they are the user's). */
export async function loadVersionCopies(ids: string[]): Promise<VersionCopy[]> {
  if (ids.length === 0) return [];
  const rows = await prisma.mediaItem.findMany({
    where: { id: { in: ids } },
    select: {
      ...FILE_COLUMNS,
      versionCount: true,
      versions: { select: { ...FILE_COLUMNS, name: true, position: true } },
      library: { select: { title: true, mediaServer: { select: { id: true, name: true, type: true } } } },
    },
  });
  const byId = new Map(rows.map((row) => [row.id, row]));
  return ids.flatMap((id) => byId.get(id) ?? []);
}

/**
 * Every version of a title, in the order its copies are given: an item's
 * stored set, else its own columns as its one version. A copy the server
 * reports no file for has none.
 */
export function listVersions(copies: readonly VersionCopy[]): MediaVersion[] {
  return copies.flatMap((copy) => {
    const server = copy.library.mediaServer;
    if (!server || copy.versionCount === 0) return [];
    const files: Array<FileRow & { name: string | null }> =
      copy.versions.length > 0
        ? [...copy.versions].sort((a, b) => a.position - b.position)
        : [{ ...copy, name: null }];
    return files.map((file, i) => ({
      id: file.id,
      mediaItemId: copy.id,
      serverId: server.id,
      serverName: server.name,
      serverType: server.type,
      libraryTitle: copy.library.title,
      isMain: i === 0,
      edition: file.edition,
      name: file.name,
      resolution: file.resolution,
      videoWidth: file.videoWidth,
      videoHeight: file.videoHeight,
      videoCodec: file.videoCodec,
      videoProfile: file.videoProfile,
      videoBitDepth: file.videoBitDepth,
      videoBitrate: file.videoBitrate,
      dynamicRange: file.dynamicRange,
      audioCodec: file.audioCodec,
      audioProfile: file.audioProfile,
      audioChannels: file.audioChannels,
      container: file.container,
      fileSize: file.fileSize?.toString() ?? null,
      filePath: file.filePath,
      duration: file.duration,
    }));
  });
}
