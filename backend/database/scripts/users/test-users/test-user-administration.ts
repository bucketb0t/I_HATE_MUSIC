import { deepEqual, equal } from "node:assert/strict";
import { betterAuth } from "better-auth";
import {
  createAdministrationManagement,
  type AdministrationManagementDependencies,
} from "../../../../authentication/administration-management";
import type { StoredUser } from "../../../users/read/read-users";
import {
  PASSWORD_SESSION_CHANGED_MESSAGE,
  USER_ACCOUNT_CHANGED_MESSAGE,
} from "../../../users/write/write-users";
import type { UserDatabaseTestContext } from "./test-user-context";
import { assert, sessionHeaders } from "./test-user-helpers";

const authBaseUrl = "http://localhost:3000/api/auth";
const fixturePassword = "Admin-endpoint-fixture-password-123";

type AdminAction = "search" | "status" | "role" | "transfer-ownership";
type OwnershipTransferRequest = {
  targetUserId: string;
  currentPassword: string;
  confirmation: string;
};

function administrationRequests(
  auth: Pick<UserDatabaseTestContext["auth"], "handler">,
) {
  return (action: AdminAction, body: unknown, headers?: Headers) => {
    const requestHeaders = new Headers(headers);
    requestHeaders.set("content-type", "application/json");
    return auth.handler(
      new Request(`${authBaseUrl}/administration/users/${action}`, {
        method: "POST",
        headers: requestHeaders,
        body: JSON.stringify(body),
      }),
    );
  };
}

function createTestAdministration(
  context: UserDatabaseTestContext,
  writerOverrides: Partial<AdministrationManagementDependencies["userWriter"]>,
) {
  const administration = createAdministrationManagement({
    userReader: context.userReads,
    userWriter: { ...context.userWrites, ...writerOverrides },
  });
  const { options } = context.auth;
  return betterAuth({
    ...options,
    plugins: options.plugins.map((plugin) =>
      plugin.id === administration.id ? administration : plugin,
    ),
  });
}

async function signIn(
  context: UserDatabaseTestContext,
  email: string,
  password: string,
): Promise<Headers> {
  const response = await context.auth.api.signInEmail({
    body: { email, password },
    asResponse: true,
  });
  equal(
    response.status,
    200,
    "admin API test fixtures must be able to sign in",
  );
  return sessionHeaders(response);
}

async function createFixture(context: UserDatabaseTestContext, label: string) {
  const name = `${context.testRunId}-${label}`;
  const email = `${name}@example.com`;
  const signup = await context.auth.api.signUpEmail({
    body: { email, name, password: fixturePassword },
  });
  const user = await context.userReads.getUserByAuthProviderId(signup.user.id);
  assert(user !== null, "admin API test users need a linked project profile");
  return { user, headers: await signIn(context, email, fixturePassword) };
}

