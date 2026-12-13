"use client";

import { useState, useCallback } from "react";
import Link from "next/link";
import { ArrowLeft, ExternalLink, ChevronDown } from "lucide-react";
import { cn } from "@/lib/utils";
import { FadeImage } from "@/components/fade-image";
import { posterPlaceholderFor } from "@/lib/loaded-images";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { type PlayServer, buildPlayUrl } from "@/lib/play-url";
import { SERVER_TYPE_STYLES, DEFAULT_SERVER_STYLE } from "@/lib/server-styles";

interface MediaDetailHeroProps {
  itemId: string;
  imageUrl: string;
  title: string;
  tagline?: string | null;
  subtitle?: React.ReactNode;
  badges?: React.ReactNode;
  ratings?: React.ReactNode;
  genres?: React.ReactNode;
  backHref: string;
  backLabel?: string;
  children?: React.ReactNode;
  useParentArt?: boolean;
  artUrl?: string;
  posterAspectRatio?: "2/3" | "1/1";
  playServers?: PlayServer[];
}

function getServerColors(serverType: string) {
  return (SERVER_TYPE_STYLES[serverType] ?? DEFAULT_SERVER_STYLE).rgba;
}

function PlayButton({ playServers }: { playServers: PlayServer[] }) {
  if (playServers.length === 0) return null;

  const baseClasses = cn(
    "inline-flex h-10 items-center justify-center gap-2 rounded-lg px-4 text-sm font-semibold",
    "ring-1 ring-white/10 backdrop-blur-md transition-colors duration-200 shadow-lg",
  );

  // Single link — render as a direct button (hover color via CSS vars,
  // not imperative style mutation)
  if (playServers.length === 1) {
    const server = playServers[0];
    const colors = getServerColors(server.serverType);
    return (
      <a
        href={buildPlayUrl(server)}
        target="_blank"
        rel="noopener noreferrer"
        className={cn(baseClasses, "bg-(--play-bg) hover:bg-(--play-hover)")}
        style={
          {
            "--play-bg": colors.bg,
            "--play-hover": colors.hover,
            color: colors.text,
          } as React.CSSProperties
        }
      >
        <ExternalLink className="h-4 w-4 shrink-0" />
        <span className="truncate">Open in {server.serverName}</span>
      </a>
    );
  }

  // Multiple links — dropdown
  const hasLabels = playServers.some((s) => s.label);
  const multiServer = new Set(playServers.map((s) => s.serverName)).size > 1;
  const primary = getServerColors(playServers[0].serverType);

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          className={cn(baseClasses, "bg-(--play-bg) hover:bg-(--play-hover)")}
          style={
            {
              "--play-bg": primary.bg,
              "--play-hover": primary.hover,
              color: primary.text,
            } as React.CSSProperties
          }
        >
          <ExternalLink className="h-4 w-4" />
          Open in…
          <ChevronDown className="h-3 w-3" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {playServers.map((server, i) => {
          const colors = getServerColors(server.serverType);
          let itemLabel: string;
          if (hasLabels && multiServer) {
            itemLabel = `${server.label} — ${server.serverName}`;
          } else if (hasLabels) {
            itemLabel = server.label!;
          } else {
            itemLabel = server.serverName;
          }
          return (
            <DropdownMenuItem key={`${server.serverName}-${server.label ?? i}`} asChild>
              <a
                href={buildPlayUrl(server)}
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-center gap-2"
              >
                <ExternalLink className="h-3.5 w-3.5" style={{ color: colors.text }} />
                {itemLabel}
                {!hasLabels && (
                  <span className="ml-auto text-xs text-muted-foreground">
                    {server.serverType}
                  </span>
                )}
              </a>
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function MediaDetailHero({
  itemId,
  imageUrl,
  title,
  tagline,
  subtitle,
  badges,
  ratings,
  genres,
  backHref,
  backLabel,
  children,
  useParentArt,
  artUrl: artUrlProp,
  posterAspectRatio = "2/3",
  playServers,
}: MediaDetailHeroProps) {
  const [artFailed, setArtFailed] = useState(false);
  // An item with no poster gets no empty poster-sized gap beside its title.
  const [posterFailed, setPosterFailed] = useState(false);
  const [posterSrc, setPosterSrc] = useState(imageUrl);
  if (posterSrc !== imageUrl) {
    setPosterSrc(imageUrl);
    setPosterFailed(false);
  }
  // The grid card's smaller copy of this poster, when this tab has already
  // loaded it: painted at once under the full-size one, which fades in over it.
  const posterPlaceholder = posterPlaceholderFor(imageUrl);

  const artUrl = artUrlProp ?? `/api/media/${itemId}/image?type=art`;
  const posterArtFallback = useParentArt
    ? `/api/media/${itemId}/image?type=parent`
    : imageUrl;

  const handleArtError = useCallback(() => {
    setArtFailed(true);
  }, []);

  return (
    <div className="min-h-dvh">
      <section className="relative isolate">
        {/* Backdrop: a band behind the top of the page that the scrims fade
            into the page background, so the details below sit on the page
            itself rather than on the artwork. */}
        <div
          className="absolute inset-x-0 top-0 -z-10 h-72 overflow-hidden sm:h-[26rem] lg:h-[34rem]"
          style={{
            // Fade the band itself out, so it melts into the page's own
            // atmosphere instead of ending on an edge.
            maskImage: "linear-gradient(to bottom, black 65%, transparent 100%)",
            WebkitMaskImage: "linear-gradient(to bottom, black 65%, transparent 100%)",
          }}
          aria-hidden
        >
          {artFailed ? (
            /* Blur fallback: scaled-up poster with heavy blur */
            <FadeImage
              src={posterArtFallback}
              alt=""
              aria-hidden
              className="absolute inset-0 h-full w-full object-cover"
              style={{
                filter: "blur(48px) saturate(1.3)",
                transform: "scale(1.2)",
              }}
            />
          ) : (
            <FadeImage
              src={artUrl}
              alt=""
              aria-hidden
              fetchPriority="high"
              loading="eager"
              // Settles in from a slight zoom as it fades in.
              className="absolute inset-0 h-full w-full object-cover animate-hero-settle"
              style={{ objectPosition: "center 25%" }}
              onError={handleArtError}
            />
          )}
          {/* Artwork scrims — derived from the background token so they track
              the active palette: a top shade for the back link, a fade into
              the page at the bottom and, from sm up, a side shade behind the
              title column. */}
          <div
            className="absolute inset-0"
            style={{
              background: [
                "linear-gradient(to bottom, color-mix(in oklch, var(--background) 30%, transparent) 0%, transparent 22%)",
                "linear-gradient(to bottom, transparent 55%, color-mix(in oklch, var(--background) 45%, transparent) 100%)",
              ].join(", "),
            }}
          />
          <div
            className="absolute inset-0 hidden sm:block"
            style={{
              background:
                "linear-gradient(to right, color-mix(in oklch, var(--background) 55%, transparent) 0%, color-mix(in oklch, var(--background) 15%, transparent) 40%, transparent 65%)",
            }}
          />
        </div>
        {/* A shade behind the poster and details alone, outside the band's
            fade so it holds where they sit: the chips are translucent, and
            bright, busy artwork behind them would swallow their text. The
            rest of the artwork stays as it is. */}
        <div
          className="pointer-events-none absolute inset-x-0 top-0 -z-10 h-[30rem] sm:h-[34rem] lg:h-[42rem]"
          style={{
            background:
              "radial-gradient(ellipse 70% 65% at 22% 75%, color-mix(in oklch, var(--background) 92%, transparent) 0%, color-mix(in oklch, var(--background) 82%, transparent) 35%, color-mix(in oklch, var(--background) 45%, transparent) 65%, transparent 88%)",
          }}
          aria-hidden
        />

        <div className="mx-auto w-full max-w-screen-2xl px-4 sm:px-6 lg:px-10">
          {/* Back link */}
          <div className="pt-4 sm:pt-6">
            <Link
              href={backHref}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-lg py-1.5 pl-2.5 pr-3.5 text-sm font-medium",
                "text-white/85 hover:text-white",
                "bg-black/30 hover:bg-black/45 ring-1 ring-white/10 backdrop-blur-md",
                "transition-colors duration-200",
              )}
            >
              <ArrowLeft className="h-4 w-4" />
              {backLabel || "Back"}
            </Link>
          </div>

          {/* Poster + details. The poster rises out of the backdrop; on a
              phone the details stack under it, full width. */}
          <div
            className={cn(
              "flex flex-col gap-5 pb-2 sm:flex-row sm:items-end sm:gap-8 lg:gap-10 animate-fade-in-up",
              posterFailed ? "pt-28 sm:pt-52 lg:pt-64" : "pt-16 sm:pt-24 lg:pt-28",
            )}
          >
            {!posterFailed && (
              <div
                className={cn(
                  "relative shrink-0 overflow-hidden rounded-xl transition-[translate] duration-300 ease-out motion-safe:hover:-translate-y-1",
                  posterAspectRatio === "1/1" ? "w-36 sm:w-48 lg:w-60" : "w-28 sm:w-44 lg:w-56",
                )}
                style={{
                  boxShadow:
                    "0 30px 60px -15px oklch(0 0 0 / 0.75), 0 0 0 1px oklch(1 0 0 / 0.1)",
                }}
              >
                {posterPlaceholder && (
                  // eslint-disable-next-line @next/next/no-img-element -- a cached grid variant shown under the full poster
                  <img
                    src={posterPlaceholder}
                    alt=""
                    aria-hidden
                    className="absolute inset-0 h-full w-full object-cover"
                  />
                )}
                <FadeImage
                  src={imageUrl}
                  alt={title}
                  className="relative block h-auto w-full"
                  style={{ aspectRatio: posterAspectRatio, objectFit: "cover" }}
                  onError={() => setPosterFailed(true)}
                />
              </div>
            )}

            <div className="min-w-0 flex-1 sm:pb-1">
              <h1 className="text-2xl sm:text-3xl font-bold font-display tracking-tight text-foreground text-balance">
                {title}
              </h1>

              {tagline && (
                <p className="mt-1.5 max-w-2xl text-sm font-display italic text-foreground/75 sm:text-base">
                  &ldquo;{tagline}&rdquo;
                </p>
              )}

              {subtitle && (
                <div className="mt-2 text-sm text-foreground/85">
                  {subtitle}
                </div>
              )}

              {ratings && (
                <div className="mt-3.5 flex flex-wrap items-center gap-2 [&>span]:px-2 [&>span]:py-1 [&>span]:text-[13px]">
                  {ratings}
                </div>
              )}

              {badges && (
                <div className="mt-3 flex flex-wrap items-center gap-1.5">
                  {badges}
                </div>
              )}

              {genres && (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {genres}
                </div>
              )}

              {playServers && playServers.length > 0 && (
                <div className="mt-5 flex max-w-full *:max-w-full">
                  <PlayButton playServers={playServers} />
                </div>
              )}
            </div>
          </div>
        </div>
      </section>

      {/* Content area below the hero */}
      <div className="relative z-10 mx-auto w-full max-w-screen-2xl px-4 pb-12 sm:px-6 lg:px-10">
        {children}
      </div>
    </div>
  );
}
