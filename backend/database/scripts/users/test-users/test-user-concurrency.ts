import { authUserLifecycle } from "../../../../authentication/auth-user-lifecycle";
import type { StoredUser, UserReader } from "../../../users/read/read-users";
import {
  createUserWriter,
  OWNER_LOGIN_REQUIRED_MESSAGE,
  USER_ACCOUNT_CHANGED_MESSAGE,
  type UserWriter,
} from "../../../users/write/write-users";
import type { UserDatabaseTestContext } from "./test-user-context";
import { assert, assertRejectsWithMessage } from "./test-user-helpers";

function createStaleUserWriter(
  context: Pick<UserDatabaseTestContext, "turso" | "userReads">,
  staleUser: StoredUser,
): UserWriter {
  const staleUserReader: UserReader = {
    ...context.userReads,
    getUserById: async (userId: string) =>
      userId === staleUser.id
        ? staleUser
        : context.userReads.getUserById(userId),
  };

  return createUserWriter({
    database: context.turso,
    userReader: staleUserReader,
    authUserLifecycle,
  });
}

async function advanceUserVersion(
  context: Pick<UserDatabaseTestContext, "turso">,
  user: StoredUser,
): Promise<void> {
  const updateResult = await context.turso.execute({
    sql: `
      UPDATE users
      SET updated_at = updated_at
      WHERE id = ?
        AND EXISTS (
          SELECT 1 FROM user_revisions WHERE user_id = users.id AND revision = ?
        )
    `,
    args: [user.id, user.revision],
  });

  assert(
    updateResult.rowsAffected === 1,
    "the concurrency test should advance the stored user version",
  );
}

/** Verify that stale account changes are rejected without side effects. */
export async function testUserChangeConcurrency(
  context: UserDatabaseTestContext,
  owner: StoredUser,
): Promise<void> {
  const { auth, userReads, userWrites, testRunId } = context;
  const legacyRow = await context.turso.execute({
    sql: "SELECT * FROM users WHERE id = ?",
    args: [owner.id],
  });
  assert(
    legacyRow.rows[0] !== undefined && !("revision" in legacyRow.rows[0]),
    "the revision migration should preserve the older app's user row shape",
  );
  const email = `${testRunId}-concurrent-status@example.com`;
  const password = "Concurrent-status-password-123";

  const signup = await auth.api.signUpEmail({
    body: {
      email,
      name: `${testRunId}-concurrent-status`,
      password,
    },
  });

  const activeUser = await userReads.getUserByAuthProviderId(signup.user.id);

  assert(
    activeUser !== null,
    "concurrency test signup should create a project user",
  );

  const reactivatedUser = await testLinkedStatusChangeSafety(
    context,
    owner.id,
    activeUser,
    signup.user.id,
  );
  const restoredUser = await testRoleChangeSafety(
    context,
    owner.id,
    reactivatedUser,
  );
  await testOwnershipTransferSafety(context, owner.id, restoredUser);
  await testStatusActorSafety(context, owner.id, restoredUser.id);

  await userWrites.deleteUser({
    currentUserId: owner.id,
    targetUserId: restoredUser.id,
  });
  await testUnlinkedDisableSafety(context, owner.id);
}

async function testLinkedStatusChangeSafety(
  context: UserDatabaseTestContext,
  ownerId: string,
  activeUser: StoredUser,
  authUserId: string,
): Promise<StoredUser> {
  const { authContext, userReads, userWrites } = context;
  const originalSessionCount = (
    await authContext.internalAdapter.listSessions(authUserId)
  ).length;

  assert(
    originalSessionCount > 0,
    "concurrency test signup should begin with an auth session",
  );

  await advanceUserVersion(context, activeUser);

  const staleActiveWriter = createStaleUserWriter(context, activeUser);

  await assertRejectsWithMessage(
    () =>
      staleActiveWriter.disableUser({
        currentUserId: ownerId,
        targetUserId: activeUser.id,
      }),
    USER_ACCOUNT_CHANGED_MESSAGE,
    "stale disable requests should be rejected",
  );

  const userAfterStaleDisable = await userReads.getUserById(activeUser.id);

  assert(
    userAfterStaleDisable?.status === "active",
    "a stale disable request should leave the user active",
  );

  assert(
    (await authContext.internalAdapter.listSessions(authUserId)).length ===
      originalSessionCount,
    "a stale disable request should preserve existing sessions",
  );

  await userWrites.disableUser({
    currentUserId: ownerId,
    targetUserId: activeUser.id,
  });

  const disabledUser = await userReads.getUserById(activeUser.id);

  assert(
    disabledUser?.status === "disabled",
    "the current disable request should still succeed",
  );

  await advanceUserVersion(context, disabledUser);

  const staleDisabledWriter = createStaleUserWriter(context, disabledUser);

  await assertRejectsWithMessage(
    () =>
      staleDisabledWriter.reactivateUser({
        currentUserId: ownerId,
        targetUserId: disabledUser.id,
      }),
    USER_ACCOUNT_CHANGED_MESSAGE,
    "stale reactivation requests should be rejected",
  );

  const userAfterStaleReactivation = await userReads.getUserById(
    disabledUser.id,
  );

  assert(
    userAfterStaleReactivation?.status === "disabled",
    "a stale reactivation request should leave the user disabled",
  );

  const reactivatedUser = await userWrites.reactivateUser({
    currentUserId: ownerId,
    targetUserId: disabledUser.id,
  });

  assert(
    reactivatedUser.status === "active",
    "the current reactivation request should still succeed",
  );

  return reactivatedUser;
}

