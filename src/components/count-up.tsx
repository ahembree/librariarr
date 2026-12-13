"use client";

import { useEffect, useRef, useState } from "react";

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
}

/**
 * A figure that counts up to `value` when it first shows (and eases to a new
 * value when it changes), drawn through `format`. Screen readers get the final
 * figure only; with reduced motion the figure is shown as it is.
 *
 * ```tsx
 * <CountUp value={plays} format={(n) => String(Math.round(n))} />
 * ```
 */
export function CountUp({
  value,
  format,
  durationMs = 800,
}: {
  value: number;
  format: (n: number) => string;
  durationMs?: number;
}) {
  const [initial] = useState(() => (prefersReducedMotion() ? value : 0));
  const [display, setDisplay] = useState(initial);
  const shownRef = useRef(initial);

  useEffect(() => {
    const from = shownRef.current;
    if (from === value) return;
    let frame = 0;
    if (prefersReducedMotion()) {
      frame = requestAnimationFrame(() => {
        shownRef.current = value;
        setDisplay(value);
      });
      return () => cancelAnimationFrame(frame);
    }
    const start = performance.now();
    const step = (now: number) => {
      const t = Math.min(1, (now - start) / durationMs);
      const eased = 1 - Math.pow(1 - t, 3);
      const next = t === 1 ? value : from + (value - from) * eased;
      shownRef.current = next;
      setDisplay(next);
      if (t < 1) frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [value, durationMs]);

  return (
    <>
      <span aria-hidden>{format(display)}</span>
      <span className="sr-only">{format(value)}</span>
    </>
  );
}

/**
 * A formatted figure ("57.74 GB", "3") as the number to count to and a
 * formatter that keeps its decimals and unit, so the count runs within the
 * final unit instead of stepping through B, KB, MB…; `null` when the text
 * does not start with a number.
 */
export function countUpParts(text: string): { value: number; format: (n: number) => string } | null {
  const match = /^(\d+(?:\.(\d+))?)(.*)$/.exec(text);
  if (!match) return null;
  const decimals = match[2]?.length ?? 0;
  const suffix = match[3];
  return { value: Number(match[1]), format: (n) => n.toFixed(decimals) + suffix };
}
