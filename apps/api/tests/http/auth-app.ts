// Application des tests d'authentification : infrastructure en mémoire, comptes semés, navigateur.
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { SessionAudience } from '@amg/shared-schemas';
import { randomUUID } from 'node:crypto';
import type { SecurityEventInput } from '@amg/api-db';
import { activationTokenHash, generateActivationToken } from '../../src/auth/activation-tokens.js';
import {
  codeHmac,
  formatCrockfordCode,
  generateCrockfordCode,
} from '../../src/auth/crockford-codes.js';
import { Browser } from '../support/browser.js';
import {
  PASSWORD,
  credentials,
  testKeys,
  totpCode,
  type TestCredentials,
} from '../support/credentials.js';
import {
  liveMemoryCode,
  liveMemoryLink,
  type MemoryAccount,
  type MemoryLink,
} from '../support/memory-account-store.js';
import {
  memoryInfrastructure,
  type MemoryInfrastructure,
} from '../support/memory-infrastructure.js';
import { loadTestConfig } from '../support/test-config.js';
import { createTestApp } from './app.js';

export interface SeededAccount extends TestCredentials {
  readonly account: MemoryAccount;
}

export class AuthTestApp {
  private constructor(
    readonly app: NestFastifyApplication,
    readonly infra: MemoryInfrastructure,
  ) {}

  static async start(): Promise<AuthTestApp> {
    const infra = memoryInfrastructure();
    return new AuthTestApp(await createTestApp(undefined, loadTestConfig(), infra), infra);
  }

  get events(): readonly SecurityEventInput[] {
    return this.infra.journalEvents.events;
  }

  /** Types des événements du journal, dans l'ordre. */
  get eventTypes(): string[] {
    return this.events.map(({ type }) => type);
  }

  browser(audience: SessionAudience, remoteAddress?: string): Browser {
    return new Browser(this.app, audience, remoteAddress);
  }

  async seed(
    role: SessionAudience,
    options: { readonly factor?: boolean } = {},
    overrides: Partial<MemoryAccount> = {},
  ): Promise<SeededAccount> {
    const created = await credentials(role, options);
    const { role: seededRole, id, passwordHash = null, factor = null } = created.seed;
    const { recoveryHmacs = [] } = created.seed;
    const account = this.infra.accounts.seed({
      id,
      role: seededRole ?? role,
      passwordHash,
      factor,
      recoveryCodes: recoveryHmacs.map((hmac) => ({ id: randomUUID(), hmac, consumed: false })),
      ...overrides,
    });
    return { ...created, account };
  }

  /** Code d'enrôlement vivant du compte, tel qu'affiché. */
  issueEnrollmentCode({ account }: SeededAccount): string {
    const code = generateCrockfordCode();
    const hmac = codeHmac(testKeys, 'enrollment', account.id, code);
    account.enrollmentCode = liveMemoryCode(hmac, this.infra.clock.now());
    return formatCrockfordCode(code);
  }

  /** Lien d'activation vivant du compte : son jeton. */
  issueLink({ account }: SeededAccount, purpose: MemoryLink['purpose']): string {
    const token = generateActivationToken();
    account.link = liveMemoryLink(activationTokenHash(token), purpose, this.infra.clock.now());
    return token;
  }

  code(seeded: SeededAccount, offset = 0): string {
    return totpCode(seeded.secret, this.infra.clock.now(), offset);
  }

  /** Navigateur connecté jusqu'au bout (mot de passe, puis TOTP si le compte en a un). */
  async signIn(seeded: SeededAccount, remoteAddress?: string): Promise<Browser> {
    const browser = this.browser(seeded.account.role, remoteAddress);
    const step = await browser.login(seeded.account.email, PASSWORD);
    if (step.json<{ stage: string }>().stage === 'MFA_REQUIRED') {
      await browser.post('/auth/mfa/verify', { code: this.code(seeded) });
      // Le pas accepté ne ressert pas : la suite du test part d'un pas neuf.
      this.infra.clock.advance(30_000);
    }
    const session = await browser.get('/session');
    if (session.statusCode !== 200) throw new Error('connexion de test échouée');
    return browser;
  }

  /** Laisse passer le travail différé après la réponse. */
  async settled(): Promise<void> {
    await new Promise((resolve) => setImmediate(resolve));
  }
}
