import { test, expect } from "@playwright/test";
import { seedPeople, cleanupPeopleSeed, dropAppCaches, PEOPLE_SEED as S } from "./seed";

/**
 * People: a cast card or a director's name on a detail page opens the person's
 * page, which lists everything else they are credited on — movies and shows,
 * by kind of credit — and keeps two people who share a name apart.
 */
test.describe("people", () => {
  test.beforeAll(async () => {
    await seedPeople();
  });

  // The rows went in past the app: drop what an earlier spec cached.
  test.beforeEach(async ({ page }) => {
    await dropAppCaches(page.request);
  });

  test.afterAll(async () => {
    await cleanupPeopleSeed();
  });

  test("a movie's cast card opens the person's page", async ({ page }) => {
    await page.goto(`/library/movies/${S.movies[0].id}`);
    await page.getByRole("link", { name: new RegExp(`${S.actor.name} as Lead`) }).click();
    await page.waitForURL(new RegExp(`/library/person/${S.actor.id}`));

    await expect(page.getByRole("heading", { level: 1, name: S.actor.name })).toBeVisible();
    // Only the movie this person is in: the namesake's is theirs.
    await expect(page.getByRole("link", { name: new RegExp(S.movies[0].title) })).toBeVisible();
    await expect(page.getByRole("link", { name: new RegExp(S.movies[1].title) })).toHaveCount(0);
    await expect(page.getByText("as Lead")).toBeVisible();
  });

  test("the person's page lists the shows whose cast they are in", async ({ page }) => {
    await page.goto(`/library/person/${S.actor.id}`);
    await page.getByRole("button", { name: /^Series/ }).click();
    await expect(page.getByRole("link", { name: new RegExp(S.showTitle) })).toBeVisible();
    await expect(page.getByText("as Regular")).toBeVisible();
  });

  test("the table view lists the same titles with how the person is credited, and is remembered", async ({ page }) => {
    await page.goto(`/library/person/${S.actor.id}`);
    await page.getByRole("button", { name: "Table view" }).click();

    await expect(page.getByRole("columnheader", { name: "Credit" })).toBeVisible();
    const row = page.getByRole("row").filter({ hasText: S.movies[0].title });
    await expect(row).toContainText("as Lead");
    await expect(page.getByRole("row").filter({ hasText: S.movies[1].title })).toHaveCount(0);

    // The series tab opens in the view chosen, and so does the page next time.
    await page.getByRole("button", { name: /^Series/ }).click();
    await expect(page.getByRole("row").filter({ hasText: S.showTitle })).toContainText("as Regular");
    await page.reload();
    await expect(page.getByRole("columnheader", { name: "Credit" })).toBeVisible();

    await page.getByRole("button", { name: "Card view" }).click();
    await expect(page.getByRole("columnheader", { name: "Credit" })).toHaveCount(0);
    await expect(page.getByRole("link", { name: new RegExp(S.showTitle) })).toBeVisible();
  });

  test("the person's lists can be searched, sorted, and their table's columns chosen", async ({ page }) => {
    await page.goto(`/library/person/${S.director.id}`);
    const [first, second] = S.movies;
    const cards = page.getByRole("link", { name: /E2E People Movie/ });

    // A filmography opens newest first.
    await expect(cards).toHaveCount(2);
    await expect(cards.first()).toContainText(second.title);

    // By name, then the other way round.
    await page.getByRole("combobox").filter({ hasText: "Year" }).click();
    await page.getByRole("option", { name: "Name" }).click();
    await expect(cards.first()).toContainText(first.title);
    await page.getByRole("button", { name: /^Sorted/ }).click();
    await expect(cards.first()).toContainText(second.title);

    // The search narrows the list to the titles that hold it, and clears.
    const search = page.getByLabel("Search this person's movies");
    await search.fill(second.title);
    await expect(cards).toHaveCount(1);
    await expect(cards.first()).toContainText(second.title);
    await search.fill("no such title");
    await expect(page.getByText('No movies match "no such title".')).toBeVisible();
    await page.getByRole("button", { name: "Clear search" }).click();
    await expect(cards).toHaveCount(2);

    // The table's columns can be hidden, and stay hidden.
    await page.getByRole("button", { name: "Table view" }).click();
    await expect(page.getByRole("columnheader", { name: "Duration" })).toBeVisible();
    await page.getByRole("button", { name: "Columns" }).click();
    await page.getByRole("menuitemcheckbox", { name: "Duration" }).click();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("columnheader", { name: "Duration" })).toHaveCount(0);
    await expect(page.getByRole("columnheader", { name: "Credit" })).toBeVisible();
    await page.reload();
    await expect(page.getByRole("columnheader", { name: "Credit" })).toBeVisible();
    await expect(page.getByRole("columnheader", { name: "Duration" })).toHaveCount(0);

    // Leave the browser's choices as the other tests expect them.
    await page.getByRole("button", { name: "Columns" }).click();
    await page.getByRole("menuitemcheckbox", { name: "Duration" }).click();
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Card view" }).click();
  });

  test("a person with a namesake links to them, and each keeps their own titles", async ({ page }) => {
    await page.goto(`/library/person/${S.actor.id}`);
    await expect(page.getByText("Others with this name")).toBeVisible();
    await page.getByRole("link", { name: new RegExp(`${S.namesake.name} \\(1 credit\\)`) }).click();
    await page.waitForURL(new RegExp(`/library/person/${S.namesake.id}`));

    await expect(page.getByRole("link", { name: new RegExp(S.movies[1].title) })).toBeVisible();
    await expect(page.getByRole("link", { name: new RegExp(S.movies[0].title) })).toHaveCount(0);
  });

  test("a director's name opens their page on what they directed", async ({ page }) => {
    await page.goto(`/library/movies/${S.movies[0].id}`);
    await page.getByRole("link", { name: S.director.name, exact: true }).click();
    await page.waitForURL(new RegExp(`/library/person/${S.director.id}\\?role=DIRECTOR`));

    await expect(page.getByRole("heading", { level: 1, name: S.director.name })).toBeVisible();
    await expect(page.getByRole("link", { name: new RegExp(S.movies[0].title) })).toBeVisible();
    await expect(page.getByRole("link", { name: new RegExp(S.movies[1].title) })).toBeVisible();

    // The show they directed one episode of.
    await page.getByRole("button", { name: /^Series/ }).click();
    await expect(page.getByRole("link", { name: new RegExp(S.showTitle) })).toBeVisible();
    await expect(page.getByText("Directed 1 ep")).toBeVisible();
  });

  test("the show page lists the show's own cast, each a link to the person", async ({ page }) => {
    await page.goto(`/library/series/show/${S.episodes[0].id}`);
    await expect(page.getByRole("heading", { name: "Cast" })).toBeVisible();
    await page.getByRole("link", { name: new RegExp(`${S.actor.name} as Regular`) }).click();
    await page.waitForURL(new RegExp(`/library/person/${S.actor.id}`));
  });

  test("an unknown person shows the not-found state", async ({ page }) => {
    await page.goto("/library/person/e2e-no-such-person");
    await expect(page.getByText("Person not found")).toBeVisible();
  });

  test("the Query builder finds movies by their director, picked as a person", async ({ page }) => {
    await page.goto("/library/query");
    await page.getByRole("combobox").first().click();
    await page.getByPlaceholder(/search/i).first().fill("Director");
    await page.getByRole("option", { name: "Director", exact: true }).click();

    await page.getByRole("combobox", { name: "Person" }).click();
    await page.getByPlaceholder("Search people by name...").fill("seed director");
    await page.getByRole("option", { name: new RegExp(S.director.name) }).click();
    await expect(page.getByRole("combobox", { name: "Person" })).toContainText(S.director.name);

    await page.getByRole("button", { name: /Run Query/ }).click();
    await expect(page.getByText(S.movies[0].title).first()).toBeVisible();
    await expect(page.getByText(S.movies[1].title).first()).toBeVisible();
    await expect(page.getByText(S.showTitle).first()).toBeVisible();
  });
});
