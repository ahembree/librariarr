"use client";

import { useState } from "react";
import { avatarColor, avatarInitial } from "@/lib/avatar";
import { cn } from "@/lib/utils";

const SIZES = {
  sm: "h-5 w-5 text-[10px]",
  md: "h-7 w-7 text-xs",
  lg: "h-9 w-9 text-sm",
} as const;

/**
 * A user's picture, or their initial in a circle coloured by their name when
 * there is none or it fails to load. Decorative: the name is always written
 * beside it. `src` must be one of the app's own routes (the page CSP allows no
 * third-party images) — e.g. `seerrAvatarUrl`.
 */
export function UserAvatar({
  name,
  src,
  size = "md",
  className,
}: {
  name: string;
  src?: string | null;
  size?: keyof typeof SIZES;
  className?: string;
}) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const showImage = !!src && failedSrc !== src;
  return (
    <span
      className={cn(
        "relative inline-flex items-center justify-center overflow-hidden rounded-full font-semibold shrink-0 ring-1",
        SIZES[size],
        avatarColor(name),
        className,
      )}
      aria-hidden
    >
      {avatarInitial(name)}
      {showImage && (
        // eslint-disable-next-line @next/next/no-img-element -- a tiny same-origin WebP; next/image adds nothing here
        <img
          src={src}
          alt=""
          loading="lazy"
          decoding="async"
          className="absolute inset-0 h-full w-full object-cover"
          onError={() => setFailedSrc(src)}
        />
      )}
    </span>
  );
}

/** The app's proxied copy of a Seerr requester's avatar (`/api/seerr/users/[userKey]/avatar`). */
export function seerrAvatarUrl(userKey: string, avatar: string | null | undefined): string | null {
  return avatar ? `/api/seerr/users/${encodeURIComponent(userKey)}/avatar` : null;
}
