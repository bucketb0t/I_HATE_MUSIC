import type { TestAccount } from "../account-helpers";

/** Seeded only in the disposable browser test database. */
export const TEST_OWNER: Readonly<TestAccount> = {
  username: "browser-test-owner",
  email: "browser-test-owner@example.com",
  password: "Browser-test-owner-fixture-123",
};
