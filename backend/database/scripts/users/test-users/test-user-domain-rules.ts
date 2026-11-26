import {
  getRoleRank,
  requireActiveUser,
  requireCanManageUser,
  requireStoredUser,
} from "../../../users/permissions/user-permissions";
import {
  getDeletedEmailLookup,
  requireValidEmail,
  requireValidUsername,
  toLookupValue,
} from "../../../users/validation/validate-user-input";
import type { StoredUser } from "../../../users/validation/validate-stored-user";
import { assert, assertThrowsWithMessage } from "./test-user-helpers";
import {
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  PASSWORD_WHITESPACE_MESSAGE,
  requireValidPassword,
} from "@/shared/account-policy";

const baseUser: StoredUser = {
  id: "base-user-id",
  auth_provider_user_id: "base-auth-id",
  email: "base@example.com",
  email_lookup: "base@example.com",
  username: "base-user",
  username_lookup: "base-user",
  role: "user",
  status: "active",
  created_at: 1_700_000_000_000,
  updated_at: 1_700_000_000_000,
  revision: 0,
};

function createUser(
  id: string,
  role: StoredUser["role"],
  status: StoredUser["status"] = "active",
): StoredUser {
  return {
    ...baseUser,
    id,
    auth_provider_user_id: `${id}-auth`,
    email: `${id}@example.com`,
    email_lookup: `${id}@example.com`,
    username: id,
    username_lookup: id,
    role,
    status,
  };
}

/** Test input normalization and permissions before database setup. */
export function runUserDomainRuleTests(): void {
  testLookupValues();
  testEmailValidation();
  testUsernameValidation();
  testPasswordValidation();
  testUserGuards();
  testManagementPermissions();

  console.log("User domain rule tests passed.");
}

function testLookupValues(): void {
  assert(
    toLookupValue("Mixed.Name") === "mixed.name",
    "lookup values should be case-insensitive",
  );

  const firstDeletedLookup = getDeletedEmailLookup("user-1", 100);
  const secondDeletedLookup = getDeletedEmailLookup("user-1", 101);

  assert(
    firstDeletedLookup === "deleted-email:user-1:100",
    "deleted email lookup should include the user and deletion time",
  );
  assert(
    firstDeletedLookup !== secondDeletedLookup,
    "separate deletion attempts should receive separate lookup values",
  );
}

function testEmailValidation(): void {
  const invalidEmailCases = [
    { value: "", message: "Email is required." },
    { value: "person @example.com", message: "Email cannot contain spaces." },
    { value: "person@example", message: "Enter a valid email address." },
    { value: "person.example.com", message: "Enter a valid email address." },
  ] as const;

  assert(
    requireValidEmail("  Person@Example.COM  ") === "Person@Example.COM",
    "email validation should trim edges and preserve visible casing",
  );

  for (const invalidEmail of invalidEmailCases) {
    assertThrowsWithMessage(
      () => requireValidEmail(invalidEmail.value),
      invalidEmail.message,
      `email validation should reject ${JSON.stringify(invalidEmail.value)}`,
    );
  }
}

function testUsernameValidation(): void {
  const validUsernames = [
    "abc",
    "user-name",
    "user_name",
    "user.name",
    "a".repeat(32),
  ];
  const lengthMessage = "Username must be between 3 and 32 characters.";
  const characterMessage =
    'Username may use letters, numbers, "-", "_" and ".", but separators cannot touch.';

  for (const validUsername of validUsernames) {
    assert(
      requireValidUsername(`  ${validUsername}  `) === validUsername,
      `username validation should accept ${validUsername}`,
    );
  }

  assertThrowsWithMessage(
    () => requireValidUsername("ab"),
    lengthMessage,
    "usernames shorter than three characters should be rejected",
  );
  assertThrowsWithMessage(
    () => requireValidUsername("a".repeat(33)),
    lengthMessage,
    "usernames longer than 32 characters should be rejected",
  );

  for (const invalidUsername of [
    ".username",
    "username-",
    "user..name",
    "user-_name",
    "user name",
    "user@name",
  ]) {
    assertThrowsWithMessage(
      () => requireValidUsername(invalidUsername),
      characterMessage,
      `username validation should reject ${invalidUsername}`,
    );
  }
}

function testPasswordValidation(): void {
  const validPassword = "Valid-password-123";
  const lengthMessage = `Password must be between ${PASSWORD_MIN_LENGTH} and ${PASSWORD_MAX_LENGTH} characters.`;

  assert(
    requireValidPassword(validPassword) === validPassword,
    "password validation should preserve a valid password",
  );
  assertThrowsWithMessage(
    () => requireValidPassword("x".repeat(PASSWORD_MIN_LENGTH - 1)),
    lengthMessage,
    "passwords shorter than the minimum should be rejected",
  );
  assertThrowsWithMessage(
    () => requireValidPassword("x".repeat(PASSWORD_MAX_LENGTH + 1)),
    lengthMessage,
    "passwords longer than the maximum should be rejected",
  );

  for (const invalidPassword of [
    "invalid password",
    "invalid\tpassword",
    "invalid\npassword",
  ]) {
    assertThrowsWithMessage(
      () => requireValidPassword(invalidPassword),
      PASSWORD_WHITESPACE_MESSAGE,
      "password whitespace should be rejected",
    );
  }
}

function testUserGuards(): void {
  const activeUser = createUser("active-user", "user");
  const disabledUser = createUser("disabled-user", "user", "disabled");
  const deletedUser = createUser("deleted-user", "user", "deleted");

  assert(
    requireStoredUser(activeUser) === activeUser,
    "the existence guard should return a present user",
  );
  assertThrowsWithMessage(
    () => requireStoredUser(null, "Missing test user."),
    "Missing test user.",
    "the existence guard should preserve its caller-specific message",
  );
  assert(
    requireActiveUser(activeUser) === activeUser,
    "the active-user guard should return an active user",
  );

  for (const inactiveUser of [disabledUser, deletedUser]) {
    assertThrowsWithMessage(
      () => requireActiveUser(inactiveUser),
      "User account is not active.",
      `${inactiveUser.status} users should fail the active-user guard`,
    );
  }

  assert(
    getRoleRank("owner") > getRoleRank("admin") &&
      getRoleRank("admin") > getRoleRank("user"),
    "role ranks should follow owner, admin, user order",
  );
}

function testManagementPermissions(): void {
  const owner = createUser("owner-user", "owner");
  const admin = createUser("admin-user", "admin");
  const secondAdmin = createUser("second-admin", "admin");
  const user = createUser("normal-user", "user");
  const secondUser = createUser("second-user", "user");
  const permissionMessage = "You do not have permission to manage this user.";
  const rejectedPairs = [
    [user, secondUser],
    [user, admin],
    [admin, secondAdmin],
    [admin, owner],
  ] as const;

  requireCanManageUser(user, user);
  requireCanManageUser(owner, admin);
  requireCanManageUser(owner, user);
  requireCanManageUser(admin, user);

  for (const [currentUser, targetUser] of rejectedPairs) {
    assertThrowsWithMessage(
      () => requireCanManageUser(currentUser, targetUser),
      permissionMessage,
      `${currentUser.role} should not manage a different ${targetUser.role}`,
    );
  }
}
