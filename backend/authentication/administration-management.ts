import type { BetterAuthPlugin } from "better-auth";
import { z } from "zod";

import {
  APIError,
  createAuthEndpoint,
  sensitiveSessionMiddleware,
} from "better-auth/api";

import type {
  StoredUser,
  UserReader,
  UserRole,
  UserStatus,
} from "@/backend/database/users/read/read-users";
import {
  OWNER_LOGIN_REQUIRED_MESSAGE,
  PASSWORD_SESSION_CHANGED_MESSAGE,
  USER_ACCOUNT_CHANGED_MESSAGE,
  type UserWriter,
} from "@/backend/database/users/write/write-users";
import { PASSWORD_MAX_LENGTH } from "@/shared/account-policy";

const targetUserIdSchema = z.string().trim().min(1).max(128);
const administratorRequiredMessage = "Administrator access is required.";
const ownerRequiredMessage = "Owner access is required.";

type AdministrativeErrorStatus =
  "BAD_REQUEST" | "FORBIDDEN" | "NOT_FOUND" | "CONFLICT";

const administrativeWriteErrors = new Map<string, AdministrativeErrorStatus>([
  [USER_ACCOUNT_CHANGED_MESSAGE, "CONFLICT"],
  [PASSWORD_SESSION_CHANGED_MESSAGE, "CONFLICT"],
  ["Target user was not found.", "NOT_FOUND"],
  ["Current user was not found.", "FORBIDDEN"],
  ["Current owner was not found.", "FORBIDDEN"],
  ["User account is not active.", "FORBIDDEN"],
  ["You do not have permission to manage this user.", "FORBIDDEN"],
  ["Only the owner can change user roles.", "FORBIDDEN"],
  ["Only the owner can transfer ownership.", "FORBIDDEN"],
  ["Deleted users cannot be disabled.", "BAD_REQUEST"],
  ["Only active users can be disabled.", "BAD_REQUEST"],
  ["Only disabled users can be reactivated.", "BAD_REQUEST"],
  ["Use ownership transfer to change the owner.", "BAD_REQUEST"],
  ["Ownership is already assigned to this user.", "BAD_REQUEST"],
  [OWNER_LOGIN_REQUIRED_MESSAGE, "BAD_REQUEST"],
]);

