import { defineConfig } from "astro/config";
import starlight from "@astrojs/starlight";
import sitemap from "@astrojs/sitemap";
import { lastmodFromGit } from "./sitemap-lastmod.mjs";

export default defineConfig({
  site: "https://librariarr.dev",
  // Astro 6 stopped applying GFM to MDX unless set explicitly — without
  // this, every table in the docs renders as raw pipe text.
  markdown: { gfm: true },
  integrations: [
    // The sitemap, with each URL's <lastmod> from git. Starlight adds its own
    // plain @astrojs/sitemap only when the config has none, so this replaces
    // it (the site is single-language, so Starlight's would add no i18n).
    sitemap({ serialize: lastmodFromGit() }),
    starlight({
      title: "Librariarr",
      logo: {
        src: "./src/assets/logo.svg",
      },
      favicon: "/favicon.svg",
      description:
        "Media library management for Plex, Jellyfin, and Emby servers",
      // "Last updated" dates under every page, read from git history. The
      // deploy workflow checks out with fetch-depth 0 for this: on a shallow
      // clone every page would carry the date of the one commit fetched.
      lastUpdated: true,
      // Per-page <title>/og:title (from `seoTitle` frontmatter), per-page
      // social image and BreadcrumbList + TechArticle structured data.
      routeMiddleware: "./src/route-data.ts",
      social: [
        {
          icon: "github",
          label: "GitHub",
          href: "https://github.com/ahembree/librariarr",
        },
      ],
      head: [
        // The app is dark-only; pin the docs to dark to match. Runs before
        // paint so there's no light-mode flash, and overrides any previously
        // saved theme choice. The theme select is hidden in custom.css.
        {
          tag: "script",
          content:
            'localStorage.setItem("starlight-theme","dark");document.documentElement.dataset.theme="dark";',
        },
        // Starlight emits the canonical URL, og:title/type/url/locale/
        // description/site_name, the meta description and twitter:card
        // itself (src/utils/head.ts); these add the share image and what a
        // crawler needs to use it.
        {
          tag: "meta",
          attrs: {
            name: "robots",
            content: "index, follow, max-image-preview:large",
          },
        },
        { tag: "meta", attrs: { name: "theme-color", content: "#0c0d10" } },
        {
          tag: "link",
          attrs: { rel: "apple-touch-icon", href: "/apple-touch-icon.png" },
        },
        {
          tag: "meta",
          attrs: {
            property: "og:image",
            content: "https://librariarr.dev/librariarr_hero.png",
          },
        },
        {
          tag: "meta",
          attrs: { property: "og:image:type", content: "image/png" },
        },
        {
          tag: "meta",
          attrs: { property: "og:image:width", content: "1200" },
        },
        {
          tag: "meta",
          attrs: { property: "og:image:height", content: "630" },
        },
        {
          tag: "meta",
          attrs: {
            property: "og:image:alt",
            content:
              "Librariarr — media library management for Plex, Jellyfin, and Emby",
          },
        },
        {
          tag: "meta",
          attrs: {
            name: "twitter:card",
            content: "summary_large_image",
          },
        },
        {
          tag: "meta",
          attrs: {
            name: "twitter:image",
            content: "https://librariarr.dev/librariarr_hero.png",
          },
        },
        {
          tag: "meta",
          attrs: {
            name: "twitter:image:alt",
            content:
              "Librariarr — media library management for Plex, Jellyfin, and Emby",
          },
        },
      ],
      customCss: ["./src/styles/custom.css"],
      sidebar: [
        {
          label: "Getting Started",
          items: [
            {
              label: "Installation",
              slug: "docs/getting-started/installation",
            },
            {
              label: "Unraid Installation",
              slug: "docs/getting-started/unraid",
            },
            {
              label: "Configuration",
              slug: "docs/getting-started/configuration",
            },
            {
              label: "Connecting a Server",
              slug: "docs/getting-started/connecting-a-server",
            },
          ],
        },
        {
          label: "Guides",
          items: [
            {
              label: "Delete Unwatched Media",
              slug: "docs/guides/delete-unwatched-media",
            },
            {
              label: "Leaving Soon Shelf",
              slug: "docs/guides/leaving-soon-collection",
            },
            {
              label: "Seerr Request Cleanup",
              slug: "docs/guides/seerr-request-cleanup",
            },
            {
              label: "Replace Low-Quality Files",
              slug: "docs/guides/replace-low-quality-files",
            },
            {
              label: "Ended Shows",
              slug: "docs/guides/ended-shows",
            },
            {
              label: "Rule Set Library",
              slug: "docs/guides/rule-set-library",
            },
          ],
        },
        {
          label: "Features",
          items: [
            { label: "Dashboard", slug: "docs/features/dashboard" },
            { label: "Library Browsing", slug: "docs/features/library" },
            { label: "Query Builder", slug: "docs/features/query" },
            {
              label: "Lifecycle Rules",
              slug: "docs/features/lifecycle-rules",
            },
            {
              label: "Deletion Safety",
              slug: "docs/features/deletion-safety",
            },
            {
              label: "Stream Manager",
              slug: "docs/features/stream-manager",
            },
            {
              label: "Real-Time Sync",
              slug: "docs/features/real-time-sync",
            },
            {
              label: "Preroll Manager",
              slug: "docs/features/preroll-manager",
            },
            {
              label: "TRaSH Guide Sync",
              slug: "docs/features/trash-guide-sync",
            },
            {
              label: "Backup & Restore",
              slug: "docs/features/backup-restore",
            },
            { label: "AI Analysis", slug: "docs/features/ai-analysis" },
            { label: "Notifications", slug: "docs/features/notifications" },
            { label: "System Logs", slug: "docs/features/system-logs" },
          ],
        },
        {
          label: "Integrations",
          items: [
            { label: "Plex", slug: "docs/integrations/plex" },
            {
              label: "Jellyfin & Emby",
              slug: "docs/integrations/jellyfin-emby",
            },
            { label: "Sonarr", slug: "docs/integrations/sonarr" },
            { label: "Radarr", slug: "docs/integrations/radarr" },
            { label: "Lidarr", slug: "docs/integrations/lidarr" },
            { label: "Seerr", slug: "docs/integrations/seerr" },
            { label: "Tracearr", slug: "docs/integrations/tracearr" },
          ],
        },
        {
          label: "Advanced",
          items: [
            { label: "Development", slug: "docs/advanced/development" },
            {
              label: "Security Hardening",
              slug: "docs/advanced/security-hardening",
            },
            {
              label: "SSO Authentication",
              slug: "docs/advanced/sso",
            },
            {
              label: "API & API Keys",
              slug: "docs/advanced/api",
            },
            {
              label: "API Reference",
              slug: "docs/advanced/api-reference",
            },
            {
              label: "Style Guide",
              slug: "docs/development/style-guide",
            },
          ],
        },
        {
          label: "Disclaimer",
          slug: "docs/disclaimer",
        },
      ],
    }),
  ],
});
