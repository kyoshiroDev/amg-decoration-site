// Comptes des tests d'intégration, écrits dans la base de la CI sous `amg_app` (droits réels de l'API)
// et supprimés à la fin.
import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '@amg/api-db';
import type { AccountSeed } from './account-store-contract.js';

export class DatabaseAccounts {
  readonly #ids: string[] = [];

  constructor(readonly prisma: PrismaClient) {}

  async seed(values: AccountSeed = {}): Promise<{ readonly id: string; readonly email: string }> {
    const email = `compte-${randomUUID()}@exemple.test`;
    const { factor = null, recoveryHmacs = [] } = values;
    const { id } = await this.prisma.user.create({
      data: {
        ...(values.id === undefined ? {} : { id: values.id }),
        email,
        role: values.role ?? 'CLIENT',
        status: values.status ?? 'ACTIVE',
        displayName: 'Compte de test',
        passwordHash: values.passwordHash ?? null,
        ...(factor === null
          ? {}
          : {
              totpFactor: {
                create: {
                  secretCiphertext: factor.secretCiphertext,
                  secretIv: factor.secretIv,
                  secretAuthTag: factor.secretAuthTag,
                  keyVersion: factor.keyVersion,
                  confirmedAt: new Date(),
                  lastUsedStep: factor.lastUsedStep,
                },
              },
            }),
        recoveryCodes: { create: recoveryHmacs.map((codeHmac) => ({ codeHmac })) },
        ...(values.enrollmentHmac === undefined
          ? {}
          : {
              enrollmentCodes: {
                create: {
                  codeHmac: values.enrollmentHmac,
                  expiresAt: new Date(Date.now() + 30 * 60_000),
                },
              },
            }),
        ...(values.link === undefined
          ? {}
          : {
              activationTokens: {
                create: { ...values.link, expiresAt: new Date(Date.now() + 3_600_000) },
              },
            }),
      },
      select: { id: true },
    });
    this.#ids.push(id);
    return { id, email };
  }

  async setStatus(userId: string, status: 'INVITED' | 'ACTIVE' | 'DISABLED'): Promise<void> {
    await this.prisma.user.update({ where: { id: userId }, data: { status } });
  }

  async cleanup(): Promise<void> {
    await this.prisma.user.deleteMany({ where: { id: { in: this.#ids.splice(0) } } });
  }
}
