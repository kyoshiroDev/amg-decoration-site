// Activation d'un compte (ADR-0024, section 7) : lecture du lien vivant, puis une transaction sous le
// verrou du compte. Lien, code d'enrôlement, mot de passe et facteur restant changent ensemble, ou pas
// du tout.
import type { PrismaClient } from '@amg/api-db';
import type { SessionAudience } from '../../session/session.types.js';
import {
  consumeEnrollmentCode,
  withLockedAccount,
  type Transaction,
} from './account-transactions.js';
import type { ActivationLink, ActivationOutcome, ActivationRequest } from './activation.js';

/** Levée dans la transaction pour l'annuler. */
class RefusedActivation extends Error {
  constructor(readonly outcome: Exclude<ActivationOutcome, { status: 'done' }>) {
    super('Activation refusée');
    this.name = 'RefusedActivation';
  }
}

interface LinkRow extends Omit<ActivationLink, 'account'> {
  readonly userId: string;
  readonly role: SessionAudience;
  readonly status: ActivationLink['account']['status'];
  readonly email: string;
  readonly displayName: string;
}

/** Lien vivant d'un compte de cette audience, non désactivé ; `null` dans tous les autres cas. */
export async function findActivationLink(
  prisma: PrismaClient,
  tokenHash: Buffer<ArrayBuffer>,
  audience: SessionAudience,
): Promise<ActivationLink | null> {
  const rows = await prisma.$queryRaw<LinkRow[]>`
    SELECT t.id::text AS "id", t.purpose::text AS "purpose",
           CAST(extract(epoch FROM t.expires_at - now()) * 1000 AS double precision) AS "remainingMs",
           u.id::text AS "userId", u.role::text AS "role", u.status::text AS "status",
           u.email AS "email", u.display_name AS "displayName"
      FROM public.activation_tokens t JOIN public.users u ON u.id = t.user_id
     WHERE t.token_hash = ${tokenHash} AND t.consumed_at IS NULL AND t.revoked_at IS NULL
       AND t.expires_at > now()
       AND u.role = CAST(${audience} AS public.user_role) AND u.status <> 'DISABLED'`;
  const row = rows[0];
  if (row === undefined) return null;
  const { id, purpose, remainingMs, userId, role, status, email, displayName } = row;
  return { id, purpose, remainingMs, account: { id: userId, role, status, email, displayName } };
}

/** Consomme le lien ; rend son usage, ou `null` s'il n'est plus utilisable. */
async function consumeLink(
  tx: Transaction,
  { tokenHash, userId, audience }: ActivationRequest,
): Promise<string | null> {
  const rows = await tx.$queryRaw<{ purpose: string }[]>`
    UPDATE public.activation_tokens t SET consumed_at = now()
      FROM public.users u
     WHERE t.token_hash = ${tokenHash} AND t.consumed_at IS NULL AND t.revoked_at IS NULL
       AND t.expires_at > statement_timestamp()
       AND u.id = t.user_id AND u.id = CAST(${userId} AS uuid)
       AND u.role = CAST(${audience} AS public.user_role) AND u.status <> 'DISABLED'
    RETURNING t.purpose::text AS "purpose"`;
  return rows[0]?.purpose ?? null;
}

export async function activateAccount(
  prisma: PrismaClient,
  request: ActivationRequest,
): Promise<ActivationOutcome> {
  const { userId, audience, enrollmentCodeId, passwordHash } = request;
  try {
    const outcome = await withLockedAccount(prisma, userId, async (tx, account) => {
      const usable = account.role === audience && account.status !== 'DISABLED';
      const purpose = usable ? await consumeLink(tx, request) : null;
      if (purpose === null) throw new RefusedActivation({ status: 'link-refused' });
      if (enrollmentCodeId !== null && !(await consumeEnrollmentCode(tx, userId, enrollmentCodeId)))
        throw new RefusedActivation({ status: 'enrollment-refused' });
      if (purpose === 'MFA_RESET') {
        await tx.totpFactor.deleteMany({ where: { userId } });
        await tx.recoveryCode.deleteMany({ where: { userId } });
      }
      await tx.$executeRaw`
        UPDATE public.users SET password_hash = ${passwordHash}, password_changed_at = now(),
               status = 'ACTIVE', updated_at = now()
         WHERE id = CAST(${userId} AS uuid)`;
      await tx.$executeRaw`
        UPDATE public.enrollment_codes SET revoked_at = now()
         WHERE user_id = CAST(${userId} AS uuid) AND consumed_at IS NULL AND revoked_at IS NULL`;
      return { status: 'done' } as const;
    });
    return outcome ?? { status: 'link-refused' };
  } catch (error: unknown) {
    if (error instanceof RefusedActivation) return error.outcome;
    throw error;
  }
}

/** Révoque un lien vivant (5 codes d'enrôlement faux) ; `false` : il ne l'était plus. */
export async function revokeActivationLink(prisma: PrismaClient, linkId: string): Promise<boolean> {
  const updated = await prisma.$executeRaw`
    UPDATE public.activation_tokens SET revoked_at = now()
     WHERE id = CAST(${linkId} AS uuid) AND consumed_at IS NULL AND revoked_at IS NULL`;
  return updated === 1;
}
