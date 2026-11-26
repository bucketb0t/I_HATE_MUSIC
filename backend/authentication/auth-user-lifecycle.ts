import type { Transaction } from "@libsql/client";

export interface AuthUserLifecycle {
  hasPasswordLogin(
    transaction: Transaction,
    authUserId: string,
  ): Promise<boolean>;
  revokeSessions(transaction: Transaction, authUserId: string): Promise<void>;
  deleteAuthUser(transaction: Transaction, authUserId: string): Promise<void>;
}

async function hasPasswordLogin(
  transaction: Transaction,
  authUserId: string,
): Promise<boolean> {
  const result = await transaction.execute({
    sql: `
      SELECT 1
      FROM "user" AS auth_user
      JOIN account ON account."userId" = auth_user.id
      WHERE auth_user.id = ?
        AND account."providerId" = 'credential'
        AND account."accountId" = auth_user.id
        AND LENGTH(account.password) > 0
      LIMIT 1
    `,
    args: [authUserId],
  });

  return result.rows.length === 1;
}

async function revokeSessions(
  transaction: Transaction,
  authUserId: string,
): Promise<void> {
  await transaction.execute({
    sql: 'DELETE FROM session WHERE "userId" = ?',
    args: [authUserId],
  });
}

async function deleteAuthUser(
  transaction: Transaction,
  authUserId: string,
): Promise<void> {
  await revokeSessions(transaction, authUserId);
  await transaction.batch([
    { sql: 'DELETE FROM account WHERE "userId" = ?', args: [authUserId] },
    { sql: 'DELETE FROM "user" WHERE id = ?', args: [authUserId] },
  ]);
}

/** Keep auth writes within the transaction that updates the project profile. */
export const authUserLifecycle: AuthUserLifecycle = Object.freeze({
  hasPasswordLogin,
  revokeSessions,
  deleteAuthUser,
});