/** The registered HTTP endpoints must enforce session, role, and account rules. */
export async function testUserAdministration(
  context: UserDatabaseTestContext,
  owner: StoredUser,
  ownerPassword: string,
): Promise<void> {
  const { auth, userReads, userWrites } = context;
  const request = administrationRequests(auth);
  const ownerHeaders = await signIn(context, owner.email, ownerPassword);
  const admin = await createFixture(context, "api-admin");
  const member = await createFixture(context, "api-member");
  const search = { searchText: member.user.username, limit: 1 };
  const disable = { targetUserId: member.user.id, status: "disabled" };
  const role = { targetUserId: admin.user.id, role: "admin" };
  const transfer = {
    targetUserId: admin.user.id,
    currentPassword: ownerPassword,
    confirmation: "TRANSFER",
  };
  const operations: readonly [AdminAction, unknown][] = [
    ["search", search],
    ["status", disable],
    ["role", role],
    ["transfer-ownership", { ...transfer, currentPassword: fixturePassword }],
  ];

  for (const [action, body] of operations) {
    equal(
      (await request(action, body)).status,
      401,
      `signed-out ${action} requests must be rejected`,
    );
    equal(
      (await request(action, body, member.headers)).status,
      403,
      `regular users must not use ${action}`,
    );
  }

  const foreignHeaders = new Headers(ownerHeaders);
  foreignHeaders.set("origin", "https://untrusted.example");
  equal(
    (await request("role", role, foreignHeaders)).status,
    403,
    "admin writes must reject foreign origins",
  );
  equal(
    (await request("role", { ...role, currentOwnerId: owner.id }, ownerHeaders))
      .status,
    400,
    "role writes must reject client-supplied actor IDs",
  );
  equal(
    (await request("role", { ...role, role: "owner" }, ownerHeaders)).status,
    400,
    "the role endpoint cannot assign ownership",
  );
  equal(
    (
      await request(
        "role",
        { ...role, targetUserId: "missing-user" },
        ownerHeaders,
      )
    ).status,
    404,
    "unknown role targets should return not found",
  );

  const promoted = await request(
    "role",
    { ...role, targetUserId: ` ${role.targetUserId} ` },
    ownerHeaders,
  );
  equal(promoted.status, 200, "an owner should be able to promote a user");
  equal(promoted.headers.get("cache-control"), "no-store");
  equal((await promoted.json()).user.role, "admin");
  equal((await userReads.getUserById(admin.user.id))?.role, "admin");

  equal(
    (
      await request(
        "role",
        { targetUserId: member.user.id, role: "admin" },
        admin.headers,
      )
    ).status,
    403,
    "admins must not assign roles",
  );
  equal(
    (
      await request(
        "transfer-ownership",
        {
          ...transfer,
          targetUserId: member.user.id,
          currentPassword: fixturePassword,
        },
        admin.headers,
      )
    ).status,
    403,
    "admins must not transfer ownership",
  );

  const found = await request("search", search, admin.headers);
  equal(
    found.status,
    200,
    "admins can search for accounts without signing back in after promotion",
  );
  equal(found.headers.get("cache-control"), "no-store");
  const { users } = await found.json();
  equal(users.length, 1);
  deepEqual(
    users[0],
    {
      id: member.user.id,
      email: member.user.email,
      username: member.user.username,
      role: "user",
      status: "active",
      authenticationLinked: true,
      createdAt: member.user.created_at,
      updatedAt: member.user.updated_at,
    },
    "search should expose only the administrative summary",
  );

  equal(
    (
      await request(
        "status",
        { ...disable, targetUserId: "   " },
        admin.headers,
      )
    ).status,
    400,
    "blank target IDs must be rejected",
  );
  equal(
    (
      await request(
        "status",
        { ...disable, targetUserId: ` ${admin.user.id} ` },
        admin.headers,
      )
    ).status,
    400,
    "normalizing an ID must not allow self-disable",
  );
  equal(
    (
      await request(
        "status",
        { ...disable, targetUserId: owner.id },
        admin.headers,
      )
    ).status,
    403,
    "an admin cannot disable the owner",
  );
  equal(
    (await request("status", disable, admin.headers)).status,
    200,
    "an admin can disable a regular user",
  );
  equal((await userReads.getUserById(member.user.id))?.status, "disabled");
  equal(
    await auth.api.getSession({ headers: member.headers }),
    null,
    "disabling through the API must revoke user sessions",
  );
  equal(
    (await request("status", disable, admin.headers)).status,
    400,
    "repeating a disable must be rejected",
  );
  equal(
    (await request("status", { ...disable, status: "active" }, admin.headers))
      .status,
    200,
    "an admin can reactivate a regular user",
  );
  equal((await userReads.getUserById(member.user.id))?.status, "active");

  const demoted = await request(
    "role",
    { ...role, role: "user" },
    ownerHeaders,
  );
  equal(
    demoted.status,
    200,
    "an owner should be able to demote an administrator",
  );
  equal((await demoted.json()).user.role, "user");
  equal(
    (await request("search", search, admin.headers)).status,
    403,
    "demotion must remove admin access from existing sessions",
  );
  equal(
    (await request("role", role, ownerHeaders)).status,
    200,
    "the transfer fixture must be an administrator again",
  );

  await testAdminConflictAndRateLimit(context, ownerHeaders, role, transfer);
  await testStaleOwnershipProof(context, owner, transfer);

  equal(
    (
      await request(
        "transfer-ownership",
        { targetUserId: admin.user.id, currentPassword: ownerPassword },
        ownerHeaders,
      )
    ).status,
    400,
    "transfer requires explicit confirmation",
  );
  equal(
    (
      await request(
        "transfer-ownership",
        { ...transfer, currentPassword: "Wrong-test-password-123" },
        ownerHeaders,
      )
    ).status,
    400,
    "transfer requires the owner's current password",
  );
  equal(
    (await userReads.getOwner())?.id,
    owner.id,
    "rejected transfers must preserve ownership",
  );

  const transferred = await request(
    "transfer-ownership",
    transfer,
    ownerHeaders,
  );
  equal(
    transferred.status,
    200,
    "a confirmed, authenticated owner can transfer ownership",
  );
  equal(transferred.headers.get("cache-control"), "no-store");
  equal((await transferred.json()).user.role, "owner");
  equal((await userReads.getUserById(owner.id))?.role, "admin");
  equal((await userReads.getOwner())?.id, admin.user.id);
  equal(
    (
      await request(
        "role",
        { targetUserId: member.user.id, role: "admin" },
        ownerHeaders,
      )
    ).status,
    403,
    "the former owner's existing session must lose owner-only access",
  );
  equal(
    (
      await request(
        "transfer-ownership",
        {
          ...transfer,
          targetUserId: owner.id,
          currentPassword: fixturePassword,
        },
        admin.headers,
      )
    ).status,
    200,
    "the new owner can transfer ownership back with their own password",
  );
  equal((await userReads.getOwner())?.id, owner.id);

  for (const targetUserId of [admin.user.id, member.user.id]) {
    await userWrites.deleteUser({ currentUserId: owner.id, targetUserId });
  }
}

