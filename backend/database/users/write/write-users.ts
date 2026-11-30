import { randomUUID } from "node:crypto";
import type { Client, Transaction } from "@libsql/client";
import type {
  AuthUserLifecycle,
  VerifiedPasswordSession,
} from "@/backend/authentication/auth-user-lifecycle";
import {
  requireActiveUser,
  requireCanManageUser,
  requireStoredUser,
} from "../permissions/user-permissions";
import {
  createUserReader,
  type StoredUser,
  type UserReader,
  type UserRole,
} from "../read/read-users";
import {
  getDeletedEmailLookup,
  requireValidEmail,
  requireValidUsername,
  toLookupValue,
} from "../validation/validate-user-input";

/* Derive acting user IDs from the authenticated server session, never from browser input. */

export const USER_ACCOUNT_CHANGED_MESSAGE =
  "User account changed. Refresh and try again.";
export const OWNER_DELETION_MESSAGE =
  "Transfer ownership before deleting the owner account.";
export const OWNER_LOGIN_REQUIRED_MESSAGE =
  "The new owner must have a linked password login.";
export const PASSWORD_SESSION_CHANGED_MESSAGE =
  "Your session or password changed. Sign in again and retry.";
export const USERNAME_TAKEN_MESSAGE = "Username is already registered.";

const matchingRevision = `EXISTS (
  SELECT 1 FROM user_revisions WHERE user_id = users.id AND revision = ?
)`;

export interface UpdateUsernameInput {
  currentUserId: string;
  username: string;
}

export interface DisableUserInput {
  currentUserId: string;
  targetUserId: string;
}

export interface DeleteUserInput {
  currentUserId: string;
  targetUserId: string;
}

export interface CloseConfirmedAccountInput {
  currentUserId: string;
  proof: VerifiedPasswordSession;
}

export interface ReactivateUserInput {
  currentUserId: string;
  targetUserId: string;
}

export interface TransferOwnershipInput {
  currentOwnerId: string;
  targetUserId: string;
}

export interface TransferConfirmedOwnershipInput extends TransferOwnershipInput {
  proof: VerifiedPasswordSession;
}

export interface CreateNormalUserAfterSignupInput {
  authProviderUserId: string;
  email: string;
  username: string;
}

export interface CreateOrLinkOwnerAfterSignupInput {
  authProviderUserId: string;
  email: string;
  username: string;
}

export type AssignableUserRole = Exclude<UserRole, "owner">;

export interface SetUserRoleInput {
  currentOwnerId: string;
  targetUserId: string;
  targetRole: AssignableUserRole;
}

export interface UserWriter {
  createOrLinkOwnerAfterSignup(
    input: CreateOrLinkOwnerAfterSignupInput,
  ): Promise<StoredUser>;
  createNormalUserAfterSignup(
    input: CreateNormalUserAfterSignupInput,
  ): Promise<StoredUser>;
  recoverFailedSignup(authProviderUserId: string): Promise<StoredUser | null>;
  updateUsername(input: UpdateUsernameInput): Promise<StoredUser>;
  disableUser(input: DisableUserInput): Promise<StoredUser>;
  deleteUser(input: DeleteUserInput): Promise<StoredUser>;
  closeConfirmedAccount(input: CloseConfirmedAccountInput): Promise<StoredUser>;
  reactivateUser(input: ReactivateUserInput): Promise<StoredUser>;
  transferOwnership(input: TransferOwnershipInput): Promise<StoredUser>;
  transferConfirmedOwnership(
    input: TransferConfirmedOwnershipInput,
  ): Promise<StoredUser>;
  setUserRole(input: SetUserRoleInput): Promise<StoredUser>;
}

export interface CreateUserWriterDependencies {
  database: Pick<Client, "execute" | "transaction">;
  userReader: UserReader;
  authUserLifecycle: AuthUserLifecycle;
  generateId?: () => string;
  getCurrentTime?: () => number;
}

async function readChangedUser(
  transaction: Transaction,
  userId: string,
  rowsAffected: number,
  errorMessage = USER_ACCOUNT_CHANGED_MESSAGE,
): Promise<StoredUser> {
  if (rowsAffected !== 1) {
    throw new Error(errorMessage);
  }
  const user = await createUserReader(transaction).getUserById(userId);
  return requireStoredUser(user, "Written user was not found.");
}

