import { expect, test } from "@playwright/test";

interface RouteCase {
  path: string;
  heading: string;
  title: string;
}

/* Routes with implemented content contracts. */
const ROUTE_CASES: readonly RouteCase[] = [
  { path: "/about", heading: "About", title: "About | Earth In Sound" },
  {
    path: "/contact",
    heading: "Contact",
    title: "Contact | Earth In Sound",
  },
  {
    path: "/jason-walton/biography",
    heading: "Biography",
    title: "Jason W. Walton Biography | Earth In Sound",
  },
  {
    path: "/jason-walton/discography",
    heading: "Discography",
    title: "Jason W. Walton Discography | Earth In Sound",
  },
  {
    path: "/jason-walton/production",
    heading: "Production",
    title: "Jason W. Walton Production | Earth In Sound",
  },
  {
    path: "/i-hate-music/community",
    heading: "Community",
    title: "I Hate Music Community | Earth In Sound",
  },
  {
    path: "/i-hate-music/patreon",
    heading: "Patreon",
    title: "I Hate Music Patreon | Earth In Sound",
  },
  { path: "/store", heading: "Store", title: "Store | Earth In Sound" },
  { path: "/cart", heading: "Cart", title: "Cart | Earth In Sound" },
] as const;

/* Test placeholder content and metadata pending final designs. */
test("renders every current section route without a server error", async ({
  page,
}) => {
  for (const routeCase of ROUTE_CASES) {
    await test.step(routeCase.path, async () => {
      const response = await page.goto(routeCase.path);

      expect(response?.ok()).toBe(true);
      await expect(
        page.getByRole("heading", { name: routeCase.heading, exact: true }),
      ).toBeVisible();
      await expect(page).toHaveTitle(routeCase.title);
    });
  }
});

test("renders the podcast route and its featured episode", async ({ page }) => {
  const response = await page.goto("/i-hate-music/podcast");

  expect(response?.ok()).toBe(true);
  await expect(
    page.getByRole("heading", { name: /I Hate Music/i }).first(),
  ).toBeVisible();
  await expect(page).toHaveTitle("I Hate Music Podcast | Earth In Sound");
  await expect(
    page.getByRole("region", { name: "Fixture Episode", exact: true }),
  ).toBeVisible();
});

test("navigates podcast media tabs with the keyboard", async ({ page }) => {
  await page.goto("/i-hate-music/podcast");
  const featured = page.getByRole("region", { name: "Fixture Episode" });
  const tabs = featured.getByRole("tablist", { name: "Playback format" });
  const audioTab = tabs.getByRole("tab", { name: "Audio" });
  const videoTab = tabs.getByRole("tab", { name: "Video" });
  const audioPanel = featured.getByRole("tabpanel", { name: "Audio" });
  const videoPanel = featured.getByRole("tabpanel", { name: "Video" });

  await expect(audioTab).toHaveAttribute("aria-selected", "true");
  await expect(videoTab).toHaveAttribute("tabindex", "-1");
  await expect(audioPanel).toBeVisible();

  await audioTab.press("ArrowRight");
  await expect(videoTab).toBeFocused();
  await expect(videoTab).toHaveAttribute("aria-selected", "true");
  await expect(videoPanel).toBeVisible();
  await expect(audioPanel).toBeHidden();

  await videoTab.press("ArrowLeft");
  await expect(audioTab).toBeFocused();
  await expect(audioPanel).toBeVisible();

  await audioTab.press("End");
  await expect(videoTab).toBeFocused();
  await videoTab.press("Tab");
  await expect(videoPanel.getByRole("textbox")).toBeFocused();

  await videoTab.press("Home");
  await expect(audioTab).toBeFocused();
  await expect(videoTab).toHaveAttribute("tabindex", "-1");
});
