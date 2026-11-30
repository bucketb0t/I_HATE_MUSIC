import type { Transaction } from "@libsql/client";

/** A server-verified password and the session it authorized. */
export interface VerifiedPasswordSession {
  authUserId: string;
  sessionId: string;
  credentialId: string;
  passwordHash: string;
}

export interface AuthUserLifecycle {
  hasPasswordLogin(
    transaction: Transaction,
    authUserId: string,
  ): Promise<boolean>;
  isCurrentPasswordSession(
    transaction: Transaction,
    proof: VerifiedPasswordSession,
  ): Promise<boolean>;
  revokeSessions(transaction: Transaction, authUserId: string): Promise<void>;
  deleteAuthUser(transaction: Transaction, authUserId: string): Promise<void>;
}

async function isCurrentPasswordSession(
  transaction: Transaction,
  proof: VerifiedPasswordSession,
): Promise<boolean> {
  const result = await transaction.execute({
    sql: `
      SELECT 1
      FROM session
      JOIN account ON account."userId" = session."userId"
      WHERE session.id = ?
        AND session."userId" = ?
        AND julianday(session."expiresAt") > julianday('now')
        AND account.id = ?
        AND account."providerId" = 'credential'
        AND account."accountId" = session."userId"
        AND account.password = ?
      LIMIT 1
    `,
    args: [
      proof.sessionId,
      proof.authUserId,
      proof.credentialId,
      proof.passwordHash,
    ],
  });

  return result.rows.length === 1;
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
  isCurrentPasswordSession,
  revokeSessions,
  deleteAuthUser,
});