async function requireUnchangedUser(
  transaction: Transaction,
  user: StoredUser,
): Promise<void> {
  const result = await transaction.execute({
    sql: `
      SELECT 1 FROM users_with_revision
      WHERE id = ? AND revision = ? AND status = ? AND role = ?
        AND auth_provider_user_id IS ?
    `,
    args: [
      user.id,
      user.revision,
      user.status,
      user.role,
      user.auth_provider_user_id,
    ],
  });

  if (result.rows.length !== 1) {
    throw new Error(USER_ACCOUNT_CHANGED_MESSAGE);
  }
}

/** Create user commands from explicit storage, lifecycle, ID, and clock dependencies. */
export function createUserWriter(
  dependencies: CreateUserWriterDependencies,
): UserWriter {
  const {
    database: turso,
    userReader,
    authUserLifecycle,
    generateId = randomUUID,
    getCurrentTime = Date.now,
  } = dependencies;
  const { getUserByAuthProviderId, getUserById, getOwner } = userReader;
  const {
    deleteAuthUser,
    hasPasswordLogin,
    isCurrentPasswordSession,
    revokeSessions,
  } = authUserLifecycle;

  async function requireCurrentPasswordSession(
    transaction: Transaction,
    user: StoredUser,
    proof: VerifiedPasswordSession,
  ): Promise<void> {
    if (
      user.auth_provider_user_id !== proof.authUserId ||
      !(await isCurrentPasswordSession(transaction, proof))
    ) {
      throw new Error(PASSWORD_SESSION_CHANGED_MESSAGE);
    }
  }

  async function withWriteTransaction<Result>(
    action: (transaction: Transaction) => Promise<Result>,
  ): Promise<Result> {
    const transaction = await turso.transaction("write");
    try {
      const result = await action(transaction);
      await transaction.commit();
      return result;
    } catch (error) {
      if (!transaction.closed) {
        await transaction.rollback();
      }
      throw error;
    } finally {
      transaction.close();
    }
  }

  async function insertSignupProfile(
    { authProviderUserId, email, username }: CreateNormalUserAfterSignupInput,
    role: "user" | "owner",
  ): Promise<StoredUser> {
    const userId = generateId();
    const now = getCurrentTime();

    return withWriteTransaction(async (transaction) => {
      const reader = createUserReader(transaction);
      const existingUser =
        await reader.getUserByAuthProviderId(authProviderUserId);
      if (existingUser) {
        if (existingUser.role !== role) {
          throw new Error(
            "Auth account is already linked to a user with a different role.",
          );
        }
        return existingUser;
      }
      if (await reader.getUserByEmail(email)) {
        throw new Error("Email is already registered.");
      }
      if (await reader.getUserByUsername(username)) {
        throw new Error(USERNAME_TAKEN_MESSAGE);
      }

      const result = await transaction.execute({
        sql: `
          INSERT INTO users (
            id, auth_provider_user_id, email, email_lookup, username,
            username_lookup, role, status, created_at, updated_at
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
        `,
        args: [
          userId,
          authProviderUserId,
          email,
          toLookupValue(email),
          username,
          toLookupValue(username),
          role,
          now,
          now,
        ],
      });

      return readChangedUser(transaction, userId, result.rowsAffected);
    });
  }

  /** Create or link the first owner profile within the trusted owner setup context. */
  async function createOrLinkOwnerAfterSignup(
    input: CreateOrLinkOwnerAfterSignupInput,
  ): Promise<StoredUser> {
    const authProviderUserId = input.authProviderUserId.trim();

    if (!authProviderUserId) {
      throw new Error("Auth provider user id is required.");
    }

    const linkedUser = await getUserByAuthProviderId(authProviderUserId);
    if (linkedUser) {
      if (linkedUser.role !== "owner") {
        throw new Error("Auth account is already linked to a non-owner user.");
      }

      return linkedUser;
    }

    const email = requireValidEmail(input.email);
    const username = requireValidUsername(input.username);
    const emailLookup = toLookupValue(email);
    const usernameLookup = toLookupValue(username);
    const existingOwner = await getOwner();

    if (existingOwner) {
      if (
        existingOwner.status !== "active" ||
        existingOwner.email_lookup !== emailLookup ||
        existingOwner.username_lookup !== usernameLookup
      ) {
        throw new Error(
          "Owner setup identity does not match the existing owner.",
        );
      }

      if (
        existingOwner.auth_provider_user_id &&
        existingOwner.auth_provider_user_id !== authProviderUserId
      ) {
        throw new Error("Owner is already linked to another auth account.");
      }

      const now = getCurrentTime();
      return withWriteTransaction(async (transaction) => {
        const result = await transaction.execute({
          sql: `
            UPDATE users
            SET auth_provider_user_id = ?, updated_at = MAX(?, updated_at)
            WHERE id = ? AND auth_provider_user_id IS NULL
              AND role = 'owner' AND status = 'active' AND ${matchingRevision}
          `,
          args: [
            authProviderUserId,
            now,
            existingOwner.id,
            existingOwner.revision,
          ],
        });

        return readChangedUser(
          transaction,
          existingOwner.id,
          result.rowsAffected,
        );
      });
    }

    return insertSignupProfile(
      { authProviderUserId, email, username },
      "owner",
    );
  }

  /** Link successful auth signups to active project profiles with the fixed user role. */
  async function createNormalUserAfterSignup(
    input: CreateNormalUserAfterSignupInput,
  ): Promise<StoredUser> {
    const authProviderUserId = input.authProviderUserId.trim();

    if (!authProviderUserId) {
      throw new Error("Auth provider user id is required.");
    }

    const existingAuthUser = await getUserByAuthProviderId(authProviderUserId);

    /* Repeated signup hooks must not create duplicate profiles. */
    if (existingAuthUser) {
      return existingAuthUser;
    }

    const email = requireValidEmail(input.email);
    const username = requireValidUsername(input.username);

    return insertSignupProfile({ authProviderUserId, email, username }, "user");
  }

  /** Check the committed profile before compensating for a failed signup. */
  async function recoverFailedSignup(
    authProviderUserId: string,
  ): Promise<StoredUser | null> {
    return withWriteTransaction(async (transaction) => {
      const profile =
        await createUserReader(transaction).getUserByAuthProviderId(
          authProviderUserId,
        );
      if (profile) {
        return profile;
      }
      await deleteAuthUser(transaction, authProviderUserId);
      return null;
    });
  }

  /** Self-service username update; enforce validation and uniqueness. */
  async function updateUsername(
    input: UpdateUsernameInput,
  ): Promise<StoredUser> {
    const currentUser = requireActiveUser(
      requireStoredUser(
        await getUserById(input.currentUserId),
        "Current user was not found.",
      ),
    );

    const cleanedUsername = requireValidUsername(input.username);
    const usernameLookup = toLookupValue(cleanedUsername);
    const now = getCurrentTime();

    return withWriteTransaction(async (transaction) => {
      const existingUsername = await transaction.execute({
        sql: "SELECT id FROM users WHERE username_lookup = ? AND id != ? LIMIT 1",
        args: [usernameLookup, currentUser.id],
      });

      if (existingUsername.rows.length > 0) {
        throw new Error(USERNAME_TAKEN_MESSAGE);
      }

      const updatedProfile = await transaction.execute({
        sql: `
        UPDATE users
        SET username = ?, username_lookup = ?, updated_at = MAX(?, updated_at)
        WHERE id = ? AND status = 'active' AND auth_provider_user_id IS ?
      `,
        args: [
          cleanedUsername,
          usernameLookup,
          now,
          currentUser.id,
          currentUser.auth_provider_user_id,
        ],
      });

      const updatedUser = await readChangedUser(
        transaction,
        currentUser.id,
        updatedProfile.rowsAffected,
        "User account is not active.",
      );

      /* Keep the auth display name and project username in the same transaction. */
      if (currentUser.auth_provider_user_id) {
        const updatedAuthUser = await transaction.execute({
          sql: 'UPDATE "user" SET name = ?, "updatedAt" = ? WHERE id = ?',
          args: [
            cleanedUsername,
            new Date(now).toISOString(),
            currentUser.auth_provider_user_id,
          ],
        });

        if (updatedAuthUser.rowsAffected !== 1) {
          throw new Error("Linked authentication user was not found.");
        }
      }

      return updatedUser;
    });
  }

  async function writeUserStatus(
    currentUser: StoredUser,
    targetUser: StoredUser,
    status: "active" | "disabled",
  ): Promise<StoredUser> {
    const now = getCurrentTime();

    return withWriteTransaction(async (transaction) => {
      await requireUnchangedUser(transaction, currentUser);
      const result = await transaction.execute({
        sql: `
          UPDATE users
          SET status = ?, updated_at = MAX(?, updated_at)
          WHERE id = ? AND status = ? AND role = ? AND ${matchingRevision}
            AND auth_provider_user_id IS ?
        `,
        args: [
          status,
          now,
          targetUser.id,
          targetUser.status,
          targetUser.role,
          targetUser.revision,
          targetUser.auth_provider_user_id,
        ],
      });
      const updatedUser = await readChangedUser(
        transaction,
        targetUser.id,
        result.rowsAffected,
      );

      if (status === "disabled" && updatedUser.auth_provider_user_id) {
        await revokeSessions(transaction, updatedUser.auth_provider_user_id);
      }

      return updatedUser;
    });
  }

  /** Disable without releasing email or username reservations; reactivation remains possible. */
  async function disableUser(input: DisableUserInput): Promise<StoredUser> {
    const currentUser = requireActiveUser(
      requireStoredUser(
        await getUserById(input.currentUserId),
        "Current user was not found.",
      ),
    );

    const targetUser = requireStoredUser(
      await getUserById(input.targetUserId),
      "Target user was not found.",
    );

    if (targetUser.status === "deleted") {
      throw new Error("Deleted users cannot be disabled.");
    }

    if (targetUser.status !== "active") {
      throw new Error("Only active users can be disabled.");
    }

    if (currentUser.id === targetUser.id && currentUser.role === "owner") {
      throw new Error("Transfer ownership before disabling the owner account.");
    }

    requireCanManageUser(currentUser, targetUser);
    return writeUserStatus(currentUser, targetUser, "disabled");
  }

  /**
   * Soft-delete and remove auth access. Release the email, reserve the username,
   * and prevent normal reactivation.
   */
  async function writeUserDeletion(
    input: DeleteUserInput,
    proof: VerifiedPasswordSession | null,
  ): Promise<StoredUser> {
    const currentUser = requireActiveUser(
      requireStoredUser(
        await getUserById(input.currentUserId),
        "Current user was not found.",
      ),
    );

    const targetUser = requireStoredUser(
      await getUserById(input.targetUserId),
      "Target user was not found.",
    );

    if (targetUser.status === "deleted") {
      throw new Error("User is already deleted.");
    }

    if (currentUser.id === targetUser.id && currentUser.role === "owner") {
      throw new Error(OWNER_DELETION_MESSAGE);
    }

    requireCanManageUser(currentUser, targetUser);

    const now = getCurrentTime();
    const deletedEmailLookup = getDeletedEmailLookup(targetUser.id, now);

    return withWriteTransaction(async (transaction) => {
      await requireUnchangedUser(transaction, currentUser);
      if (proof !== null) {
        await requireCurrentPasswordSession(transaction, currentUser, proof);
      }

      const result = await transaction.execute({
        sql: `
          UPDATE users
          SET auth_provider_user_id = NULL, email_lookup = ?, status = 'deleted',
            updated_at = MAX(?, updated_at)
          WHERE id = ? AND status = ? AND role = ? AND role <> 'owner'
            AND ${matchingRevision} AND auth_provider_user_id IS ?
        `,
        args: [
          deletedEmailLookup,
          now,
          targetUser.id,
          targetUser.status,
          targetUser.role,
          targetUser.revision,
          targetUser.auth_provider_user_id,
        ],
      });
      const deletedUser = await readChangedUser(
        transaction,
        targetUser.id,
        result.rowsAffected,
      );

      if (targetUser.auth_provider_user_id) {
        await deleteAuthUser(transaction, targetUser.auth_provider_user_id);
      }
      return deletedUser;
    });
  }

  /** Delete from a trusted internal caller. Self-service closure needs password proof. */
  function deleteUser(input: DeleteUserInput): Promise<StoredUser> {
    return writeUserDeletion(input, null);
  }

  function closeConfirmedAccount({
    currentUserId,
    proof,
  }: CloseConfirmedAccountInput): Promise<StoredUser> {
    return writeUserDeletion(
      { currentUserId, targetUserId: currentUserId },
      proof,
    );
  }

  /** Reactivate disabled accounts only; deleted identities have released their auth links. */
  async function reactivateUser(
    input: ReactivateUserInput,
  ): Promise<StoredUser> {
    const currentUser = requireActiveUser(
      requireStoredUser(
        await getUserById(input.currentUserId),
        "Current user was not found.",
      ),
    );

    const targetUser = requireStoredUser(
      await getUserById(input.targetUserId),
      "Target user was not found.",
    );

    if (targetUser.status !== "disabled") {
      throw new Error("Only disabled users can be reactivated.");
    }

    requireCanManageUser(currentUser, targetUser);
    return writeUserStatus(currentUser, targetUser, "active");
  }

  /** Transfer ownership atomically: demote the current owner to admin and promote the active target. */
  async function writeOwnershipTransfer(
    input: TransferOwnershipInput,
    proof: VerifiedPasswordSession | null,
  ): Promise<StoredUser> {
    const currentOwner = requireActiveUser(
      requireStoredUser(
        await getUserById(input.currentOwnerId),
        "Current owner was not found.",
      ),
    );

    if (currentOwner.role !== "owner") {
      throw new Error("Only the owner can transfer ownership.");
    }

    const targetUser = requireActiveUser(
      requireStoredUser(
        await getUserById(input.targetUserId),
        "Target user was not found.",
      ),
    );

    if (targetUser.id === currentOwner.id) {
      throw new Error("Ownership is already assigned to this user.");
    }

    const now = getCurrentTime();

    return withWriteTransaction(async (transaction) => {
      const demotion = await transaction.execute({
        sql: `
          UPDATE users
          SET role = 'admin', updated_at = MAX(?, updated_at)
          WHERE id = ?
            AND role = 'owner'
            AND status = 'active'
            AND ${matchingRevision}
        `,
        args: [now, currentOwner.id, currentOwner.revision],
      });

      if (demotion.rowsAffected !== 1) {
        throw new Error(USER_ACCOUNT_CHANGED_MESSAGE);
      }

      const promotion = await transaction.execute({
        sql: `
          UPDATE users
          SET role = 'owner', updated_at = MAX(?, updated_at)
          WHERE id = ?
            AND role = ?
            AND status = 'active'
            AND ${matchingRevision}
        `,
        args: [now, targetUser.id, targetUser.role, targetUser.revision],
      });

      const newOwner = await readChangedUser(
        transaction,
        targetUser.id,
        promotion.rowsAffected,
      );
      if (
        !newOwner.auth_provider_user_id ||
        !(await hasPasswordLogin(transaction, newOwner.auth_provider_user_id))
      ) {
        throw new Error(OWNER_LOGIN_REQUIRED_MESSAGE);
      }

      if (proof !== null) {
        await requireCurrentPasswordSession(transaction, currentOwner, proof);
      }

      return newOwner;
    });
  }

  /** Transfer ownership from a trusted internal caller. Browser requests need proof. */
  function transferOwnership(
    input: TransferOwnershipInput,
  ): Promise<StoredUser> {
    return writeOwnershipTransfer(input, null);
  }

  function transferConfirmedOwnership(
    input: TransferConfirmedOwnershipInput,
  ): Promise<StoredUser> {
    return writeOwnershipTransfer(input, input.proof);
  }

  /** Owner-only role changes for active non-owner accounts; ownership uses transferOwnership. */
  async function setUserRole(input: SetUserRoleInput): Promise<StoredUser> {
    const currentOwner = requireActiveUser(
      requireStoredUser(
        await getUserById(input.currentOwnerId),
        "Current owner was not found.",
      ),
    );

    if (currentOwner.role !== "owner") {
      throw new Error("Only the owner can change user roles.");
    }

    const targetUser = requireActiveUser(
      requireStoredUser(
        await getUserById(input.targetUserId),
        "Target user was not found.",
      ),
    );

    if (targetUser.role === "owner") {
      throw new Error("Use ownership transfer to change the owner.");
    }

    return withWriteTransaction(async (transaction) => {
      await requireUnchangedUser(transaction, currentOwner);
      if (targetUser.role === input.targetRole) {
        await requireUnchangedUser(transaction, targetUser);
        return targetUser;
      }

      const result = await transaction.execute({
        sql: `
          UPDATE users
          SET role = ?, updated_at = MAX(?, updated_at)
          WHERE id = ? AND status = 'active' AND role = ? AND ${matchingRevision}
        `,
        args: [
          input.targetRole,
          getCurrentTime(),
          targetUser.id,
          targetUser.role,
          targetUser.revision,
        ],
      });

      return readChangedUser(transaction, targetUser.id, result.rowsAffected);
    });
  }

  return Object.freeze({
    createOrLinkOwnerAfterSignup,
    createNormalUserAfterSignup,
    recoverFailedSignup,
    updateUsername,
    disableUser,
    deleteUser,
    closeConfirmedAccount,
    reactivateUser,
    transferOwnership,
    transferConfirmedOwnership,
    setUserRole,
  });
}
