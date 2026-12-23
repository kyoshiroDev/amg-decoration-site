// Changements du facteur TOTP et des codes de secours (ADR-0024, section 3) : une transaction par
// opération, sous le verrou du compte. Un refus annule tout ce que la transaction avait consommé.
import type { PrismaClient } from '@amg/api-db';
import { uniqueViolation } from '../../database/unique-violation.js';
import type { ConsumedProof, FactorProof } from './account-store.js';
import {
  consumeEnrollmentCode,
  consumeFactorProof,
  withLockedAccount,
  type LockedAccount,
  type Transaction,
} from './account-transactions.js';
import type { CodesRegeneration, FactorEnrollment, SecretChangeOutcome } from './secret-change.js';

type Refusal = Exclude<SecretChangeOutcome, { status: 'done' }>;

/** Levée dans la transaction pour l'annuler ; rendue ensuite comme une issue ordinaire. */
class RefusedChange extends Error {
  constructor(readonly outcome: Refusal) {
    super('Changement refusé');
    this.name = 'RefusedChange';
  }
}
const refuse = (status: Refusal['status']): RefusedChange => new RefusedChange({ status });

const CONFLICTS: Readonly<Record<string, Refusal['status']>> = Object.freeze({
  totp_factors_pkey: 'conflict',
  recovery_codes_user_id_code_hmac_key: 'code-collision',
});

/** Transaction sur un compte actif, avec mot de passe ; toute autre erreur est relancée. */
async function changeSecret(
  prisma: PrismaClient,
  userId: string,
  run: (tx: Transaction, account: LockedAccount) => Promise<ConsumedProof | null>,
): Promise<SecretChangeOutcome> {
  try {
    const outcome = await withLockedAccount(prisma, userId, async (tx, account) => {
      if (account.status !== 'ACTIVE' || account.passwordHash === null) throw refuse('conflict');
      return { status: 'done', consumed: await run(tx, account) } as const;
    });
    return outcome ?? { status: 'conflict' };
  } catch (error: unknown) {
    if (error instanceof RefusedChange) return error.outcome;
    const status = CONFLICTS[uniqueViolation(error) ?? ''];
    if (status === undefined) throw error;
    return { status };
  }
}

async function requireProof(
  tx: Transaction,
  userId: string,
  proof: FactorProof,
): Promise<ConsumedProof> {
  const consumed = await consumeFactorProof(tx, userId, proof);
  if (consumed === null) throw refuse('proof-refused');
  return consumed;
}

async function replaceRecoveryCodes(
  tx: Transaction,
  userId: string,
  hmacs: readonly Buffer<ArrayBuffer>[],
): Promise<void> {
  await tx.recoveryCode.deleteMany({ where: { userId } });
  await tx.recoveryCode.createMany({ data: hmacs.map((codeHmac) => ({ userId, codeHmac })) });
}

/** Premier facteur : `INSERT` simple, une confirmation concurrente échoue sur la clé primaire. */
async function insertFactor(
  tx: Transaction,
  { userId, secret, step }: FactorEnrollment,
  confirmedAt: Date,
): Promise<void> {
  // Ligne jamais confirmée (ne devrait pas exister) : traitée comme absente.
  await tx.totpFactor.deleteMany({ where: { userId, confirmedAt: null } });
  await tx.totpFactor.create({ data: { userId, ...secret, confirmedAt, lastUsedStep: step } });
}

/** Remplacement : seulement si le facteur en place est encore celui qui a été prouvé. */
async function replaceFactor(
  tx: Transaction,
  { userId, secret, step }: FactorEnrollment,
  previousCiphertext: Uint8Array<ArrayBuffer>,
): Promise<void> {
  const updated = await tx.$executeRaw`
    UPDATE public.totp_factors
       SET secret_ciphertext = ${secret.secretCiphertext}, secret_iv = ${secret.secretIv},
           secret_auth_tag = ${secret.secretAuthTag}, key_version = ${secret.keyVersion},
           confirmed_at = now(), last_used_step = ${step}, updated_at = now()
     WHERE user_id = CAST(${userId} AS uuid) AND confirmed_at IS NOT NULL
       AND secret_ciphertext = ${previousCiphertext}`;
  if (updated !== 1) throw refuse('conflict');
}

export function enrollFactor(
  prisma: PrismaClient,
  enrollment: FactorEnrollment,
): Promise<SecretChangeOutcome> {
  const { userId, target, recoveryHmacs } = enrollment;
  return changeSecret(prisma, userId, async (tx, { now }) => {
    let consumed: ConsumedProof | null = null;
    if (target.kind === 'first') {
      const { enrollmentCodeId } = target;
      if (enrollmentCodeId !== null && !(await consumeEnrollmentCode(tx, userId, enrollmentCodeId)))
        throw refuse('proof-refused');
      await insertFactor(tx, enrollment, now);
    } else {
      // Facteur déjà remplacé : conflit, avant de juger la preuve (qui ne vaut plus rien).
      const secretCiphertext = target.previousCiphertext;
      const unchanged = { userId, confirmedAt: { not: null }, secretCiphertext };
      if ((await tx.totpFactor.count({ where: unchanged })) !== 1) throw refuse('conflict');
      consumed = await requireProof(tx, userId, target.proof);
      await replaceFactor(tx, enrollment, target.previousCiphertext);
    }
    await replaceRecoveryCodes(tx, userId, recoveryHmacs);
    return consumed;
  });
}

export function disableFactor(
  prisma: PrismaClient,
  userId: string,
  proof: FactorProof,
): Promise<SecretChangeOutcome> {
  return changeSecret(prisma, userId, async (tx) => {
    const consumed = await requireProof(tx, userId, proof);
    const { count } = await tx.totpFactor.deleteMany({
      where: { userId, confirmedAt: { not: null } },
    });
    if (count !== 1) throw refuse('conflict');
    await tx.recoveryCode.deleteMany({ where: { userId } });
    return consumed;
  });
}

export function regenerateRecoveryCodes(
  prisma: PrismaClient,
  { userId, proof, recoveryHmacs }: CodesRegeneration,
): Promise<SecretChangeOutcome> {
  return changeSecret(prisma, userId, async (tx) => {
    const factors = await tx.totpFactor.count({ where: { userId, confirmedAt: { not: null } } });
    if (factors !== 1) throw refuse('conflict');
    const consumed = await requireProof(tx, userId, proof);
    await replaceRecoveryCodes(tx, userId, recoveryHmacs);
    return consumed;
  });
}
