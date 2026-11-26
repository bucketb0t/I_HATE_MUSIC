import { authUserLifecycle } from "../../../../authentication/auth-user-lifecycle";
import {
  createAuthentication,
  type AuthenticationDependencies,
} from "../../../../authentication/create-authentication";
import {
  requireAuthBaseUrl,
  requireAuthSecret,
} from "../../../../configuration/environment";
import { ownerSetupContext } from "../../../../ownership/owner-setup-context";
import type { StoredUser } from "../../../users/read/read-users";
import {
  createUserWriter,
  USERNAME_TAKEN_MESSAGE,
} from "../../../users/write/write-users";
import type {
  NormalUserTestResult,
  UserDatabaseTestContext,
} from "./test-user-context";
import {
  assert,
  assertRejects,
  assertRejectsWithMessage,
} from "./test-user-helpers";
import { PASSWORD_WHITESPACE_MESSAGE } from "@/shared/account-policy";

function createTestAuthentication(
  context: UserDatabaseTestContext,
  overrides: Partial<
    Pick<AuthenticationDependencies, "userReader" | "userWriter">
  >,
) {
  const { database } = context.auth.options;
  assert(database !== undefined, "signup tests should have a database");

  return createAuthentication({
    configuration: {
      appName: "Signup integration test",
      baseUrl: requireAuthBaseUrl(process.env),
      secret: requireAuthSecret(process.env),
      silenceLogs: true,
    },
    database,
    ownerSetupContext,
    userReader: context.userReads,
    userWriter: context.userWrites,
    ...overrides,
  });
}

/** Test signup rollback: failed profile creation removes auth records and releases the identity. */
export async function testFailedSignupRecovery(
  context: UserDatabaseTestContext,
): Promise<void> {
  const { auth, authContext, turso, userReads, testRunId } = context;
  const failedMirrorEmail = `${testRunId}-failed-mirror@example.com`;
  const failedMirrorUsername = `${testRunId}-failed-mirror`;
  const failedMirrorPassword = "Failed-mirror-password-123";

  /* Force profile creation to fail after the auth record is committed. */
  await turso.execute({
    sql: `
      CREATE TRIGGER reject_project_profile_insert_for_test
      BEFORE INSERT ON users
      BEGIN
        SELECT RAISE(ABORT, 'forced project profile failure');
      END
    `,
    args: [],
  });

  try {
    await assertRejects(
      () =>
        auth.api.signUpEmail({
          body: {
            email: failedMirrorEmail,
            name: failedMirrorUsername,
            password: failedMirrorPassword,
          },
        }),
      "signup should fail when project profile creation fails",
    );
  } finally {
    await turso.execute({
      sql: "DROP TRIGGER reject_project_profile_insert_for_test",
      args: [],
    });
  }

  assert(
    (await authContext.internalAdapter.findUserByEmail(failedMirrorEmail)) ===
      null,
    "failed project profile creation should remove the Better Auth user",
  );
  const retriedSignup = await auth.api.signUpEmail({
    body: {
      email: failedMirrorEmail,
      name: failedMirrorUsername,
      password: failedMirrorPassword,
    },
  });
  const retriedProjectUser = await userReads.getUserByAuthProviderId(
    retriedSignup.user.id,
  );

  assert(
    retriedProjectUser !== null,
    "a cleaned failed signup should be able to retry successfully",
  );
}

/** Validate newly inserted profiles before committing their reserved identities. */
export async function testInvalidSignupProfileRollback(
  context: UserDatabaseTestContext,
): Promise<void> {
  const { turso, userReads, testRunId } = context;
  const username = `${testRunId}-invalid-profile`;
  const email = `${username}@example.com`;
  const writer = createUserWriter({
    database: turso,
    userReader: userReads,
    authUserLifecycle,
    getCurrentTime: () => -1,
  });

  await assertRejectsWithMessage(
    () =>
      writer.createNormalUserAfterSignup({
        authProviderUserId: username,
        email,
        username,
      }),
    "The database returned an invalid user row.",
    "signup should fail when the inserted profile does not pass validation",
  );
  assert(
    (await userReads.getUserByEmail(email)) === null &&
      (await userReads.getUserByUsername(username)) === null,
    "an invalid signup profile should not reserve its email or username",
  );
}

/** A committed profile survives a lost acknowledgement from its write. */
export async function testCommittedSignupRecovery(
  context: UserDatabaseTestContext,
): Promise<void> {
  const { authContext, userReads, userWrites, testRunId } = context;
  const name = `${testRunId}-recovered-signup`;
  const email = `${name}@example.com`;
  const password = "Recovered-signup-password-123";
  const authWithLostResponse = createTestAuthentication(context, {
    userWriter: {
      ...userWrites,
      createNormalUserAfterSignup: async (input) => {
        await userWrites.createNormalUserAfterSignup(input);
        throw new Error("simulated lost profile commit response");
      },
    },
  });

  const signup = await authWithLostResponse.api.signUpEmail({
    body: { name, email, password },
  });
  const profile = await userReads.getUserByAuthProviderId(signup.user.id);
  const credential = await authContext.internalAdapter.findCredentialAccount(
    signup.user.id,
  );
  assert(
    profile?.email === email && credential !== null,
    "signup recovery should retain the committed profile and its login",
  );
  await authWithLostResponse.api.signInEmail({ body: { email, password } });
}

