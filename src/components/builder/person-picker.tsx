"use client";

import { useEffect, useRef, useState } from "react";
import { Check, ChevronDown, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";

/** One person the picker offers (`GET /api/people?search=`). */
export interface PersonOption {
  id: string;
  name: string;
  /** The identity keys a rule stores for this person. */
  keys: string[];
  creditCount: number;
  /** A few titles they are credited on, to tell namesakes apart. */
  knownFor: string[];
}

/** How long typing rests before the people are searched for. */
const SEARCH_DEBOUNCE_MS = 250;

/** Whether the rule's stored keys name this option (any key in common). */
export function isSelectedPerson(option: Pick<PersonOption, "keys">, keys: readonly string[]): boolean {
  return keys.length > 0 && option.keys.some((key) => keys.includes(key));
}

/** A line telling two people with one name apart: their credits and a few titles. */
export function personOptionDetail(option: Pick<PersonOption, "creditCount" | "knownFor">): string {
  const credits = `${option.creditCount.toLocaleString("en-US")} ${option.creditCount === 1 ? "credit" : "credits"}`;
  return option.knownFor.length > 0 ? `${credits} · ${option.knownFor.join(", ")}` : credits;
}

/**
 * Searchable picker of ONE person for a people criterion (Cast, Director,
 * Writer, Series Cast). A person is picked from the library, never typed: the
 * rule stores their identity keys, and two people who share a name are two
 * entries, told apart by what they are credited on.
 */
export function PersonPicker({
  name,
  keys,
  onChange,
}: {
  /** The picked person's name (`rule.value`), "" for none. */
  name: string;
  /** The picked person's identity keys (`rule.person.keys`). */
  keys: readonly string[];
  onChange: (person: { name: string; keys: string[] }) => void;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [options, setOptions] = useState<PersonOption[]>([]);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const request = useRef(0);

  useEffect(() => {
    if (!open) return;
    const term = search.trim();
    const token = ++request.current;
    if (!term) {
      // Nothing typed: nothing to list (the library's people are too many).
      const reset = setTimeout(() => {
        if (token !== request.current) return;
        setOptions([]);
        setLoading(false);
        setFailed(false);
      }, 0);
      return () => clearTimeout(reset);
    }
    const timer = setTimeout(async () => {
      if (token !== request.current) return;
      setLoading(true);
      try {
        const res = await fetch(`/api/people?search=${encodeURIComponent(term)}`);
        const body = res.ok ? ((await res.json()) as { items?: PersonOption[] }) : null;
        if (token !== request.current) return;
        setOptions(body?.items ?? []);
        setFailed(!body);
      } catch {
        if (token !== request.current) return;
        setOptions([]);
        setFailed(true);
      } finally {
        if (token === request.current) setLoading(false);
      }
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [open, search]);

  // A rule that names someone the stored keys no longer cover still shows the
  // name; without keys it names nobody, and the trigger says so.
  const label = name && keys.length > 0 ? name : "";

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setSearch("");
      }}
    >
      <PopoverTrigger asChild>
        <Button
          variant="outline"
          role="combobox"
          aria-expanded={open}
          aria-label="Person"
          className="min-w-28 flex-1 justify-between font-normal h-9 px-3"
        >
          <span className={`truncate ${label ? "" : "text-muted-foreground"}`}>{label || "Select person..."}</span>
          <ChevronDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-80 max-w-[90vw] p-0" align="start">
        <Command shouldFilter={false}>
          <CommandInput placeholder="Search people by name..." value={search} onValueChange={setSearch} />
          <CommandList className="max-h-72">
            {loading && options.length === 0 ? (
              <div className="flex items-center justify-center gap-2 py-6 text-sm text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" />
                Searching...
              </div>
            ) : (
              <CommandEmpty>
                {failed
                  ? "People could not be loaded."
                  : search.trim()
                    ? "Nobody by that name is credited in your libraries."
                    : "Type a name to search."}
              </CommandEmpty>
            )}
            {options.length > 0 && (
              <CommandGroup>
                {options.map((option) => (
                  <CommandItem
                    key={option.id}
                    value={option.id}
                    onSelect={() => {
                      onChange({ name: option.name, keys: option.keys });
                      setOpen(false);
                      setSearch("");
                    }}
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block truncate">{option.name}</span>
                      <span className="block truncate text-xs text-muted-foreground">{personOptionDetail(option)}</span>
                    </span>
                    {isSelectedPerson(option, keys) && <Check className="ml-auto h-3.5 w-3.5 shrink-0 text-primary" />}
                  </CommandItem>
                ))}
              </CommandGroup>
            )}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