export interface AdministrativeUserSummary {
  id: string;
  email: string;
  username: string;
  role: UserRole;
  status: UserStatus;
  authenticationLinked: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface AdministrationManagementDependencies {
  userReader: Pick<UserReader, "getUserByAuthProviderId" | "searchUsers">;
  userWriter: Pick<
    UserWriter,
    | "disableUser"
    | "reactivateUser"
    | "setUserRole"
    | "transferConfirmedOwnership"
  >;
}

/** Require an active owner or administrator account. */
export async function requireAdministrativeUser(
  userReader: Pick<UserReader, "getUserByAuthProviderId">,
  authProviderUserId: string,
): Promise<StoredUser> {
  const currentUser =
    await userReader.getUserByAuthProviderId(authProviderUserId);

  if (
    !currentUser ||
    currentUser.status !== "active" ||
    currentUser.role === "user"
  ) {
    throw new APIError("FORBIDDEN", {
      message: administratorRequiredMessage,
    });
  }

  return currentUser;
}

async function requireAdministrativeOwner(
  userReader: Pick<UserReader, "getUserByAuthProviderId">,
  authProviderUserId: string,
): Promise<StoredUser> {
  const currentUser = await requireAdministrativeUser(
    userReader,
    authProviderUserId,
  );
  if (currentUser.role !== "owner") {
    throw new APIError("FORBIDDEN", { message: ownerRequiredMessage });
  }
  return currentUser;
}

/** Expose only the account information needed by administrators. */
export function toAdministrativeUserSummary(
  user: StoredUser,
): AdministrativeUserSummary {
  return {
    id: user.id,
    email: user.email,
    username: user.username,
    role: user.role,
    status: user.status,
    authenticationLinked: user.auth_provider_user_id !== null,
    createdAt: user.created_at,
    updatedAt: user.updated_at,
  };
}

async function writeAdministrativeUser(
  write: () => Promise<StoredUser>,
  logger: { error(message: string, error: unknown): void },
  failureMessage: string,
): Promise<{ user: AdministrativeUserSummary }> {
  try {
    return { user: toAdministrativeUserSummary(await write()) };
  } catch (error) {
    if (error instanceof Error) {
      const status = administrativeWriteErrors.get(error.message);
      if (status) {
        throw new APIError(status, { message: error.message });
      }
    }
    logger.error(failureMessage, error);
    throw new APIError("INTERNAL_SERVER_ERROR", { message: failureMessage });
  }
}

/** Create protected administrative account endpoints. */
export function createAdministrationManagement(
  dependencies: AdministrationManagementDependencies,
) {
  const { userReader, userWriter } = dependencies;

  return {
    id: "project-administration" as const,

    rateLimit: [
      {
        pathMatcher: (path) => path === "/administration/users/search",
        window: 60,
        max: 30,
      },
      {
        pathMatcher: (path) => path === "/administration/users/status",
        window: 60,
        max: 10,
      },
      {
        pathMatcher: (path) => path === "/administration/users/role",
        window: 60,
        max: 10,
      },
      {
        pathMatcher: (path) =>
          path === "/administration/users/transfer-ownership",
        window: 300,
        max: 5,
      },
    ],

    endpoints: {
      searchAdministrativeUsers: createAuthEndpoint(
        "/administration/users/search",
        {
          method: "POST",
          body: z
            .object({
              searchText: z.string().min(1).max(320),
              limit: z.number().int().min(1).max(50).optional(),
            })
            .strict(),
          use: [sensitiveSessionMiddleware],
        },
        async (context) => {
          await requireAdministrativeUser(
            userReader,
            context.context.session.user.id,
          );

          const users = await userReader.searchUsers({
            searchText: context.body.searchText,
            limit: context.body.limit,
          });

          context.setHeader("Cache-Control", "no-store");

          return context.json({
            users: users.map(toAdministrativeUserSummary),
          });
        },
      ),

      updateAdministrativeUserStatus: createAuthEndpoint(
        "/administration/users/status",
        {
          method: "POST",
          body: z
            .object({
              targetUserId: targetUserIdSchema,
              status: z.enum(["active", "disabled"]),
            })
            .strict(),
          use: [sensitiveSessionMiddleware],
        },
        async (context) => {
          const currentUser = await requireAdministrativeUser(
            userReader,
            context.context.session.user.id,
          );

          if (currentUser.id === context.body.targetUserId) {
            throw new APIError("BAD_REQUEST", {
              message: "You cannot change your own status here.",
            });
          }

          const result = await writeAdministrativeUser(
            () =>
              context.body.status === "disabled"
                ? userWriter.disableUser({
                    currentUserId: currentUser.id,
                    targetUserId: context.body.targetUserId,
                  })
                : userWriter.reactivateUser({
                    currentUserId: currentUser.id,
                    targetUserId: context.body.targetUserId,
                  }),
            context.context.logger,
            "Could not update the user status. Please try again.",
          );
          context.setHeader("Cache-Control", "no-store");
          return context.json(result);
        },
      ),

      updateAdministrativeUserRole: createAuthEndpoint(
        "/administration/users/role",
        {
          method: "POST",
          body: z
            .object({
              targetUserId: targetUserIdSchema,
              role: z.enum(["admin", "user"]),
            })
            .strict(),
          use: [sensitiveSessionMiddleware],
        },
        async (context) => {
          const owner = await requireAdministrativeOwner(
            userReader,
            context.context.session.user.id,
          );
          const result = await writeAdministrativeUser(
            () =>
              userWriter.setUserRole({
                currentOwnerId: owner.id,
                targetUserId: context.body.targetUserId,
                targetRole: context.body.role,
              }),
            context.context.logger,
            "Could not update the user role. Please try again.",
          );
          context.setHeader("Cache-Control", "no-store");
          return context.json(result);
        },
      ),

      transferAdministrativeOwnership: createAuthEndpoint(
        "/administration/users/transfer-ownership",
        {
          method: "POST",
          body: z
            .object({
              targetUserId: targetUserIdSchema,
              currentPassword: z.string().min(1).max(PASSWORD_MAX_LENGTH),
              confirmation: z.literal("TRANSFER"),
            })
            .strict(),
          use: [sensitiveSessionMiddleware],
        },
        async (context) => {
          const { user, session } = context.context.session;
          const authUserId = user.id;
          const owner = await requireAdministrativeOwner(
            userReader,
            authUserId,
          );
          const credential =
            await context.context.internalAdapter.findCredentialAccount(
              authUserId,
            );
          const passwordHash = credential?.password;
          if (
            !credential ||
            !passwordHash ||
            !(await context.context.password.verify({
              hash: passwordHash,
              password: context.body.currentPassword,
            }))
          ) {
            throw new APIError("BAD_REQUEST", { message: "Invalid password" });
          }

          const result = await writeAdministrativeUser(
            () =>
              userWriter.transferConfirmedOwnership({
                currentOwnerId: owner.id,
                targetUserId: context.body.targetUserId,
                proof: {
                  authUserId,
                  sessionId: session.id,
                  credentialId: credential.id,
                  passwordHash,
                },
              }),
            context.context.logger,
            "Could not transfer ownership. Please try again.",
          );
          context.setHeader("Cache-Control", "no-store");
          return context.json(result);
        },
      ),
    },
  } satisfies BetterAuthPlugin;
}
