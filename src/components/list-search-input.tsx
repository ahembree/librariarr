"use client";

import { Search, X } from "lucide-react";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

/** A search box with a clear button, for filtering a list on the page. */
export function ListSearchInput({
  value,
  onChange,
  placeholder,
  label,
  size = "default",
  className,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  /** The input's accessible name. */
  label: string;
  /** "sm": the compact box for a card header or a dialog toolbar. */
  size?: "default" | "sm";
  className?: string;
}) {
  const sm = size === "sm";
  return (
    <div className={cn("relative w-full sm:w-72", className)}>
      <Search
        className={cn(
          "pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground",
          sm ? "h-3.5 w-3.5" : "h-4 w-4",
        )}
      />
      <Input
        type="search"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape" && value) {
            // Clears the box only. The open detail panel closes on Escape
            // through a listener on `document`, the node React itself listens
            // on (the App Router hydrates the document), so stopping the
            // event's propagation is not enough: no other listener there runs.
            e.preventDefault();
            e.stopPropagation();
            e.nativeEvent.stopImmediatePropagation();
            onChange("");
          }
        }}
        placeholder={placeholder}
        aria-label={label}
        className={cn(
          "[&::-webkit-search-cancel-button]:hidden",
          sm ? "h-8 pl-7 pr-7 text-xs" : "h-9 pl-8 pr-8",
        )}
      />
      {value && (
        <button
          type="button"
          aria-label="Clear search"
          onClick={() => onChange("")}
          className={cn(
            "absolute top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:text-foreground",
            sm ? "right-1.5" : "right-2",
          )}
        >
          <X className={sm ? "h-3 w-3" : "h-3.5 w-3.5"} />
        </button>
      )}
    </div>
  );
}
