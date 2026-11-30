import { APIError } from "better-auth/api";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { requireAdministrativeUser } from "@/backend/authentication/administration-management";
import styles from "@/front-end/features/account-auth/AccountAuthPanel.module.css";

export const metadata = {
  title: "User Administration | Earth in Sound",
};

export default async function AdministrationPage() {
  const requestHeaders = await headers();
  const { auth } = await import("@/backend/authentication/auth");
  const session = await auth.api.getSession({
    headers: requestHeaders,
    query: { disableCookieCache: true, disableRefresh: true },
  });

  if (!session) {
    redirect("/account");
  }

  const { userReader } = await import("@/backend/database/users/user-module");

  try {
    await requireAdministrativeUser(userReader, session.user.id);
  } catch (error) {
    if (error instanceof APIError && error.statusCode === 403) {
      redirect("/account");
    }
    throw error;
  }

  return (
    <main className={styles.page}>
      <div className={`${styles.panel} ${styles.settingsPanel}`}>
        <h1>User Administration</h1>
      </div>
    </main>
  );
}
