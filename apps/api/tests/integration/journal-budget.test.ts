// Budget du journal contre un vrai Redis, sous l'utilisateur ACL de l'API (ADR-0024, section 9) :
// même contrat qu'en mémoire, durées de vie des compteurs, une seule réplique écrit la synthèse.
import { randomBytes } from 'node:crypto';
import type { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { JournalWindows } from '../../src/journal/journal-budget.js';
import { RedisJournalBudget } from '../../src/journal/redis-journal-budget.js';
import { createRedisClient } from '../../src/redis/redis-client.js';
import { integrationConfig } from '../support/integration-env.js';
import { describeJournalBudgetContract } from '../support/journal-budget-contract.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const WINDOWS: JournalWindows = { minute: 7, hour: 5, day: 3 };
let redis: Redis;
const errors: Error[] = [];

beforeAll(async () => {
  redis = createRedisClient(integrationConfig(), (error) => errors.push(error));
  await redis.connect();
});

afterAll(() => {
  redis.disconnect(false);
});

const isolatedPrefix = (): string => `amg:test:jb-${randomBytes(6).toString('hex')}:`;

describeJournalBudgetContract(
  'Redis (scripts Lua)',
  () => new RedisJournalBudget({ redis, keyPrefix: isolatedPrefix() }),
);

describe('stockage dans Redis', () => {
  it('chaque compteur expire : 2 minutes, 48 heures, 3 heures', async () => {
    const prefix = isolatedPrefix();
    const store = new RedisJournalBudget({ redis, keyPrefix: prefix });
    const source = { path: 'authenticated', audience: 'CLIENT', userId: 'compte' } as const;
    for (let i = 0; i < 11; i += 1) await store.admit('LOGOUT', source, WINDOWS);
    await store.admit('LOGOUT', { ...source, audience: 'ADMIN' }, WINDOWS);
    for (let i = 0; i < 51; i += 1) await store.admitAdminReserve('LOGIN_FAILED', WINDOWS);
    const expected: [string, number][] = [
      ['m:LOGOUT:7', 2 * MINUTE],
      ['d:LOGOUT:3', 48 * HOUR],
      ['u:LOGOUT:compte:3', 48 * HOUR],
      ['a:auth:LOGOUT:3', 48 * HOUR],
      ['a:pre:LOGIN_FAILED:3', 48 * HOUR],
      ['s:LOGOUT:5', 3 * HOUR],
      ['s:a:LOGIN_FAILED:5', 3 * HOUR],
    ];
    for (const [key, ttl] of expected) {
      const remaining = await redis.pttl(`${prefix}jb:${key}`);
      expect(remaining, key).toBeGreaterThan(ttl - MINUTE);
      expect(remaining, key).toBeLessThanOrEqual(ttl);
    }
  });

  it('un supprimé repris sur la réserve admin garde sa durée de vie', async () => {
    const prefix = isolatedPrefix();
    const store = new RedisJournalBudget({ redis, keyPrefix: prefix });
    for (let i = 0; i < 62; i += 1)
      await store.admit('LOGIN_FAILED', { path: 'anonymous' }, WINDOWS);
    expect(await store.admitAdminReserve('LOGIN_FAILED', WINDOWS)).toBe(true);
    const key = `${prefix}jb:s:LOGIN_FAILED:5`;
    expect(await redis.get(key)).toBe('1');
    expect(await redis.pttl(key)).toBeGreaterThan(3 * HOUR - MINUTE);
  });

  it('aucune erreur de connexion pendant la suite', () => {
    expect(errors).toEqual([]);
  });
});
