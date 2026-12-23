// Connexion et second facteur sur PostgreSQL et Redis réels (ADR-0024, sections 2, 3 et 9) : temps
// indépendant du compte, preuves consommées une seule fois sous concurrence, budget du journal sous
// 1 000 connexions, réserve admin après épuisement des plafonds globaux.
import { performance } from 'node:perf_hooks';
import type { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { JOURNAL_DAILY_LIMITS, journalWindows } from '../../src/journal/journal-budget.js';
import { RedisJournalBudget } from '../../src/journal/redis-journal-budget.js';
import { createRedisClient, redisKeyPrefix } from '../../src/redis/redis-client.js';
import { PASSWORD, WRONG_PASSWORD, totpCode } from '../support/credentials.js';
import { integrationConfig } from '../support/integration-env.js';
import { RealApp, median, type RealAccount } from '../support/real-app.js';

const ROUNDS = 30;
/** Quatre essais au plus par compte : le 5e poserait un blocage. */
const ACCOUNTS = Math.ceil(ROUNDS / 4) + 1;
let t: RealApp;

beforeAll(async () => {
  t = await RealApp.start();
});
afterAll(async () => {
  await t.close();
});

const seedMany = (make: () => Promise<RealAccount>): Promise<RealAccount[]> =>
  Promise.all(Array.from({ length: ACCOUNTS }, make));

/** Durée d'une seule requête de connexion, pré-session exclue. */
async function timed(
  audience: 'ADMIN' | 'CLIENT',
  email: string,
  password: string,
): Promise<number> {
  const browser = t.browser(audience);
  await browser.get('/auth/pre-session');
  const start = performance.now();
  const response = await browser.post('/auth/login', { email, password });
  const elapsed = performance.now() - start;
  expect(response.statusCode).toBe(401);
  return elapsed;
}

/** Médianes de chaque cas, essais entrelacés (une dérive de la machine touche tous les cas). */
async function medians(
  cases: Readonly<Record<string, (round: number) => Promise<number>>>,
): Promise<Record<string, number>> {
  const samples = Object.keys(cases).map((name) => [name, [] as number[]] as const);
  for (let round = 0; round < ROUNDS; round += 1) {
    for (const [name, values] of samples) values.push((await cases[name]?.(round)) ?? Number.NaN);
  }
  return Object.fromEntries(samples.map(([name, values]) => [name, median(values)]));
}

function expectSimilar(results: Record<string, number>, reference: number): void {
  for (const [name, value] of Object.entries(results)) {
    expect(value / reference, name).toBeGreaterThan(0.8);
    expect(value / reference, name).toBeLessThan(1.25);
  }
}

describe('temps de réponse indépendant du compte', () => {
  it(
    'inconnu, mauvais mot de passe, invité, désactivé, autre rôle',
    { timeout: 120_000 },
    async () => {
      const [wrong, invited, disabled, admins] = await Promise.all([
        seedMany(() => t.seed('CLIENT')),
        seedMany(() => t.seed('CLIENT', {}, 'INVITED')),
        seedMany(() => t.seed('CLIENT', {}, 'DISABLED')),
        seedMany(() => t.seed('ADMIN')),
      ]);
      const attempt =
        (accounts: readonly RealAccount[], password: string) =>
        (round: number): Promise<number> =>
          timed('CLIENT', accounts[round % ACCOUNTS]?.email ?? '', password);
      const results = await medians({
        unknown: (round) => timed('CLIENT', `inconnue-${String(round)}@exemple.test`, PASSWORD),
        wrong: attempt(wrong, WRONG_PASSWORD),
        invited: attempt(invited, PASSWORD),
        disabled: attempt(disabled, PASSWORD),
        otherRole: attempt(admins, PASSWORD),
      });
      expectSimilar(results, results['unknown'] ?? Number.NaN);
    },
  );
});

describe('second facteur sous concurrence', () => {
  it('même code TOTP, puis même code de secours, simultanés : une seule connexion', async () => {
    const account = await t.seed('CLIENT', { factor: true });
    const [recovery = ''] = account.codes;
    for (const [path, code] of [
      ['/auth/mfa/verify', totpCode(account.secret, Date.now())],
      ['/auth/mfa/recovery', recovery],
    ] as const) {
      const browsers = [t.browser('CLIENT'), t.browser('CLIENT')];
      for (const browser of browsers) await browser.login(account.email, PASSWORD);
      const results = await Promise.all(browsers.map((browser) => browser.post(path, { code })));
      expect(results.map(({ statusCode }) => statusCode).sort()).toEqual([200, 401]);
    }
    const types = (await t.events(account.id)).map(({ type }) => type);
    expect(types.filter((type) => type === 'LOGIN_SUCCEEDED')).toHaveLength(2);
    expect(types).toContain('RECOVERY_CODE_USED');
  });
});

describe('budget du journal', () => {
  it(
    '1 000 connexions réussies d’un même client : 30 sessions, 10 lignes par type',
    { timeout: 300_000 },
    async () => {
      const account = await t.seed('CLIENT');
      let admitted = 0;
      for (let i = 0; i < 1_000; i += 1) {
        const response = await t.browser('CLIENT').login(account.email, PASSWORD);
        if (response.statusCode === 200) admitted += 1;
        else expect(response.statusCode).toBe(429);
      }
      expect(admitted).toBe(30);
      expect(await t.sessions.list(account.id, 'CLIENT')).toHaveLength(5);
      const types = (await t.events(account.id)).map(({ type }) => type);
      for (const type of ['LOGIN_SUCCEEDED', 'SESSION_REVOKED'] as const) {
        expect(types.filter((other) => other === type).length).toBeLessThanOrEqual(10);
      }
      expect(types.length).toBeLessThanOrEqual(30);
    },
  );

  describe('plafonds globaux épuisés par des adresses inconnues', () => {
    const TYPES = ['LOGIN_FAILED', 'ACCOUNT_LOCKED'] as const;
    let redis: Redis;
    const prefix = redisKeyPrefix('test');
    const { day, hour } = journalWindows(Date.now());
    const keys = TYPES.flatMap((type) => [
      `${prefix}jb:d:${type}:${String(day)}`,
      `${prefix}jb:a:pre:${type}:${String(day)}`,
    ]);

    beforeAll(async () => {
      redis = createRedisClient(integrationConfig(), () => undefined);
      await redis.connect();
      await redis.del(...keys);
      const budget = new RedisJournalBudget({ redis, keyPrefix: prefix });
      for (const type of TYPES) {
        // Une minute fictive par tranche de 60 : seul le plafond du jour est éprouvé.
        for (let i = 0; i < JOURNAL_DAILY_LIMITS[type]; i += 1) {
          const windows = { minute: Math.floor(i / 60), hour, day };
          await budget.admit(type, { path: 'anonymous' }, windows);
        }
      }
    });
    afterAll(async () => {
      // Compteurs partagés par les autres fichiers de la suite.
      await redis.del(...keys);
      redis.disconnect(false);
    });

    it(
      'le blocage de l’admin est encore écrit, sans écart de temps de réponse',
      { timeout: 120_000 },
      async () => {
        const admins = await seedMany(() => t.seed('ADMIN'));
        const [target] = admins;
        if (target === undefined) throw new Error('compte de test manquant');
        const results = await medians({
          unknown: (round) => timed('ADMIN', `inconnue-${String(round)}@exemple.test`, PASSWORD),
          admin: (round) =>
            timed('ADMIN', admins[1 + (round % (ACCOUNTS - 1))]?.email ?? '', WRONG_PASSWORD),
        });
        expectSimilar(results, results['unknown'] ?? Number.NaN);
        for (let i = 0; i < 5; i += 1) await timed('ADMIN', target.email, WRONG_PASSWORD);
        // Écriture après la réponse : la laisser aboutir.
        await expect
          .poll(async () => (await t.events(target.id)).map(({ type }) => type), { timeout: 5_000 })
          .toContain('ACCOUNT_LOCKED');
      },
    );
  });
});