async function testRoleChangeSafety(
  context: UserDatabaseTestContext,
  ownerId: string,
  reactivatedUser: StoredUser,
): Promise<StoredUser> {
  const { userReads, userWrites } = context;

  await advanceUserVersion(context, reactivatedUser);

  const staleTargetRoleWriter = createStaleUserWriter(context, reactivatedUser);

  await assertRejectsWithMessage(
    () =>
      staleTargetRoleWriter.setUserRole({
        currentOwnerId: ownerId,
        targetUserId: reactivatedUser.id,
        targetRole: "admin",
      }),
    USER_ACCOUNT_CHANGED_MESSAGE,
    "role changes based on a stale target should be rejected",
  );

  const userAfterStaleTargetRoleChange = await userReads.getUserById(
    reactivatedUser.id,
  );

  assert(
    userAfterStaleTargetRoleChange?.role === "user",
    "a stale target should keep its current role",
  );

  const sameClockWriter = createUserWriter({
    database: context.turso,
    userReader: userReads,
    authUserLifecycle,
    getCurrentTime: () => userAfterStaleTargetRoleChange.updated_at,
  });
  const promotedUser = await sameClockWriter.setUserRole({
    currentOwnerId: ownerId,
    targetUserId: reactivatedUser.id,
    targetRole: "admin",
  });

  assert(
    promotedUser.role === "admin",
    "a current role change should still succeed",
  );
  assert(
    promotedUser.updated_at === userAfterStaleTargetRoleChange.updated_at &&
      promotedUser.revision === userAfterStaleTargetRoleChange.revision + 1,
    "a write should advance the revision even when the clock does not advance",
  );

  const currentOwner = await userReads.getUserById(ownerId);

  assert(
    currentOwner !== null,
    "the concurrency test owner should still exist",
  );

  await advanceUserVersion(context, currentOwner);

  const staleOwnerRoleWriter = createStaleUserWriter(context, currentOwner);

  await assertRejectsWithMessage(
    () =>
      staleOwnerRoleWriter.setUserRole({
        currentOwnerId: ownerId,
        targetUserId: promotedUser.id,
        targetRole: "user",
      }),
    USER_ACCOUNT_CHANGED_MESSAGE,
    "role changes authorized by a stale owner should be rejected",
  );

  const userAfterStaleOwnerRoleChange = await userReads.getUserById(
    promotedUser.id,
  );

  assert(
    userAfterStaleOwnerRoleChange?.role === "admin",
    "a stale owner should not change the target role",
  );

  const restoredUser = await userWrites.setUserRole({
    currentOwnerId: ownerId,
    targetUserId: promotedUser.id,
    targetRole: "user",
  });

  assert(
    restoredUser.role === "user",
    "a role change authorized by the current owner should succeed",
  );

  return restoredUser;
}

async function testOwnershipTransferSafety(
  context: UserDatabaseTestContext,
  ownerId: string,
  targetUser: StoredUser,
): Promise<void> {
  const { authContext, userReads, userWrites } = context;
  const currentOwner = await userReads.getOwner();

  assert(
    currentOwner?.id === ownerId,
    "the transfer test should begin with the original owner",
  );

  const cases = [
    { changedAccount: "target", snapshot: targetUser },
    { changedAccount: "owner", snapshot: currentOwner },
  ];
  const transfer = { currentOwnerId: ownerId, targetUserId: targetUser.id };

  for (const { changedAccount, snapshot } of cases) {
    await advanceUserVersion(context, snapshot);
    const writer = createStaleUserWriter(context, snapshot);

    await assertRejectsWithMessage(
      () => writer.transferOwnership(transfer),
      USER_ACCOUNT_CHANGED_MESSAGE,
      `ownership transfer should reject a stale ${changedAccount}`,
    );

    const ownerAfterTransfer = await userReads.getOwner();
    const targetAfterTransfer = await userReads.getUserById(targetUser.id);

    assert(
      ownerAfterTransfer?.id === ownerId,
      `a stale ${changedAccount} should not change who owns the site`,
    );
    assert(
      targetAfterTransfer?.role === targetUser.role,
      `a stale ${changedAccount} should not change the target role`,
    );
  }

  const closeSnapshot = await userReads.getUserById(targetUser.id);
  assert(closeSnapshot !== null, "the future owner should still exist");
  await userWrites.transferOwnership(transfer);
  const staleClosingWriter = createStaleUserWriter(context, closeSnapshot);

  await assertRejectsWithMessage(
    () =>
      staleClosingWriter.deleteUser({
        currentUserId: targetUser.id,
        targetUserId: targetUser.id,
      }),
    USER_ACCOUNT_CHANGED_MESSAGE,
    "a pending account closure should stop if the account becomes the owner",
  );
  const newOwner = await userReads.getOwner();
  assert(
    newOwner?.id === targetUser.id &&
      newOwner.status === "active" &&
      newOwner.auth_provider_user_id !== null,
    "rejected closure should keep the new owner active and linked",
  );
  assert(
    (await authContext.internalAdapter.findCredentialAccount(
      newOwner.auth_provider_user_id,
    )) !== null,
    "rejected closure should preserve the new owner's credentials",
  );
  await userWrites.transferOwnership({
    currentOwnerId: targetUser.id,
    targetUserId: ownerId,
  });
  await userWrites.setUserRole({
    currentOwnerId: ownerId,
    targetUserId: targetUser.id,
    targetRole: "user",
  });
}

