import { NextRequest, NextResponse } from "next/server";
import { withSession } from "@/lib/auth/with-session";
import { prisma } from "@/lib/db";
import { sendDiscordNotification, buildMaintenanceEmbed } from "@/lib/discord/client";
import { eventBus } from "@/lib/events/event-bus";
import { validateRequest, maintenanceSchema } from "@/lib/validation";

export const GET = withSession(async (session) => {
  const settings = await prisma.appSettings.findUnique({
    where: { userId: session.userId },
    select: { maintenanceMode: true, maintenanceMessage: true, maintenanceDelay: true, discordNotifyMaintenance: true, maintenanceExcludedUsers: true },
  });

  return NextResponse.json({
    enabled: settings?.maintenanceMode ?? false,
    message: settings?.maintenanceMessage ?? "",
    delay: settings?.maintenanceDelay ?? 30,
    discordNotifyMaintenance: settings?.discordNotifyMaintenance ?? false,
    excludedUsers: settings?.maintenanceExcludedUsers ?? [],
  });
});

export const PUT = withSession(async (session, request: NextRequest) => {
  const { data, error } = await validateRequest(request, maintenanceSchema);
  if (error) return error;
  const { enabled, message, delay, discordNotifyMaintenance, excludedUsers } = data;

  // Capture the prior state so the Discord notification fires only on an
  // actual enabled↔disabled transition. This route is also called for every
  // message/delay/exclusion edit (the UI saves on each keystroke of the custom
  // message while maintenance is on), and notifying on every PUT would spam
  // the webhook with identical "maintenance enabled" embeds.
  const prior = await prisma.appSettings.findUnique({
    where: { userId: session.userId },
    select: { maintenanceMode: true },
  });

  const settings = await prisma.appSettings.upsert({
    where: { userId: session.userId },
    update: {
      maintenanceMode: enabled,
      maintenanceMessage: message,
      ...(delay !== undefined && { maintenanceDelay: delay }),
      ...(discordNotifyMaintenance !== undefined && { discordNotifyMaintenance }),
      ...(excludedUsers !== undefined && { maintenanceExcludedUsers: excludedUsers }),
    },
    create: {
      userId: session.userId,
      maintenanceMode: enabled,
      maintenanceMessage: message,
      ...(delay !== undefined && { maintenanceDelay: delay }),
      ...(discordNotifyMaintenance !== undefined && { discordNotifyMaintenance }),
      ...(excludedUsers !== undefined && { maintenanceExcludedUsers: excludedUsers }),
    },
    select: {
      maintenanceMode: true,
      maintenanceMessage: true,
      maintenanceDelay: true,
      maintenanceExcludedUsers: true,
      discordWebhookUrl: true,
      discordWebhookUsername: true,
      discordWebhookAvatarUrl: true,
      discordNotifyMaintenance: true,
    },
  });

  // Send Discord notification only when maintenance actually toggled, and only
  // if configured. A new row (prior === null) counts as a transition when
  // enabled is true.
  // A request that leaves `enabled` out keeps the current state, so it is never
  // a transition (comparing against undefined would announce one on every edit
  // made while maintenance is on).
  const stateChanged = (prior?.maintenanceMode ?? false) !== settings.maintenanceMode;

  // Tell every open tab. The banner lives in the app shell on every page, and
  // its only other update paths are a 30s poll and a same-tab window event —
  // so without this event a second tab (and any change made from elsewhere)
  // shows stale maintenance state for up to half a minute.
  if (stateChanged) {
    eventBus.emit({
      type: "settings:changed",
      userId: session.userId,
      meta: { maintenanceMode: settings.maintenanceMode },
    });
  }

  if (stateChanged && settings.discordNotifyMaintenance && settings.discordWebhookUrl) {
    sendDiscordNotification(settings.discordWebhookUrl, {
      username: settings.discordWebhookUsername || "Librariarr",
      avatar_url: settings.discordWebhookAvatarUrl || undefined,
      // The STORED message: a request may leave `message` out to keep the
      // current one (the public API's PUT documents exactly that), and the
      // request's own value would then send the notice with no message at all.
      embeds: [buildMaintenanceEmbed(settings.maintenanceMode, settings.maintenanceMessage)],
    }).catch(() => {});
  }

  return NextResponse.json({
    enabled: settings.maintenanceMode,
    message: settings.maintenanceMessage,
    delay: settings.maintenanceDelay,
    discordNotifyMaintenance: settings.discordNotifyMaintenance,
    excludedUsers: settings.maintenanceExcludedUsers,
  });
});
