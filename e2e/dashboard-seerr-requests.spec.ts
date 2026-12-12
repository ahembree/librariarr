import { test, expect, type Page } from "@playwright/test";
import { storeDashboardLayout } from "./seed";
import { openDashboardInBrowser } from "./dashboard-nav";

/**
 * The Seerr Requests card and the per-user drill-down: user search, the Top N
 * select and list/table toggle (saved with the layout), and the dialog's
 * filters, sort and Open in Seerr links. Every Seerr route is stubbed — no
 * instance runs in the e2e stack — and the layout holding the card is stored
 * for each test and restored after it.
 */

const isPath = (path: string) => (url: URL) => url.pathname === path;

const NAMES = ["alice", "bob", "carol", "dave", "erin", "frank", "grace", "heidi"];

function users() {
  return NAMES.map((name, i) => {
    const movies = 16 - i * 2;
    const series = 2;
    return {
      userKey: `u${i}`,
      seerrUsername: name,
      plexUsername: name,
      avatar: null,
      requestCount: movies + series,
      movieCount: movies,
      seriesCount: series,
      distinctSeriesCount: series,
      moviesWatched: Math.floor(movies / 2),
      seriesWithAnyEpisodeWatched: 1,
      episodesWatched: 5,
      episodesAvailable: 10,
      correlatable: true,
    };
  });
}

function requestStats() {
  const list = users();
  const sum = (k: "requestCount" | "movieCount" | "seriesCount" | "moviesWatched" | "episodesWatched" | "episodesAvailable") =>
    list.reduce((a, u) => a + u[k], 0);
  return {
    configured: true,
    users: list,
    totals: {
      requestCount: sum("requestCount"),
      movieCount: sum("movieCount"),
      seriesCount: sum("seriesCount"),
      moviesWatched: sum("moviesWatched"),
      episodesWatched: sum("episodesWatched"),
      episodesAvailable: sum("episodesAvailable"),
    },
  };
}

function request(i: number, title: string, opts: { type?: "movie" | "tv"; status?: number; daysAgo: number; tmdbId: number | null }) {
  const type = opts.type ?? "movie";
  return {
    seerrId: i,
    seerrInstanceId: "seerr-1",
    type,
    status: opts.status ?? 2,
    mediaStatus: 5,
    is4k: false,
    createdAt: new Date(Date.now() - opts.daysAgo * 86_400_000).toISOString(),
    tmdbId: opts.tmdbId,
    tvdbId: type === "tv" ? 500 + i : null,
    title,
    year: 2020,
    posterUrl: null,
    seerrUrl: opts.tmdbId ? `https://requests.example.com/${type}/${opts.tmdbId}` : null,
    mediaItem: null,
    seriesKey: type === "tv" ? `tvdb:${500 + i}` : null,
    watch: { correlatable: true, watched: false, episodesWatched: 0, episodesAvailable: type === "tv" ? 10 : 0 },
  };
}

const ALICE_REQUESTS = [
  request(1, "Movie B", { daysAgo: 1, tmdbId: 101 }),
  request(2, "Movie A", { daysAgo: 5, tmdbId: 102 }),
  request(3, "Show C", { type: "tv", daysAgo: 3, tmdbId: 103 }),
  request(4, "Movie D", { status: 3, daysAgo: 9, tmdbId: null }),
];

let restoreLayout: (() => Promise<void>) | undefined;

test.afterEach(async () => {
  await restoreLayout?.();
  restoreLayout = undefined;
});

