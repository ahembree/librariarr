"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import type { CardEntry } from "@/lib/dashboard/card-registry";
import { resolveUserPageCards, type UserPageLayout } from "@/lib/user-page/card-registry";

export const USER_PAGE_LAYOUT_URL = "/api/settings/user-page-layout";

interface Saved {
  layout: unknown;
  revision: number | null;
}

/** The saved layout and its revision, or null when it could not be read. */
async function readLayout(): Promise<Saved | null> {
  try {
    const res = await fetch(USER_PAGE_LAYOUT_URL);
    if (!res.ok) return null;
    const body = (await res.json()) as { layout?: unknown; revision?: unknown };
    return { layout: body.layout ?? null, revision: typeof body.revision === "number" ? body.revision : null };
  } catch {
    return null;
  }
}

/**
 * The media-server user page's card layout: one layout, saved for the admin
 * and drawn on every user's page (`AppSettings.userPageLayout`).
 *
 * Read once per page visit — a re-read could land a GET issued before an
 * in-flight save and revert the edit. Every edit shows at once and is saved
 * in order, each against the revision the previous save answered; a save
 * another tab has moved past (409) loads the newer layout instead, and the
 * edits queued behind it are dropped.
 */
export function useUserPageLayout(): {
  cards: CardEntry[];
  /** The saved layout has been answered (or failed: the default is drawn). */
  settled: boolean;
  update: (cards: CardEntry[]) => void;
} {
  const [saved, setSaved] = useState<unknown>(null);
  const [settled, setSettled] = useState(false);
  const revision = useRef<number | null>(null);
  // Saves run one at a time.
  const queue = useRef<Promise<void>>(Promise.resolve());
  // Bumped by each local edit, so a read that crossed one is not applied over it.
  const edits = useRef(0);
  // Edits up to this one are dropped unsaved: a save before them was refused.
  const dropThrough = useRef(0);

  const apply = useCallback((answer: Saved | null, atEdit: number) => {
    if (answer) {
      revision.current = answer.revision;
      if (edits.current === atEdit) setSaved(answer.layout);
    }
    // Unread, the default is drawn and a save goes out unconditionally.
    setSettled(true);
  }, []);

  useEffect(() => {
    let live = true;
    const atEdit = edits.current;
    void readLayout().then((answer) => {
      if (live) apply(answer, atEdit);
    });
    return () => {
      live = false;
    };
  }, [apply]);

  const cards = useMemo(() => resolveUserPageCards(saved), [saved]);

  const update = useCallback(
    (next: CardEntry[]) => {
      const layout: UserPageLayout = { cards: next };
      edits.current += 1;
      const edit = edits.current;
      setSaved(layout);
      queue.current = queue.current.then(async () => {
        if (edit <= dropThrough.current) return;
        try {
          const res = await fetch(USER_PAGE_LAYOUT_URL, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(revision.current === null ? { layout } : { layout, revision: revision.current }),
          });
          if (res.status === 409) {
            toast.error("The user page layout was changed in another tab or on another device. The current one has been loaded; make the change again.");
            dropThrough.current = edits.current;
            edits.current += 1;
            const atEdit = edits.current;
            apply(await readLayout(), atEdit);
            return;
          }
          if (!res.ok) {
            toast.error("Failed to save the user page layout");
            return;
          }
          const body = (await res.json()) as { revision?: unknown };
          if (typeof body.revision === "number") revision.current = body.revision;
        } catch {
          toast.error("Failed to save the user page layout");
        }
      });
    },
    [apply],
  );

  return { cards, settled, update };
}
