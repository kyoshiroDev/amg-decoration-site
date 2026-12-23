// Émission et révocation des liens d'activation et des codes d'enrôlement (ADR-0024, sections 7 et 8),
// dans la transaction qui tient le verrou du compte. Échéances calculées sur l'heure de la base.
import type { ActivationPurpose } from '@amg/api-db';
import type { Transaction } from '../auth/account/account-transactions.js';
import {
  ENROLLMENT_CODE_MINUTES,
  TERMINAL_LINK_HOURS,
  type IssuedCredentials,
  type NewCredentials,
} from './operator.types.js';

const MINUTE = 60_000;

/** Révoque les liens vivants, expirés compris (la contrainte d'unicité ignore l'échéance). */
export async function revokeLiveLinks(
  tx: Transaction,
  userId: string,
): Promise<ActivationPurpose[]> {
  const rows = await tx.$queryRaw<{ purpose: ActivationPurpose }[]>`
    UPDATE public.activation_tokens SET revoked_at = now()
     WHERE user_id = CAST(${userId} AS uuid) AND consumed_at IS NULL AND revoked_at IS NULL
    RETURNING purpose::text AS "purpose"`;
  return rows.map(({ purpose }) => purpose);
}

export function revokeLiveCodes(tx: Transaction, userId: string): Promise<number> {
  return tx.$executeRaw`
    UPDATE public.enrollment_codes SET revoked_at = now()
     WHERE user_id = CAST(${userId} AS uuid) AND consumed_at IS NULL AND revoked_at IS NULL`;
}

export async function insertEnrollmentCode(
  tx: Transaction,
  userId: string,
  codeHmac: Buffer<ArrayBuffer>,
  now: Date,
): Promise<Date> {
  const expiresAt = new Date(now.getTime() + ENROLLMENT_CODE_MINUTES * MINUTE);
  await tx.enrollmentCode.create({ data: { userId, codeHmac, expiresAt } });
  return expiresAt;
}

/** Lien (1 heure) et code d'enrôlement (30 minutes) neufs, les précédents révoqués. */
export async function issueCredentials(
  tx: Transaction,
  userId: string,
  purpose: ActivationPurpose,
  { tokenHash, enrollmentHmac }: NewCredentials,
  now: Date,
): Promise<Omit<IssuedCredentials, 'account'>> {
  const revokedLinks = await revokeLiveLinks(tx, userId);
  await revokeLiveCodes(tx, userId);
  const linkExpiresAt = new Date(now.getTime() + TERMINAL_LINK_HOURS * 60 * MINUTE);
  await tx.activationToken.create({
    data: { userId, purpose, tokenHash, expiresAt: linkExpiresAt },
  });
  const codeExpiresAt = await insertEnrollmentCode(tx, userId, enrollmentHmac(userId), now);
  return { purpose, linkExpiresAt, codeExpiresAt, revokedLinks };
}
