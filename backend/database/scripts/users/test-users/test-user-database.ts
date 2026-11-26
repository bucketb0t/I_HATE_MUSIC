import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { createAdministrationManagement } from "../../../../authentication/administration-management";
import type { UserDatabaseTestContext } from "./test-user-context";
import { assert } from "./test-user-helpers";
import { testUserChangeConcurrency } from "./test-user-concurrency";
import {
  testAccountDeletion,
  testDisableFailureSafety,
  testDisableAndReactivate,
  testLinkedDeletionRollback,
  testUnlinkedProfileDeletion,
} from "./test-user-lifecycle";
import { testOwnerSetup } from "./test-owner-setup";
import { testAccountManagement } from "./test-account-management";
import { testUserReads } from "./test-user-reads";
import { testRolesAndOwnershipTransfer } from "./test-user-roles";
import {
  testCommittedSignupRecovery,
  testFailedSignupRecovery,
  testInvalidSignupProfileRollback,
  testNormalSignupAndProfile,
} from "./test-user-signup";

/**
 * Run integration scenarios against a disposable database.
 * Configure the environment before importing runtime database clients.
 */
export async function runUserDatabaseTests(): Promise<void> {
  const testDirectory = await mkdtemp(join(tmpdir(), "earth-in-sound-"));
  const databasePath = join(testDirectory, "test.db").replaceAll("\\", "/");

  process.env.TURSO_DATABASE_URL = `file:${databasePath}`;
  process.env.TURSO_AUTH_TOKEN = "local-test-token";
  process.env.BETTER_AUTH_SECRET =
    "earth-in-sound-test-secret-at-least-thirty-two-characters";
  process.env.BETTER_AUTH_URL = "http://localhost:3000";
  process.env.SILENCE_AUTHENTICATION_LOGS = "true";

  let closeConnections: (() => Promise<void>) | null = null;

  try {
    const [{ runProjectMigrationsScript }, { runBetterAuthMigrationsScript }] =
      await Promise.all([
        import("../../run-project-migrations/run-project-migrations"),
        import("../../auth/run-better-auth-migrations/run-better-auth-migrations"),
      ]);

    await runProjectMigrationsScript();
    await runProjectMigrationsScript();
    await runBetterAuthMigrationsScript();
    await runBetterAuthMigrationsScript();

    const [
      { auth },
      { ownerSetupContext },
      { betterAuthDatabase, turso },
      { userReader, userWriter },
    ] = await Promise.all([
      import("../../../../authentication/auth"),
      import("../../../../ownership/owner-setup-context"),
      import("../../../database-module"),
      import("../../../users/user-module"),
    ]);

    closeConnections = async () => {
      await betterAuthDatabase.destroy();
      turso.close();
    };

    const context: UserDatabaseTestContext = {
      auth,
      authContext: await auth.$context,
      runWithOwnerSetupContext: ownerSetupContext.run,
      turso,
      userReads: userReader,
      userWrites: userWriter,
      testRunId: randomUUID().slice(0, 8),
    };

    const owner = await testOwnerSetup(context);
    const adminStatusInput = createAdministrationManagement({
      userReader,
      userWriter,
    }).endpoints.updateAdministrativeUserStatus.options.body;
    assert(
      adminStatusInput.parse({
        targetUserId: ` ${owner.id} `,
        status: "disabled",
      }).targetUserId === owner.id &&
        !adminStatusInput.safeParse({ targetUserId: "   ", status: "disabled" })
          .success,
      "admin status requests should validate and compare a normalized user ID",
    );
    await testAccountManagement(context, owner);
    await testFailedSignupRecovery(context);
    await testCommittedSignupRecovery(context);
    await testInvalidSignupProfileRollback(context);
    const normalUser = await testNormalSignupAndProfile(context, owner);
    await testDisableFailureSafety(context, owner);
    await testUserChangeConcurrency(context, owner);
    await testDisableAndReactivate(context, owner, normalUser);
    await testUserReads(context, normalUser);
    const newOwner = await testRolesAndOwnershipTransfer(
      context,
      owner,
      normalUser,
    );
    await testLinkedDeletionRollback(context, newOwner);
    await testUnlinkedProfileDeletion(context, newOwner);
    await testAccountDeletion(context, newOwner);

    console.log("User and auth database tests passed.");
  } finally {
    await closeConnections?.();
    await rm(testDirectory, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  runUserDatabaseTests().catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
}
