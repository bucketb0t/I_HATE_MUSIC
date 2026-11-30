import { spawn } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { TEST_OWNER } from "./fixtures/owner";

const projectRoot = process.cwd();
const testResultsRoot = resolve(projectRoot, "test-results");
const databaseDirectory = join(testResultsRoot, "e2e-database");
const databasePath = join(databaseDirectory, "test.db").replaceAll("\\", "/");
const serverPort = "3100";

/** Start an isolated Next.js server with a disposable database for browser auth tests. */
async function main(): Promise<void> {
  const relativeDatabaseDirectory = relative(
    testResultsRoot,
    databaseDirectory,
  );
  if (
    relativeDatabaseDirectory.startsWith("..") ||
    isAbsolute(relativeDatabaseDirectory)
  ) {
    throw new Error(
      "Refusing to prepare an E2E database outside test-results.",
    );
  }

  await rm(databaseDirectory, { recursive: true, force: true });
  await mkdir(databaseDirectory, { recursive: true });

  process.env.TURSO_DATABASE_URL = `file:${databasePath}`;
  process.env.TURSO_AUTH_TOKEN = "local-e2e-token";
  process.env.BETTER_AUTH_SECRET =
    "earth-in-sound-e2e-secret-at-least-thirty-two-characters";
  process.env.BETTER_AUTH_URL = `http://localhost:${serverPort}`;
  process.env.LOCAL_OWNER_EMAIL = TEST_OWNER.email;
  process.env.LOCAL_OWNER_USERNAME = TEST_OWNER.username;
  process.env.LOCAL_OWNER_PASSWORD = TEST_OWNER.password;
  process.env.SILENCE_AUTHENTICATION_LOGS = "true";
  process.env.NEXT_TELEMETRY_DISABLED = "1";

  const [
    { runProjectMigrationsScript },
    { runBetterAuthMigrationsScript },
    { runCreateOwnerScript },
  ] = await Promise.all([
    import("../../backend/database/scripts/run-project-migrations/run-project-migrations"),
    import("../../backend/database/scripts/auth/run-better-auth-migrations/run-better-auth-migrations"),
    import("../../backend/database/scripts/users/create-owner/create-owner"),
  ]);

  await runProjectMigrationsScript();
  await runBetterAuthMigrationsScript();
  await runCreateOwnerScript();

  const { betterAuthDatabase, turso } =
    await import("../../backend/database/database-module");
  await betterAuthDatabase.destroy();
  turso.close();

  const nextCliPath = join(
    projectRoot,
    "node_modules",
    "next",
    "dist",
    "bin",
    "next",
  );
  const feedFixtureModule = pathToFileURL(
    resolve(projectRoot, "tests/e2e/fixtures/acast-feed.mjs"),
  );
  const server = spawn(
    process.execPath,
    [nextCliPath, "dev", "-p", serverPort],
    {
      cwd: projectRoot,
      env: {
        ...process.env,
        EARTH_IN_SOUND_E2E: "1",
        I_HATE_MUSIC_FEED_URL:
          "https://podcast-fixture.invalid/i-hate-music.xml",
        NODE_OPTIONS: [
          process.env.NODE_OPTIONS,
          `--import=${feedFixtureModule.href}`,
        ]
          .filter(Boolean)
          .join(" "),
      },
      stdio: "inherit",
    },
  );

  const stopServer = (): void => {
    if (!server.killed) server.kill();
  };

  process.once("SIGINT", stopServer);
  process.once("SIGTERM", stopServer);
  server.once("error", (error) => {
    console.error(error);
    process.exitCode = 1;
  });
  server.once("exit", (code) => {
    process.exitCode = code ?? 0;
  });
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
