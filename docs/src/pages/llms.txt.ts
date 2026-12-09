/**
 * /llms.txt (https://llmstxt.org): a plain Markdown index of every docs page,
 * with its description, for language models and agents reading the site. The
 * landing page advertises it with <link rel="alternate">. Built from the docs
 * collection, so a new page appears here without a second list to keep.
 */
import type { APIRoute } from "astro";
import { getCollection } from "astro:content";

const SITE = "https://librariarr.dev";

// Sections in sidebar order; anything else lands under "Other".
const SECTIONS: [string, string][] = [
  ["getting-started", "Getting Started"],
  ["features", "Features"],
  ["guides", "Guides"],
  ["integrations", "Integrations"],
  ["advanced", "Advanced"],
  ["development", "Development"],
];

export const GET: APIRoute = async () => {
  const pages = (await getCollection("docs"))
    .filter((page) => !page.data.draft)
    .sort((a, b) => a.id.localeCompare(b.id));

  const sectionOf = (id: string) => id.split("/")[1] ?? "";
  const line = (page: (typeof pages)[number]) =>
    `- [${page.data.title}](${SITE}/${page.id}/)${page.data.description ? `: ${page.data.description}` : ""}`;

  const known = new Set(SECTIONS.map(([key]) => key));
  const blocks = SECTIONS.map(([key, label]) => {
    const items = pages.filter((p) => sectionOf(p.id) === key);
    return items.length ? `## ${label}\n\n${items.map(line).join("\n")}` : "";
  });
  const other = pages.filter((p) => !known.has(sectionOf(p.id)));
  if (other.length) blocks.push(`## Other\n\n${other.map(line).join("\n")}`);

  const body = [
    "# Librariarr",
    "",
    "> Self-hosted media library management for Plex, Jellyfin, and Emby: library browsing and filtering, lifecycle rules that act through Sonarr, Radarr, and Lidarr, a stream manager, and a scoped public API.",
    "",
    `Install with Docker Compose: ${SITE}/docs/getting-started/installation/`,
    "",
    ...blocks.filter(Boolean).flatMap((b) => [b, ""]),
  ].join("\n");

  return new Response(body, {
    headers: { "Content-Type": "text/markdown; charset=utf-8" },
  });
};
