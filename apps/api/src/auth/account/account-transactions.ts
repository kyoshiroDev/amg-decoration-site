// Briques SQL des transactions de compte (ADR-0024) : chacune commence par le verrou de la ligne
// `users` (`FOR UPDATE`), qui sérialise les opérations d'un même compte ; les consommations sont des
// UPDATE conditionnels. Requêtes paramétrées, tables et types qualifiés (`public.`) : le chemin de
// recherche de l'API ne contient pas `public`.
import type { Prisma, PrismaClient } from '@amg/api-db';
import type { SessionAudience } from '../../session/session.types.js';
import type { AccountStatus, ConsumedProof, FactorProof } from './account-store.js';

export type Transaction = Prisma.TransactionClient;

/** ADR-0024, section 7 : `ReadCommitted`, 5 s. */
const TRANSACTION_OPTIONS = { isolationLevel: 'ReadCommitted', timeout: 5_000 } as const;

export interface LockedAccount {
  readonly status: AccountStatus;
  readonly role: SessionAudience;
  readonly passwordHash: string | null;
  /** Heure de la base au début de la transaction, à la milliseconde comme les colonnes. */
  readonly now: Date;
}

/** Transaction dont `run` ne commence qu'une fois le compte verrouillé ; `null` : compte inconnu. */
export function withLockedAccount<T>(
  prisma: PrismaClient,
  userId: string,
  run: (tx: Transaction, account: LockedAccount) => Promise<T>,
): Promise<T | null> {
  return prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<LockedAccount[]>`
      SELECT status::text AS "status", role::text AS "role", password_hash AS "passwordHash",
             CAST(now() AS timestamptz(3)) AS "now"
        FROM public.users WHERE id = CAST(${userId} AS uuid) FOR UPDATE`;
    const account = rows[0];
    return account === undefined ? null : run(tx, account);
  }, TRANSACTION_OPTIONS);
}

/** Mot de passe remplacé, seulement si l'empreinte vérifiée est encore celle du compte actif. */
export async function changePassword(
  prisma: PrismaClient,
  userId: string,
  from: string,
  to: string,
): Promise<boolean> {
  const changed = await withLockedAccount(prisma, userId, async (tx, account) => {
    if (account.status !== 'ACTIVE' || account.passwordHash !== from) return false;
    const updated = await tx.$executeRaw`
      UPDATE public.users
         SET password_hash = ${to}, password_changed_at = now(), updated_at = now()
       WHERE id = CAST(${userId} AS uuid)`;
    return updated === 1;
  });
  return changed ?? false;
}

/**
 * Anti-rejeu : le pas accepté est strictement croissant, et la preuve ne vaut que pour le facteur
 * vérifié (un code de l'ancien facteur ne vaut plus rien après son remplacement).
 */
async function consumeStep(
  tx: Transaction,
  userId: string,
  { step, secretCiphertext }: Extract<FactorProof, { method: 'totp' }>,
): Promise<boolean> {
  const updated = await tx.$executeRaw`
    UPDATE public.totp_factors f SET last_used_step = ${step}, updated_at = now()
      FROM public.users u
     WHERE f.user_id = CAST(${userId} AS uuid) AND u.id = f.user_id
       AND u.status = 'ACTIVE' AND u.password_hash IS NOT NULL
       AND f.confirmed_at IS NOT NULL AND f.secret_ciphertext = ${secretCiphertext}
       AND (f.last_used_step IS NULL OR f.last_used_step < ${step})`;
  return updated === 1;
}

async function consumeRecoveryCode(
  tx: Transaction,
  userId: string,
  codeId: string,
): Promise<boolean> {
  const updated = await tx.$executeRaw`
    UPDATE public.recovery_codes c SET consumed_at = now()
      FROM public.users u
     WHERE c.id = CAST(${codeId} AS uuid) AND c.user_id = CAST(${userId} AS uuid)
       AND c.consumed_at IS NULL
       AND u.id = c.user_id AND u.status = 'ACTIVE' AND u.password_hash IS NOT NULL`;
  return updated === 1;
}

/** Consomme un code d'enrôlement vivant (échéance jugée par la base) ; `false` : trop tard. */
export async function consumeEnrollmentCode(
  tx: Transaction,
  userId: string,
  codeId: string,
): Promise<boolean> {
  const updated = await tx.$executeRaw`
    UPDATE public.enrollment_codes SET consumed_at = now()
     WHERE id = CAST(${codeId} AS uuid) AND user_id = CAST(${userId} AS uuid)
       AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > statement_timestamp()`;
  return updated === 1;
}

/** Consomme une preuve vérifiée ; `null` : course perdue ou compte devenu inactif. */
export async function consumeFactorProof(
  tx: Transaction,
  userId: string,
  proof: FactorProof,
): Promise<ConsumedProof | null> {
  if (proof.method === 'totp') {
    return (await consumeStep(tx, userId, proof)) ? { remaining: null } : null;
  }
  if (!(await consumeRecoveryCode(tx, userId, proof.codeId))) return null;
  return { remaining: await tx.recoveryCode.count({ where: { userId, consumedAt: null } }) };
}