async function testAdminConflictAndRateLimit(
  context: UserDatabaseTestContext,
  ownerHeaders: Headers,
  role: { targetUserId: string; role: string },
  transfer: OwnershipTransferRequest,
): Promise<void> {
  const { auth, turso, userReads } = context;
  const staleAuth = createTestAdministration(context, {
    setUserRole: async () => {
      throw new Error(USER_ACCOUNT_CHANGED_MESSAGE);
    },
  });
  const request = administrationRequests(staleAuth);
  const headers = new Headers(ownerHeaders);
  headers.set("x-forwarded-for", "198.51.100.48");

  const stale = await request("role", { ...role, role: "user" }, headers);
  equal(stale.status, 409, "a stale write must return conflict");
  equal((await stale.json()).message, USER_ACCOUNT_CHANGED_MESSAGE);
  equal(
    (await userReads.getUserById(role.targetUserId))?.role,
    "admin",
    "a stale write must preserve the target role",
  );

  equal(
    auth.options.rateLimit.storage,
    "database",
    "production must use shared rate-limit storage",
  );
  const options = {
    ...auth.options,
    rateLimit: { ...auth.options.rateLimit, enabled: true },
  };
  const firstInstance = administrationRequests(betterAuth(options));
  const secondInstance = administrationRequests(betterAuth(options));

  for (const [attempt, instance] of [
    firstInstance,
    firstInstance,
    firstInstance,
    secondInstance,
    secondInstance,
    secondInstance,
  ].entries()) {
    const response = await instance(
      "transfer-ownership",
      { ...transfer, currentPassword: "wrong" },
      headers,
    );
    equal(
      response.status,
      attempt < 5 ? 400 : 429,
      "ownership transfer attempts must share one budget across app instances",
    );
  }
  const saved = await turso.execute(
    'SELECT MAX(count) AS attempts FROM "rateLimit"',
  );
  equal(
    saved.rows[0]?.attempts,
    5,
    "the shared attempt count must be persisted in the database",
  );
}

async function testStaleOwnershipProof(
  context: UserDatabaseTestContext,
  owner: StoredUser,
  transfer: OwnershipTransferRequest,
): Promise<void> {
  const { authContext, turso, userReads, userWrites } = context;
  const currentOwner = await userReads.getOwner();
  const target = await userReads.getUserById(transfer.targetUserId);
  assert(
    currentOwner?.id === owner.id &&
      currentOwner.auth_provider_user_id !== null &&
      target !== null,
    "transfer fixtures must be linked and present",
  );
  const authUserId = currentOwner.auth_provider_user_id;
  const credential =
    await authContext.internalAdapter.findCredentialAccount(authUserId);
  assert(
    typeof credential?.password === "string" && credential.password.length > 0,
    "the current owner must have a password credential",
  );
  const originalHash = credential.password;
  const rotatedHash = await authContext.password.hash(
    "Rotated-owner-fixture-password-123",
  );

  for (const change of [
    "password rotation",
    "session revocation",
    "session expiry",
  ]) {
    const headers = await signIn(
      context,
      owner.email,
      transfer.currentPassword,
    );
    const auth = createTestAdministration(context, {
      transferConfirmedOwnership: async (input) => {
        if (change === "password rotation") {
          await authContext.internalAdapter.updatePassword(
            authUserId,
            rotatedHash,
          );
        } else if (change === "session revocation") {
          await turso.execute({
            sql: "DELETE FROM session WHERE id = ?",
            args: [input.proof.sessionId],
          });
        } else {
          await turso.execute({
            sql: 'UPDATE session SET "expiresAt" = ? WHERE id = ?',
            args: [new Date(0).toISOString(), input.proof.sessionId],
          });
        }
        return userWrites.transferConfirmedOwnership(input);
      },
    });

    try {
      const response = await administrationRequests(auth)(
        "transfer-ownership",
        transfer,
        headers,
      );
      equal(
        response.status,
        409,
        `${change} must invalidate the confirmed transfer`,
      );
      equal((await response.json()).message, PASSWORD_SESSION_CHANGED_MESSAGE);
      deepEqual(
        await userReads.getOwner(),
        currentOwner,
        `${change} must preserve the current owner`,
      );
      deepEqual(
        await userReads.getUserById(target.id),
        target,
        `${change} must preserve the target account`,
      );
    } finally {
      if (change === "password rotation") {
        await authContext.internalAdapter.updatePassword(
          authUserId,
          originalHash,
        );
      }
    }
  }
}