async function testStatusActorSafety(
  context: UserDatabaseTestContext,
  ownerId: string,
  targetUserId: string,
): Promise<void> {
  const { auth, userReads, userWrites, testRunId } = context;
  const username = `${testRunId}-status-actor`;
  const signup = await auth.api.signUpEmail({
    body: {
      email: `${username}@example.com`,
      name: username,
      password: "Status-actor-password-123",
    },
  });
  const manager = await userReads.getUserByAuthProviderId(signup.user.id);
  assert(manager !== null, "the status actor test should have a project user");
  const admin = await userWrites.setUserRole({
    currentOwnerId: ownerId,
    targetUserId: manager.id,
    targetRole: "admin",
  });
  await userWrites.setUserRole({
    currentOwnerId: ownerId,
    targetUserId: admin.id,
    targetRole: "user",
  });

  const staleAdmin = createStaleUserWriter(context, admin);
  const adminAction = { currentUserId: admin.id, targetUserId };
  const ownerAction = { currentUserId: ownerId, targetUserId };
  await assertRejectsWithMessage(
    () => staleAdmin.disableUser(adminAction),
    USER_ACCOUNT_CHANGED_MESSAGE,
    "a demoted administrator should not finish an in-progress disable",
  );
  assert(
    (await userReads.getUserById(targetUserId))?.status === "active",
    "the rejected disable should leave the target active",
  );

  await userWrites.disableUser(ownerAction);
  await assertRejectsWithMessage(
    () => staleAdmin.reactivateUser(adminAction),
    USER_ACCOUNT_CHANGED_MESSAGE,
    "a demoted administrator should not finish an in-progress reactivation",
  );
  assert(
    (await userReads.getUserById(targetUserId))?.status === "disabled",
    "the rejected reactivation should leave the target disabled",
  );

  await userWrites.reactivateUser(ownerAction);
  await userWrites.deleteUser({
    currentUserId: ownerId,
    targetUserId: admin.id,
  });
}

async function testUnlinkedDisableSafety(
  context: UserDatabaseTestContext,
  ownerId: string,
): Promise<void> {
  const { turso, userReads, userWrites, testRunId } = context;
  const userId = `${testRunId}-unlinked-disable`;
  const email = `${userId}@example.com`;
  const now = Date.now();

  await turso.execute({
    sql: `
      INSERT INTO users (
        id, email, email_lookup, username, username_lookup, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `,
    args: [userId, email, email, userId, userId, now, now],
  });

  const unlinkedUser = await userReads.getUserById(userId);
  assert(
    unlinkedUser?.auth_provider_user_id === null,
    "the disable test should begin with an unlinked profile",
  );
  await assertRejectsWithMessage(
    () =>
      userWrites.transferOwnership({
        currentOwnerId: ownerId,
        targetUserId: userId,
      }),
    OWNER_LOGIN_REQUIRED_MESSAGE,
    "ownership transfer should require a linked login",
  );
  assert(
    (await userReads.getOwner())?.id === ownerId &&
      (await userReads.getUserById(userId))?.role === "user",
    "the rejected transfer should preserve both account roles",
  );

  await advanceUserVersion(context, unlinkedUser);
  const writer = createStaleUserWriter(context, unlinkedUser);
  const input = { currentUserId: ownerId, targetUserId: userId };

  await assertRejectsWithMessage(
    () => writer.disableUser(input),
    USER_ACCOUNT_CHANGED_MESSAGE,
    "disabling should reject a stale unlinked profile",
  );
  assert(
    (await userReads.getUserById(userId))?.status === "active",
    "a rejected disable should leave the unlinked profile active",
  );

  const disabledUser = await userWrites.disableUser(input);
  assert(
    disabledUser.status === "disabled" &&
      disabledUser.auth_provider_user_id === null,
    "a fresh request should disable an unlinked profile without linking it",
  );

  await userWrites.deleteUser(input);
}
