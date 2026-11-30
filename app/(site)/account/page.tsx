import { headers } from "next/headers";
import AccountAuthPanel from "@/front-end/features/account-auth/AccountAuthPanel";

export const metadata = {
  title: "Account | Earth In Sound",
};

export default async function AccountPage() {
  const requestHeaders = await headers();
  const { auth } = await import("@/backend/authentication/auth");
  const initialSession = await auth.api.getSession({
    headers: requestHeaders,
  });

  return <AccountAuthPanel initialSession={initialSession} />;
}
