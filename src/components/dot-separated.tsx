import { Children, type ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * Items separated by "·" that wrap without a line starting on a dot. Each item
 * carries its dot in front of it, and the whole list is shifted left by one
 * dot's width inside a clipping box, so the dot in front of the first item of
 * every line — the first item of the list included — is cut off.
 */
export function DotSeparated({ children, className }: { children: ReactNode; className?: string }) {
  // toArray already drops null, undefined and booleans.
  const items = Children.toArray(children).filter((c) => c !== "");
  return (
    <div className={cn("overflow-hidden", className)}>
      <div className="-ml-[1.25em] flex flex-wrap items-center gap-y-0.5">
        {items.map((item, i) => (
          <span
            key={i}
            className="inline-flex min-w-0 items-center before:inline-block before:w-[1.25em] before:shrink-0 before:text-center before:content-['·']"
          >
            {item}
          </span>
        ))}
      </div>
    </div>
  );
}
