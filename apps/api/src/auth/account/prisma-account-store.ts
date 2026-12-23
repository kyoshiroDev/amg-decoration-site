// Comptes dans PostgreSQL, sous `amg_app` (ADR-0024). Transactions : account-transactions.ts.
import type { PrismaClient } from '@amg/api-db';
import type { SessionAudience } from '../../session/session.types.js';
import type {
  Account,
  AccountStore,
  ConsumedProof,
  FactorProof,
  StoredCode,
  StoredFactor,
} from './account-store.js';
import { changePassword, consumeFactorProof, withLockedAccount } from './account-transactions.js';
import {
  activateAccount,
  findActivationLink,
  revokeActivationLink,
} from './activation-transactions.js';
import type { ActivationLink, ActivationOutcome, ActivationRequest } from './activation.js';
import { disableFactor, enrollFactor, regenerateRecoveryCodes } from './factor-transactions.js';
import type { CodesRegeneration, FactorEnrollment, SecretChangeOutcome } from './secret-change.js';

const ACCOUNT_FIELDS = {
  id: true,
  role: true,
  status: true,
  email: true,
  displayName: true,
  passwordHash: true,
} as const;

export class PrismaAccountStore implements AccountStore {
  readonly #prisma: PrismaClient;

  constructor(prisma: PrismaClient) {
    this.#prisma = prisma;
  }

  findByEmail(email: string): Promise<Account | null> {
    return this.#prisma.user.findUnique({ where: { email }, select: ACCOUNT_FIELDS });
  }

  findById(userId: string): Promise<Account | null> {
    return this.#prisma.user.findUnique({ where: { id: userId }, select: ACCOUNT_FIELDS });
  }

  async confirmedFactor(userId: string): Promise<StoredFactor | null> {
    const factor = await this.#prisma.totpFactor.findFirst({
      where: { userId, confirmedAt: { not: null } },
      select: {
        secretCiphertext: true,
        secretIv: true,
        secretAuthTag: true,
        keyVersion: true,
        lastUsedStep: true,
      },
    });
    if (factor === null) return null;
    const { lastUsedStep, ...secret } = factor;
    return { ...secret, lastUsedStep: lastUsedStep === null ? null : Number(lastUsedStep) };
  }

  async unusedRecoveryCodes(userId: string): Promise<readonly StoredCode[]> {
    const codes = await this.#prisma.recoveryCode.findMany({
      where: { userId, consumedAt: null },
      select: { id: true, codeHmac: true },
    });
    return codes.map(({ id, codeHmac }) => ({ id, hmac: codeHmac }));
  }

  async replacePasswordHash(userId: string, from: string, to: string): Promise<boolean> {
    const { count } = await this.#prisma.user.updateMany({
      where: { id: userId, passwordHash: from },
      data: { passwordHash: to },
    });
    return count === 1;
  }

  async recordLogin(userId: string): Promise<void> {
    await this.#prisma
      .$executeRaw`UPDATE public.users SET last_login_at = now() WHERE id = CAST(${userId} AS uuid)`;
  }

  consumeProof(userId: string, proof: FactorProof): Promise<ConsumedProof | null> {
    return withLockedAccount(this.#prisma, userId, (tx) => consumeFactorProof(tx, userId, proof));
  }

  async liveEnrollmentCode(userId: string): Promise<StoredCode | null> {
    const rows = await this.#prisma.$queryRaw<StoredCode[]>`
      SELECT id::text AS "id", code_hmac AS "hmac" FROM public.enrollment_codes
       WHERE user_id = CAST(${userId} AS uuid)
         AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > now()`;
    return rows[0] ?? null;
  }

  async revokeEnrollmentCode(codeId: string): Promise<void> {
    await this.#prisma.$executeRaw`
      UPDATE public.enrollment_codes SET revoked_at = now()
       WHERE id = CAST(${codeId} AS uuid) AND consumed_at IS NULL AND revoked_at IS NULL`;
  }

  enrollFactor(enrollment: FactorEnrollment): Promise<SecretChangeOutcome> {
    return enrollFactor(this.#prisma, enrollment);
  }

  regenerateRecoveryCodes(regeneration: CodesRegeneration): Promise<SecretChangeOutcome> {
    return regenerateRecoveryCodes(this.#prisma, regeneration);
  }

  disableFactor(userId: string, proof: FactorProof): Promise<SecretChangeOutcome> {
    return disableFactor(this.#prisma, userId, proof);
  }

  changePassword(userId: string, from: string, to: string): Promise<boolean> {
    return changePassword(this.#prisma, userId, from, to);
  }

  findActivationLink(
    tokenHash: Buffer<ArrayBuffer>,
    audience: SessionAudience,
  ): Promise<ActivationLink | null> {
    return findActivationLink(this.#prisma, tokenHash, audience);
  }

  revokeActivationLink(linkId: string): Promise<boolean> {
    return revokeActivationLink(this.#prisma, linkId);
  }

  activate(request: ActivationRequest): Promise<ActivationOutcome> {
    return activateAccount(this.#prisma, request);
  }
}