async function testSignupUsernameFeedback(
  context: UserDatabaseTestContext,
  registeredUsername: string,
): Promise<void> {
  const { auth, testRunId } = context;
  const origin = requireAuthBaseUrl(process.env);
  const cases = [
    { name: "ab", status: 400, message: "Username must be between" },
    { name: registeredUsername, status: 409, message: USERNAME_TAKEN_MESSAGE },
  ];

  for (const [index, { name, status, message }] of cases.entries()) {
    const response = await auth.handler(
      new Request(`${origin}/api/auth/sign-up/email`, {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({
          name,
          email: `${testRunId}-bad-name-${index}@example.com`,
          password: "Feedback-test-password-123",
        }),
      }),
    );
    assert(
      response.status === status && (await response.text()).includes(message),
      "the signup endpoint should return an actionable username error",
    );
  }
}

async function testUsernameIdentityBinding(
  context: UserDatabaseTestContext,
  profile: StoredUser,
  password: string,
): Promise<void> {
  const { authContext, userReads } = context;
  const authUserId = profile.auth_provider_user_id;
  assert(authUserId !== null, "the login test needs a linked account");

  const authWithMismatchedProfile = createTestAuthentication(context, {
    userReader: {
      ...userReads,
      getUserByUsername: async () => ({
        ...profile,
        auth_provider_user_id: "other-auth-id",
      }),
    },
  });
  const response = await authWithMismatchedProfile.api.signInWithIdentifier({
    body: { identifier: profile.username, password },
    asResponse: true,
  });
  assert(
    response.status === 401 && !response.headers.has("set-cookie"),
    "username sign-in must reject discrepancies with the linked authentication ID",
  );
  assert(
    (await authContext.internalAdapter.listSessions(authUserId)).length === 0,
    "a mismatched username identity cannot create a session",
  );
}

/** Test signup defaults, identity uniqueness, username changes, and search. */
export async function testNormalSignupAndProfile(
  context: UserDatabaseTestContext,
  owner: StoredUser,
): Promise<NormalUserTestResult> {
  const { auth, authContext, userReads, userWrites, testRunId } = context;
  const email = `${testRunId}-user@example.com`;
  const username = `${testRunId}-user`;
  const password = "User-test-password-123";
  const spacedPasswordEmail = `${testRunId}-spaced-password@example.com`;

  await assertRejectsWithMessage(
    () =>
      auth.api.signUpEmail({
        body: {
          email: spacedPasswordEmail,
          name: `${testRunId}-spaced-password`,
          password: "Invalid password 123",
        },
      }),
    PASSWORD_WHITESPACE_MESSAGE,
    "signup should reject passwords containing spaces",
  );
  assert(
    (await authContext.internalAdapter.findUserByEmail(spacedPasswordEmail)) ===
      null && (await userReads.getUserByEmail(spacedPasswordEmail)) === null,
    "rejected passwords should not create auth or project users",
  );

  const signup = await auth.api.signUpEmail({
    body: { email, name: username, password },
  });
  const projectUser = await userReads.getUserByAuthProviderId(signup.user.id);

  assert(projectUser !== null, "signup should create a project profile");
  assert(projectUser.role === "user", "public signup should create role=user");
  await testSignupUsernameFeedback(context, username);
  assert(
    projectUser.status === "active",
    "public signup should create an active profile",
  );

  const usernameSignInResponse = await auth.api.signInWithIdentifier({
    body: {
      identifier: username.toUpperCase(),
      password,
    },
    asResponse: true,
  });
  assert(
    usernameSignInResponse.status === 200,
    "username login should create a session",
  );
  await authContext.internalAdapter.deleteUserSessions(signup.user.id);
  await testUsernameIdentityBinding(context, projectUser, password);

  const unknownUsernameResponse = await auth.api.signInWithIdentifier({
    body: {
      identifier: `${testRunId}-missing-user`,
      password,
    },
    asResponse: true,
  });
  assert(
    unknownUsernameResponse.status === 401 &&
      (await unknownUsernameResponse.text()).includes(
        "Invalid email or password",
      ),
    "unknown usernames should receive the generic credentials error",
  );

  const repeatedProfileWrite = await userWrites.createNormalUserAfterSignup({
    authProviderUserId: signup.user.id,
    email: "ignored-repeat@example.com",
    username: "ignored-repeat",
  });
  assert(
    repeatedProfileWrite.id === projectUser.id,
    "repeated signup hooks should return the existing project profile",
  );

  await assertRejectsWithMessage(
    () =>
      userWrites.createNormalUserAfterSignup({
        authProviderUserId: "   ",
        email,
        username,
      }),
    "Auth provider user id is required.",
    "project profile creation should reject a blank auth id",
  );

  const renamedUsername = `${testRunId}-renamed`;
  const renamedUser = await userWrites.updateUsername({
    currentUserId: projectUser.id,
    username: renamedUsername,
  });
  assert(
    renamedUser.username === renamedUsername,
    "active users should be able to change their username",
  );

  await assertRejectsWithMessage(
    () =>
      userWrites.updateUsername({
        currentUserId: projectUser.id,
        username: owner.username.toUpperCase(),
      }),
    "Username is already registered.",
    "existing usernames should remain reserved",
  );
  assert(
    (
      await userReads.searchUsers({
        searchText: renamedUsername,
      })
    ).some((user) => user.id === projectUser.id),
    "search should find a user by partial username",
  );

  return {
    user: projectUser,
    authUserId: signup.user.id,
    email,
    password,
  };
}
