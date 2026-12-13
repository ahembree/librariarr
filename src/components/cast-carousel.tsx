"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Users } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  Carousel,
  CarouselContent,
  CarouselItem,
  CarouselNext,
  CarouselPrevious,
  type CarouselApi,
} from "@/components/ui/carousel";
import { FadeImage } from "@/components/fade-image";
import { SectionHeading } from "@/components/media-detail-parts";

export interface CastMember {
  /** Stable within the list. */
  key: string;
  name: string;
  /** The part played. */
  character?: string | null;
  /** The app's own image proxy URL, or null for none (the initial shows). */
  imageUrl?: string | null;
  /** Where the card goes: the person's page. A member without one is not a link. */
  href?: string | null;
}

function CastCard({ member }: { member: CastMember }) {
  const body = (
    <>
      <div className="relative aspect-[3/4] overflow-hidden rounded-xl bg-muted ring-1 ring-white/6 transition-shadow duration-200 group-hover/actor:ring-white/20">
        {member.imageUrl ? (
          <FadeImage
            src={member.imageUrl}
            alt={member.name}
            className="h-full w-full object-cover transition-transform duration-300 group-hover/actor:scale-105"
            loading="lazy"
            onError={(e) => {
              (e.target as HTMLImageElement).style.display = "none";
            }}
          />
        ) : (
          <div className="flex h-full w-full items-center justify-center font-display text-2xl font-semibold text-muted-foreground">
            {member.name.charAt(0).toUpperCase()}
          </div>
        )}
      </div>
      <div className="mt-2 min-w-0 px-0.5">
        <p className={cn("truncate text-[13px] font-semibold leading-tight", member.href && "group-hover/actor:text-primary")}>{member.name}</p>
        <p className="mt-0.5 truncate text-xs text-muted-foreground">{member.character || " "}</p>
      </div>
    </>
  );
  if (!member.href) return <div className="group/actor">{body}</div>;
  return (
    <Link
      href={member.href}
      // The carousel drags; a link's own drag (the URL as a ghost) fights it.
      draggable={false}
      aria-label={member.character ? `${member.name} as ${member.character}: everything they appear in` : `${member.name}: everything they appear in`}
      className="group/actor block rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
    >
      {body}
    </Link>
  );
}

/**
 * A row of cast cards that scrolls sideways. Each card with an `href` opens
 * the person's page. The arrows show, and the right edge fades, only while
 * there is more of the row to see.
 */
export function CastCarousel({
  members,
  compact = false,
  title = "Cast",
  className,
}: {
  members: readonly CastMember[];
  /** The side panel's form: smaller cards, an eyebrow heading. */
  compact?: boolean;
  title?: string;
  className?: string;
}) {
  const [api, setApi] = useState<CarouselApi>();
  const [scroll, setScroll] = useState({ prev: false, next: false });
  useEffect(() => {
    if (!api) return;
    const update = () => {
      setScroll((was) => {
        const prev = api.canScrollPrev();
        const next = api.canScrollNext();
        return was.prev === prev && was.next === next ? was : { prev, next };
      });
    };
    api.on("init", update).on("reInit", update).on("select", update).on("scroll", update).on("settle", update);
    // The first reading, a frame after mount (the carousel measures first).
    const frame = requestAnimationFrame(update);
    return () => {
      cancelAnimationFrame(frame);
      api.off("init", update).off("reInit", update).off("select", update).off("scroll", update).off("settle", update);
    };
  }, [api]);

  if (members.length === 0) return null;

  // Always mounted so they can fade: hidden (and both disabled, so out of the
  // tab order) when it all fits. They render inside the carousel, whose
  // context they read.
  const arrows = (
    <div
      className={cn(
        "ml-auto flex items-center gap-1.5 transition-opacity duration-200",
        scroll.prev || scroll.next ? "opacity-100" : "pointer-events-none opacity-0",
      )}
      aria-hidden={!(scroll.prev || scroll.next)}
    >
      <CarouselPrevious className="static size-8 translate-y-0 rounded-lg" />
      <CarouselNext className="static size-8 translate-y-0 rounded-lg" />
    </div>
  );

  return (
    <section className={className}>
      {/* The arrows sit by the heading, always visible: the row runs
          past its column's edge, and they say there is more. */}
      <Carousel opts={{ align: "start", dragFree: true }} setApi={setApi} className="w-full">
        {compact ? (
          <div className="mb-3 flex items-center gap-2">
            <h3 className="eyebrow flex items-center gap-1.5">
              <Users className="h-3.5 w-3.5" />
              {title}
            </h3>
            <span className="font-mono text-xs text-muted-foreground tabular-nums">{members.length}</span>
            {arrows}
          </div>
        ) : (
          // Headed like every other detail-page section.
          <SectionHeading title={title} count={members.length}>
            {arrows}
          </SectionHeading>
        )}
        {/* A fade at the right edge: the row scrolls, and a card
            cut by the edge reads as more to come. */}
        <div className="edge-fade-x" data-fade={scroll.next ? "on" : "off"}>
          <CarouselContent className="-ml-3 stagger-children">
            {members.map((member) => (
              <CarouselItem
                key={member.key}
                className={compact ? "basis-20 pl-3" : "basis-[7.5rem] sm:basis-32 @5xl:basis-36 pl-3"}
              >
                <CastCard member={member} />
              </CarouselItem>
            ))}
          </CarouselContent>
        </div>
      </Carousel>
    </section>
  );
}
