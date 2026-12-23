// Application des tests d'intégration : PostgreSQL, Redis et journal réels (CI), comptes semés dans la
// base, adresses IP toutes différentes (les limiteurs vivent dans le Redis partagé de la CI).
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { ActivationPurpose, PrismaClient, SecurityEvent } from '@amg/api-db';
import type { SessionAudience } from '@amg/shared-schemas';
import type { LoadedApiConfig } from '../../src/config/config.module.js';
import { activationTokenHash, generateActivationToken } from '../../src/auth/activation-tokens.js';
import {
  codeHmac,
  formatCrockfordCode,
  generateCrockfordCode,
} from '../../src/auth/crockford-codes.js';
import { PRISMA_CLIENT } from '../../src/database/database.module.js';
import { JOURNAL_WRITER, SESSION_STORE } from '../../src/infrastructure/tokens.js';
import type { SessionStore } from '../../src/session/session.types.js';
import { createTestApp } from '../http/app.js';
import { HOSTS } from '../http/support.js';
import { Browser } from './browser.js';
import { credentials, testKeys, type TestCredentials } from './credentials.js';
import { DatabaseAccounts } from './database-accounts.js';
import { integrationConfig } from './integration-env.js';

export interface RealAccount extends TestCredentials {
  readonly id: string;
  readonly email: string;
  readonly role: SessionAudience;
}

let nextIp = Math.floor(Math.random() * 0xffff) * 256;
/** Adresse neuve de 10.0.0.0/8. */
export function freshIp(): string {
  nextIp = (nextIp + 1) % 0xffffff;
  return `10.${String((nextIp >> 16) & 255)}.${String((nextIp >> 8) & 255)}.${String(nextIp & 255)}`;
}

export class RealApp {
  readonly accounts: DatabaseAccounts;
  readonly sessions: SessionStore;

  private constructor(readonly app: NestFastifyApplication) {
    this.accounts = new DatabaseAccounts(app.get<PrismaClient>(PRISMA_CLIENT));
    this.sessions = app.get<SessionStore>(SESSION_STORE);
  }

  static async start(config: LoadedApiConfig = integrationConfig()): Promise<RealApp> {
    const app = await createTestApp(undefined, config, 'real');
    // Connexion à Redis lancée en arrière-plan au démarrage : attendre qu'elle serve.
    for (let i = 0; i < 50; i += 1) {
      const options = {
        method: 'GET',
        url: '/api/inconnue',
        headers: { host: HOSTS.ADMIN },
      } as const;
      if ((await app.inject(options)).statusCode === 404) return new RealApp(app);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error('Redis de test injoignable');
  }

  async close(): Promise<void> {
    await this.accounts.cleanup();
    await this.app.close();
  }

  browser(audience: SessionAudience): Browser {
    return new Browser(this.app, audience, freshIp());
  }

  async seed(
    role: SessionAudience,
    options: { readonly factor?: boolean } = {},
    status: 'INVITED' | 'ACTIVE' | 'DISABLED' = 'ACTIVE',
  ): Promise<RealAccount> {
    const created = await credentials(role, options);
    const passwordHash = status === 'INVITED' ? null : (created.seed.passwordHash ?? null);
    const { id, email } = await this.accounts.seed({ ...created.seed, status, passwordHash });
    return { ...created, id, email, role };
  }

  /** Code d'enrôlement vivant (30 minutes), tel qu'affiché. */
  async issueEnrollmentCode(userId: string): Promise<string> {
    const code = generateCrockfordCode();
    await this.accounts.prisma.enrollmentCode.create({
      data: {
        userId,
        codeHmac: codeHmac(testKeys, 'enrollment', userId, code),
        expiresAt: new Date(Date.now() + 30 * 60_000),
      },
    });
    return formatCrockfordCode(code);
  }

  /** Lien d'activation vivant (1 heure) : son jeton. */
  async issueLink(userId: string, purpose: ActivationPurpose): Promise<string> {
    const token = generateActivationToken();
    await this.accounts.prisma.activationToken.create({
      data: {
        userId,
        purpose,
        tokenHash: activationTokenHash(token),
        expiresAt: new Date(Date.now() + 3_600_000),
      },
    });
    return token;
  }

  /** Événements d'un compte, du plus ancien au plus récent. */
  events(userId: string): Promise<SecurityEvent[]> {
    return this.app
      .get<PrismaClient>(JOURNAL_WRITER)
      .securityEvent.findMany({ where: { userId }, orderBy: { id: 'asc' } });
  }
}

export function median(values: readonly number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)] ?? Number.NaN;
}
