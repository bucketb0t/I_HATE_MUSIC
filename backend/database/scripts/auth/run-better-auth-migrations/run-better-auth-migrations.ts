import { pathToFileURL } from "node:url";
import { getMigrations } from "better-auth/db/migration";
import { loadEnvConfig } from "@next/env";

/** Apply Better Auth's schema, then protect session creation at the database boundary. */
export async function runBetterAuthMigrationsScript(): Promise<void> {
  loadEnvConfig(process.cwd());
  const { auth } = await import("../../../../authentication/auth");
  const { turso } = await import("../../../database-module");
  const { runMigrations } = await getMigrations(auth.options);

  await runMigrations();
  await turso.execute(`
    CREATE TRIGGER IF NOT EXISTS reject_inactive_user_sessions
    BEFORE INSERT ON session
    WHEN NOT EXISTS (SELECT 1 FROM "user" WHERE id = NEW."userId")
      OR EXISTS (
        SELECT 1 FROM users
        WHERE auth_provider_user_id = NEW."userId" AND status <> 'active'
      )
    BEGIN
      SELECT RAISE(ABORT, 'User account is not active.');
    END
  `);
  console.log("Better Auth migrations finished.");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  runBetterAuthMigrationsScript().catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
}
