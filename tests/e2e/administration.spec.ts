import { expect, test, type Page } from "@playwright/test";
import type { AdministrativeUserSummary } from "../../backend/authentication/administration-management";
import { createTestAccount, signInTestAccount } from "./account-helpers";
import { TEST_OWNER } from "./fixtures/owner";

const ACCOUNT_PAGE = "/account";
const ADMINISTRATION_PAGE = "/account/administration";
const ADMINISTRATION_USERS_API = "/api/auth/administration/users";

async function expectAdministrationAccess(page: Page) {
  await page.goto(ADMINISTRATION_PAGE);
  await expect(page).toHaveURL(ADMINISTRATION_PAGE);
  await expect(
    page.getByRole("heading", { name: "User Administration", exact: true }),
  ).toBeVisible();
}

async function expectAccountRedirect(page: Page, heading: string) {
  await page.goto(ADMINISTRATION_PAGE);
  await expect(page).toHaveURL(ACCOUNT_PAGE);
  await expect(
    page.getByRole("heading", { name: heading, exact: true }),
  ).toBeVisible();
}

test("redirects signed-out visitors to the login page", async ({ page }) => {
  await expectAccountRedirect(page, "Log In");
});

test("uses the current role and status to decide who can open administration", async ({
  page,
  browser,
  baseURL,
}) => {
  const member = await createTestAccount(page);
  await test.step("A regular user is denied", async () => {
    await expectAccountRedirect(page, member.username);
  });

  const ownerContext = await browser.newContext({ baseURL });
  try {
    const ownerPage = await ownerContext.newPage();
    await test.step("The owner is allowed", async () => {
      await signInTestAccount(ownerPage, TEST_OWNER);
      await expectAdministrationAccess(ownerPage);
    });

    const headers = { origin: new URL(ownerPage.url()).origin };
    const search = await ownerPage.request.post(
      `${ADMINISTRATION_USERS_API}/search`,
      { headers, data: { searchText: member.email, limit: 1 } },
    );
    await expect(search).toBeOK();
    const { users }: { users: AdministrativeUserSummary[] } =
      await search.json();
    expect(users).toHaveLength(1);
    expect(users[0].email).toBe(member.email);
    const targetUserId = users[0].id;

    async function setMemberRole(role: "admin" | "user") {
      const response = await ownerPage.request.post(
        `${ADMINISTRATION_USERS_API}/role`,
        { headers, data: { targetUserId, role } },
      );
      await expect(response).toBeOK();
    }

    await test.step("The promotion grants access on the existing session", async () => {
      await setMemberRole("admin");
      await expectAdministrationAccess(page);
    });
    await test.step("The demotion removes access without signing the user out", async () => {
      await setMemberRole("user");
      await expectAccountRedirect(page, member.username);
    });
    await test.step("A disabled administrator can no longer open the page", async () => {
      await setMemberRole("admin");
      const response = await ownerPage.request.post(
        `${ADMINISTRATION_USERS_API}/status`,
        { headers, data: { targetUserId, status: "disabled" } },
      );
      await expect(response).toBeOK();
      await expectAccountRedirect(page, "Log In");
    });
  } finally {
    await ownerContext.close();
  }
});