async function openCard(page: Page) {
  restoreLayout = await storeDashboardLayout({
    main: [{ id: "seerr-requests", size: 12 }],
    movies: [],
    series: [],
    music: [],
  });
  await page.route(isPath("/api/seerr/request-stats"), (route) => route.fulfill({ json: requestStats() }));
  await page.route(
    (url) => url.pathname.startsWith("/api/seerr/users/"),
    (route) =>
      route.fulfill({
        json: { user: { seerrUsername: "alice", plexUsername: "alice", avatar: null }, requests: ALICE_REQUESTS },
      }),
  );
  await page.route(isPath("/api/media/library-types"), (route) =>
    route.fulfill({ json: { types: ["MOVIE"], allTypes: ["MOVIE"] } }),
  );
  await openDashboardInBrowser(page);
  const card = page.locator(".dashboard-cell", { hasText: "Seerr Requests" });
  await expect(card.getByText("alice", { exact: true })).toBeVisible();
  return card;
}

/** The card's saved choices, as the layout route returns them. */
async function savedDisplay(page: Page) {
  return page.evaluate(async () => {
    const res = await fetch("/api/settings/dashboard-layout");
    const body = (await res.json()) as { layout: { main: { id: string; display?: unknown }[] } };
    return body.layout.main.find((c) => c.id === "seerr-requests")?.display ?? null;
  });
}

test.describe("dashboard Seerr Requests card", () => {
  test("search narrows the ranked list and keeps each user's rank", async ({ page }) => {
    const card = await openCard(page);
    const rows = card.locator("li[role=button]");
    await expect(rows).toHaveCount(5);

    const search = card.getByRole("searchbox", { name: "Search users" });
    await search.fill("RACE");
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText("grace");
    await expect(rows.first()).toContainText("7");

    await search.fill("zzz");
    await expect(card.getByText('No users match "zzz".')).toBeVisible();

    await search.press("Escape");
    await expect(rows).toHaveCount(5);
  });

  test("Top N, the table view and its sort are saved with the layout", async ({ page }) => {
    const card = await openCard(page);

    await card.getByRole("combobox", { name: "Users listed" }).click();
    await page.getByRole("option", { name: "Top 10", exact: true }).click();
    await expect(card.locator("li[role=button]")).toHaveCount(8);
    await expect.poll(() => savedDisplay(page)).toMatchObject({ topN: 10 });

    await card.getByRole("button", { name: "Table of every user" }).click();
    const tableRows = card.locator("tbody tr");
    await expect(tableRows).toHaveCount(8);
    await card.getByRole("button", { name: /^User/ }).click();
    await expect(tableRows.first()).toContainText("alice");
    await expect.poll(() => savedDisplay(page)).toMatchObject({ view: "table", sortBy: "user" });

    await page.reload();
    await expect(card.locator("tbody tr").first()).toContainText("alice");
  });

  test("the user dialog filters, sorts and links each request to Seerr", async ({ page }) => {
    const card = await openCard(page);
    await card.locator("li[role=button]", { hasText: "alice" }).click();

    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("heading", { name: "alice" })).toBeVisible();
    await expect(dialog.getByText("Movie B")).toBeVisible();

    // Newest first by default; Title A–Z puts Movie A first.
    await dialog.getByRole("combobox", { name: "Sort requests" }).click();
    await page.getByRole("option", { name: "Title A–Z" }).click();
    const firstTitle = dialog.locator("ul > li").first();
    await expect(firstTitle).toContainText("Movie A");

    await dialog.getByRole("button", { name: /Declined \/ Failed/ }).click();
    await expect(dialog.locator("ul > li")).toHaveCount(1);
    await expect(dialog.locator("ul > li").first()).toContainText("Movie D");
    // No TMDB id, so no Seerr link.
    await expect(dialog.getByRole("link", { name: /in Seerr$/ })).toHaveCount(0);

    await dialog.getByRole("button", { name: /^All/ }).click();
    const link = dialog.getByRole("link", { name: "Open Show C in Seerr" });
    await expect(link).toHaveAttribute("href", "https://requests.example.com/tv/103");
    await expect(link).toHaveAttribute("target", "_blank");
    await expect(link).toHaveAttribute("rel", /noopener/);

    await dialog.getByRole("searchbox").fill("movie b");
    await expect(dialog.locator("ul > li")).toHaveCount(1);
  });
});
