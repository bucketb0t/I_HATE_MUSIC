import { betterAuth } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { nextCookies } from "better-auth/next-js";
import type {
  StoredUser,
  UserReader,
} from "@/backend/database/users/read/read-users";
import {
  USERNAME_TAKEN_MESSAGE,
  type UserWriter,
} from "@/backend/database/users/write/write-users";
import {
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  requireValidPassword,
} from "@/shared/account-policy";
import {
  requireValidEmail,
  requireValidUsername,
  toLookupValue,
} from "@/backend/database/users/validation/validate-user-input";
import { createAccountManagement } from "./account-management";
import { createAdministrationManagement } from "./administration-management";
import type { OwnerSetupContext } from "@/backend/ownership/owner-setup-context";

type AuthenticationDatabase = NonNullable<
  Parameters<typeof betterAuth>[0]["database"]
>;

export interface AuthenticationConfiguration {
  appName: string;
  baseUrl: string;
  secret: string;
  silenceLogs: boolean;
}

export interface AuthenticationDependencies {
  configuration: AuthenticationConfiguration;
  database: AuthenticationDatabase;
  ownerSetupContext: OwnerSetupContext;
  userReader: Pick<
    UserReader,
    | "getUserByAuthProviderId"
    | "getUserByEmail"
    | "getUserByUsername"
    | "searchUsers"
  >;
  userWriter: Pick<
    UserWriter,
    | "createNormalUserAfterSignup"
    | "createOrLinkOwnerAfterSignup"
    | "recoverFailedSignup"
    | "closeConfirmedAccount"
    | "updateUsername"
    | "disableUser"
    | "reactivateUser"
    | "setUserRole"
    | "transferConfirmedOwnership"
  >;
}

/** Build Better Auth from explicit configuration and project account capabilities. */
export function createAuthentication(dependencies: AuthenticationDependencies) {
  const { configuration, database, ownerSetupContext, userReader, userWriter } =
    dependencies;

  function isOwnerSetupIdentity(email: string, username: string): boolean {
    const ownerSetupIdentity = ownerSetupContext.getIdentity();

    return (
      ownerSetupIdentity !== null &&
      requireValidEmail(ownerSetupIdentity.email).toLowerCase() ===
        requireValidEmail(email).toLowerCase() &&
      requireValidUsername(ownerSetupIdentity.username).toLowerCase() ===
        requireValidUsername(username).toLowerCase()
    );
  }

  const authentication = betterAuth({
    appName: configuration.appName,
    baseURL: configuration.baseUrl,
    disabledPaths: ["/update-user", "/delete-user"],
    logger: {
      disabled: configuration.silenceLogs,
    },
    secret: configuration.secret,
    database,
    rateLimit: { storage: "database" },
    emailAndPassword: {
      enabled: true,
      minPasswordLength: PASSWORD_MIN_LENGTH,
      maxPasswordLength: PASSWORD_MAX_LENGTH,
      autoSignIn: true,
    },
    hooks: {
      before: createAuthMiddleware(async (context) => {
        const password =
          context.path === "/sign-up/email"
            ? context.body?.password
            : context.path === "/change-password" ||
                context.path === "/reset-password"
              ? context.body?.newPassword
              : undefined;

        if (typeof password !== "string") {
          return;
        }

        try {
          requireValidPassword(password);
        } catch (error) {
          throw new APIError("BAD_REQUEST", {
            message:
              error instanceof Error
                ? error.message
                : "Enter a valid password.",
          });
        }
      }),
    },
    databaseHooks: {
      user: {
        create: {
          before: async (user) => {
            let email: string;
            let username: string;
            try {
              email = requireValidEmail(user.email);
              username = requireValidUsername(String(user.name ?? ""));
            } catch (error) {
              throw new APIError("BAD_REQUEST", {
                message:
                  error instanceof Error
                    ? error.message
                    : "Enter a valid email and username.",
              });
            }
            const isOwnerSetup = isOwnerSetupIdentity(email, username);
            const existingEmailUser = await userReader.getUserByEmail(email);

            if (
              existingEmailUser &&
              !(
                isOwnerSetup &&
                existingEmailUser.role === "owner" &&
                existingEmailUser.status === "active" &&
                existingEmailUser.auth_provider_user_id === null
              )
            ) {
              throw new Error("Email is already registered.");
            }

            const existingUsernameUser =
              await userReader.getUserByUsername(username);
            if (
              existingUsernameUser &&
              existingUsernameUser.id !== existingEmailUser?.id
            ) {
              throw new APIError("CONFLICT", {
                message: USERNAME_TAKEN_MESSAGE,
              });
            }

            return {
              data: {
                ...user,
                email,
                name: username,
              },
            };
          },
          after: async (user) => {
            const username = String(user.name ?? "");
            const isOwnerSetup = isOwnerSetupIdentity(user.email, username);
            const createProjectUser = isOwnerSetup
              ? userWriter.createOrLinkOwnerAfterSignup
              : userWriter.createNormalUserAfterSignup;

            try {
              await createProjectUser({
                authProviderUserId: user.id,
                email: user.email,
                username,
              });
            } catch (profileError) {
              let savedProfile: StoredUser | null;
              try {
                savedProfile = await userWriter.recoverFailedSignup(user.id);
              } catch (recoveryError) {
                throw new AggregateError(
                  [profileError, recoveryError],
                  "Signup failed and the saved account state could not be resolved.",
                );
              }

              if (
                savedProfile?.status === "active" &&
                savedProfile.role === (isOwnerSetup ? "owner" : "user") &&
                savedProfile.email_lookup === toLookupValue(user.email) &&
                savedProfile.username_lookup === toLookupValue(username)
              ) {
                return;
              }

              if (
                !savedProfile &&
                profileError instanceof Error &&
                profileError.message === USERNAME_TAKEN_MESSAGE
              ) {
                throw new APIError("CONFLICT", {
                  message: USERNAME_TAKEN_MESSAGE,
                });
              }
              throw profileError;
            }
          },
        },
      },
      session: {
        create: {
          before: async (session, context) => {
            const projectUser = await userReader.getUserByAuthProviderId(
              session.userId,
            );

            if (
              !projectUser &&
              (context?.path === "/sign-up/email" ||
                ownerSetupContext.getIdentity())
            ) {
              return;
            }

            if (!projectUser || projectUser.status !== "active") {
              throw new APIError("FORBIDDEN", {
                message: "User account is not active.",
              });
            }
          },
        },
      },
    },
    plugins: [
      createAccountManagement({ userReader, userWriter }),
      createAdministrationManagement({ userReader, userWriter }),
      nextCookies(),
    ],
  });

  return authentication;
}
