"use client";

import { ExternalLink, Film, Inbox, Music, Tv, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { INTEGRATION_APP_STYLES, type IntegrationApp } from "@/lib/theme/integration-colors";

const APP_META: Record<Exclude<IntegrationApp, "tracearr">, { label: string; icon: LucideIcon }> = {
  radarr: { label: "Radarr", icon: Film },
  sonarr: { label: "Sonarr", icon: Tv },
  lidarr: { label: "Lidarr", icon: Music },
  seerr: { label: "Seerr", icon: Inbox },
};

/** One label / value pair of an integration card's fact list. */
export function IntegrationFact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="contents">
      <dt className="eyebrow self-center">{label}</dt>
      <dd className="min-w-0 truncate text-right text-sm text-foreground/90">{children}</dd>
    </div>
  );
}

/**
 * The shell every integration match on a detail page shares: the app's
 * identity tile and the instance's name, an optional status beside them, the
 * facts as label / value pairs, and an "Open in <app>" footer link.
 */
export function IntegrationCard({
  app,
  instanceName,
  href,
  status,
  children,
  footer,
}: {
  app: keyof typeof APP_META;
  instanceName: string;
  href: string | null;
  status?: React.ReactNode;
  /** The card's facts: `IntegrationFact` rows. */
  children?: React.ReactNode;
  /** Anything under the facts (tags). */
  footer?: React.ReactNode;
}) {
  const { label, icon: Icon } = APP_META[app];
  const style = INTEGRATION_APP_STYLES[app];
  return (
    <div className="flex min-w-0 flex-col overflow-hidden rounded-xl border border-white/6 bg-card shadow-[var(--shadow-card)]">
      <div className="flex items-center gap-3 px-4 pt-4">
        <div className={cn("flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border", style.tile, style.text, style.border)}>
          <Icon className="h-4.5 w-4.5" />
        </div>
        <div className="min-w-0 flex-1">
          <p className={cn("eyebrow", style.text)}>{label}</p>
          <p className="truncate text-sm font-semibold" title={instanceName}>{instanceName}</p>
        </div>
        {status && <div className="flex shrink-0 items-center gap-1.5">{status}</div>}
      </div>
      {children && (
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 px-4 pb-1 pt-4">{children}</dl>
      )}
      {footer && <div className="px-4 pt-3">{footer}</div>}
      <div className="mt-auto pt-4">
        {href ? (
          <a
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={`Open ${instanceName} in ${label}`}
            className="flex items-center justify-center gap-1.5 border-t border-white/6 px-4 py-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-white/3 hover:text-foreground"
          >
            Open in {label}
            <ExternalLink className="h-3.5 w-3.5" />
          </a>
        ) : null}
      </div>
    </div>
  );
}
