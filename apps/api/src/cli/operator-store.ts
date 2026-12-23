// Opérations de comptes de l'exploitant dans PostgreSQL, sous `amg_app` (ADR-0024, section 8) : une
// transaction par commande, sous le verrou du compte.
import type { ActivationPurpose, PrismaClient } from '@amg/api-db';
import {
  withLockedAccount,
  type LockedAccount,
  type Transaction,
} from '../auth/account/account-transactions.js';
import type { EncryptedTotpSecret } from '../auth/totp-cipher.js';
import { uniqueViolation } from '../database/unique-violation.js';
import { createAdmin } from './create-admin.js';
import {
  insertEnrollmentCode,
  issueCredentials,
  revokeLiveCodes,
  revokeLiveLinks,
} from './credential-issuance.js';
import { ConcurrentIssuanceError, RefusedCommandError } from './exit-codes.js';
import type {
  IssuedCredentials,
  NewAdmin,
  NewCredentials,
  OperatorAccount,
  OperatorStore,
  StoredFactorSecret,
} from './operator.types.js';

const ISSUANCE_CONFLICTS = [
  'activation_tokens_one_live_per_user_key',
  'enrollment_codes_one_live_per_user_key',
];

/** Conflits d'unicité traduits par le nom de la contrainte ; toute autre erreur est relancée. */
async function translated<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error: unknown) {
    const constraint = uniqueViolation(error);
    if (constraint === 'users_email_key') {
      throw new RefusedCommandError('Adresse déjà utilisée par un autre compte.');
    }
    if (constraint !== null && ISSUANCE_CONFLICTS.includes(constraint)) {
      throw new ConcurrentIssuanceError();
    }
    throw error;
  }
}

export class PrismaOperatorStore implements OperatorStore {
  readonly #prisma: PrismaClient;

  constructor(prisma: PrismaClient) {
    this.#prisma = prisma;
  }

  find(email: string): Promise<OperatorAccount | null> {
    return this.#prisma.user.findUnique({
      where: { email },
      select: { id: true, role: true, status: true },
    });
  }

  createAdmin(admin: NewAdmin): Promise<IssuedCredentials> {
    return translated(() => createAdmin(this.#prisma, admin));
  }

  resetMfa(userId: string, credentials: NewCredentials): Promise<IssuedCredentials> {
    return this.#locked(userId, async (tx, account) => {
      if (account.status !== 'ACTIVE') {
        throw new RefusedCommandError('Compte jamais activé ou désactivé : rien à réinitialiser.');
      }
      await tx.totpFactor.deleteMany({ where: { userId } });
      await tx.recoveryCode.deleteMany({ where: { userId } });
      await tx.$executeRaw`
        UPDATE public.users SET password_hash = NULL, updated_at = now()
         WHERE id = CAST(${userId} AS uuid)`;
      const issued = await issueCredentials(tx, userId, 'MFA_RESET', credentials, account.now);
      return { ...issued, account: { id: userId, role: account.role, status: account.status } };
    });
  }

  issueEnrollmentCode(userId: string, hmac: Buffer<ArrayBuffer>): Promise<Date> {
    return this.#locked(userId, async (tx, account) => {
      if (account.status === 'DISABLED') throw new RefusedCommandError('Compte désactivé.');
      const [factors, resets] = await Promise.all([
        tx.totpFactor.count({ where: { userId, confirmedAt: { not: null } } }),
        tx.activationToken.count({
          where: {
            userId,
            purpose: 'MFA_RESET',
            consumedAt: null,
            revokedAt: null,
            expiresAt: { gt: account.now },
          },
        }),
      ]);
      if (resets === 0 && (account.role !== 'ADMIN' || factors > 0)) {
        throw new RefusedCommandError(
          'Aucun code d’enrôlement attendu pour ce compte (admin sans double authentification, ou lien de réinitialisation en cours).',
        );
      }
      await revokeLiveCodes(tx, userId);
      return insertEnrollmentCode(tx, userId, hmac, account.now);
    });
  }

  revokeLinks(userId: string): Promise<{ links: ActivationPurpose[]; codes: number }> {
    return this.#locked(userId, async (tx) => ({
      links: await revokeLiveLinks(tx, userId),
      codes: await revokeLiveCodes(tx, userId),
    }));
  }

  async factorsNotAt(version: number): Promise<readonly string[]> {
    const factors = await this.#prisma.totpFactor.findMany({
      where: { keyVersion: { not: version } },
      select: { userId: true },
      orderBy: { userId: 'asc' },
    });
    return factors.map(({ userId }) => userId);
  }

  reencryptFactor(
    userId: string,
    version: number,
    reencrypt: (secret: StoredFactorSecret) => EncryptedTotpSecret,
  ): Promise<boolean> {
    return this.#locked(userId, async (tx) => {
      const factor = await tx.totpFactor.findFirst({
        where: { userId, keyVersion: { not: version } },
        select: {
          userId: true,
          secretCiphertext: true,
          secretIv: true,
          secretAuthTag: true,
          keyVersion: true,
        },
      });
      if (factor === null) return false;
      const next = reencrypt(factor);
      // `confirmed_at` et `last_used_step` conservés : un code déjà accepté reste refusé.
      const updated = await tx.$executeRaw`
        UPDATE public.totp_factors
           SET secret_ciphertext = ${next.secretCiphertext}, secret_iv = ${next.secretIv},
               secret_auth_tag = ${next.secretAuthTag}, key_version = ${next.keyVersion},
               updated_at = now()
         WHERE user_id = CAST(${userId} AS uuid) AND key_version = ${factor.keyVersion}`;
      return updated === 1;
    });
  }

  async factorVersions(): Promise<{ version: number; count: number }[]> {
    const groups = await this.#prisma.totpFactor.groupBy({
      by: ['keyVersion'],
      _count: { userId: true },
      orderBy: { keyVersion: 'asc' },
    });
    return groups.map((group) => ({ version: group.keyVersion, count: group._count.userId }));
  }

  async #locked<T extends object | boolean>(
    userId: string,
    run: (tx: Transaction, account: LockedAccount) => Promise<T>,
  ): Promise<T> {
    const result = await translated(() => withLockedAccount(this.#prisma, userId, run));
    if (result === null) throw new RefusedCommandError('Aucun compte à cette adresse.');
    return result;
  }
}
