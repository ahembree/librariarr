import { NextRequest, NextResponse } from "next/server";
import { withSession } from "@/lib/auth/with-session";
import { prisma } from "@/lib/db";
import { validateRequest, transcodeManagerSchema } from "@/lib/validation";

const DEFAULT_CRITERIA = {
  anyTranscoding: false,
  videoTranscoding: false,
  audioTranscoding: false,
  fourKTranscoding: false,
  remoteTranscoding: false,
};

/** Stored criteria over the defaults, so every switch has a value (a row may hold a partial object). */
function withDefaultCriteria(stored: unknown): Record<string, boolean> {
  return stored && typeof stored === "object" && !Array.isArray(stored)
    ? { ...DEFAULT_CRITERIA, ...(stored as Record<string, boolean>) }
    : DEFAULT_CRITERIA;
}

export const GET = withSession(async (session) => {
  const settings = await prisma.appSettings.findUnique({
    where: { userId: session.userId },
    select: {
      transcodeManagerEnabled: true,
      transcodeManagerMessage: true,
      transcodeManagerDelay: true,
      transcodeManagerCriteria: true,
      transcodeManagerExcludedUsers: true,
      transcodeManagerExemptHardware: true,
    },
  });

  return NextResponse.json({
    enabled: settings?.transcodeManagerEnabled ?? false,
    message: settings?.transcodeManagerMessage ?? "",
    delay: settings?.transcodeManagerDelay ?? 30,
    criteria: withDefaultCriteria(settings?.transcodeManagerCriteria),
    excludedUsers: settings?.transcodeManagerExcludedUsers ?? [],
    exemptHardware: settings?.transcodeManagerExemptHardware ?? false,
  });
});

export const PUT = withSession(async (session, request: NextRequest) => {
  const { data, error } = await validateRequest(request, transcodeManagerSchema);
  if (error) return error;
  const { enabled, message, delay, criteria, excludedUsers, exemptHardware } = data;

  const settings = await prisma.appSettings.upsert({
    where: { userId: session.userId },
    update: {
      transcodeManagerEnabled: enabled,
      transcodeManagerMessage: message,
      ...(delay !== undefined && { transcodeManagerDelay: delay }),
      ...(criteria !== undefined && { transcodeManagerCriteria: criteria }),
      ...(excludedUsers !== undefined && { transcodeManagerExcludedUsers: excludedUsers }),
      ...(exemptHardware !== undefined && { transcodeManagerExemptHardware: exemptHardware }),
    },
    create: {
      userId: session.userId,
      transcodeManagerEnabled: enabled,
      transcodeManagerMessage: message,
      transcodeManagerDelay: delay ?? 30,
      transcodeManagerCriteria: criteria ?? DEFAULT_CRITERIA,
      ...(excludedUsers !== undefined && { transcodeManagerExcludedUsers: excludedUsers }),
      ...(exemptHardware !== undefined && { transcodeManagerExemptHardware: exemptHardware }),
    },
    select: {
      transcodeManagerEnabled: true,
      transcodeManagerMessage: true,
      transcodeManagerDelay: true,
      transcodeManagerCriteria: true,
      transcodeManagerExcludedUsers: true,
      transcodeManagerExemptHardware: true,
    },
  });

  return NextResponse.json({
    enabled: settings.transcodeManagerEnabled,
    message: settings.transcodeManagerMessage,
    delay: settings.transcodeManagerDelay,
    criteria: withDefaultCriteria(settings.transcodeManagerCriteria),
    excludedUsers: settings.transcodeManagerExcludedUsers,
    exemptHardware: settings.transcodeManagerExemptHardware,
  });
});
