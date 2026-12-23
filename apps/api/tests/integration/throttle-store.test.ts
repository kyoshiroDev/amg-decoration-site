// Compteurs de blocage et témoins d'appareil contre un vrai Redis (ADR-0024, section 4), sous
// l'utilisateur ACL de l'API : même contrat qu'en mémoire, durées de vie posées, et mémoire occupée
// par 100 000 adresses inconnues tentées une fois. La sonde `amg_ci_probe` (CI seulement) mesure la
// mémoire et fait vieillir les clés : l'heure de Redis ne s'avance pas.
import { randomBytes, randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { passwordTargets } from '../../src/auth/throttle/lock-policies.js';
import { RedisThrottleStore } from '../../src/auth/throttle/redis-throttle-store.js';
import { createRedisClient } from '../../src/redis/redis-client.js';
import { RedisSessionStore } from '../../src/session/redis-session-store.js';
import { sessionTokenHash } from '../../src/session/session-token.js';
import { DEVICE_TTL_MS } from '../../src/session/session.types.js';
import { integrationConfig, probeConfig } from '../support/integration-env.js';
import { TestClock } from '../support/memory-session-store.js';
import {
  describeThrottleStoreContract,
  type ThrottleSubject,
} from '../support/throttle-store-contract.js';

const MINUTE = 60_000;
let redis: Redis;
let probe: Redis;
const errors: Error[] = [];

beforeAll(async () => {
  redis = createRedisClient(integrationConfig(), (error) => errors.push(error));
  probe = createRedisClient(probeConfig(), (error) => errors.push(error));
  await Promise.all([redis.connect(), probe.connect()]);
});

afterAll(() => {
  redis.disconnect(false);
  probe.disconnect(false);
});

const isolatedPrefix = (): string => `amg:test:th-${randomBytes(6).toString('hex')}:`;

async function keysOf(prefix: string): Promise<string[]> {
  const keys: string[] = [];
  let cursor = '0';
  do {
    const [next, batch] = await probe.scan(cursor, 'MATCH', `${prefix}*`, 'COUNT', 1_000);
    keys.push(...batch);
    cursor = next;
  } while (cursor !== '0');
  return keys;
}

function makeSubject(): ThrottleSubject & { readonly prefix: string } {
  const clock = new TestClock(Date.now());
  const prefix = isolatedPrefix();
  const options = { redis, keyPrefix: prefix, now: clock.now };
  return {
    prefix,
    clock,
    store: new RedisThrottleStore(options),
    sessions: new RedisSessionStore(options),
    elapse: async (ms) => {
      clock.advance(ms);
      for (const key of await keysOf(prefix)) {
        const ttl = await probe.pttl(key);
        // PEXPIRE à 0 ou moins supprime la clé ; une clé sans expiration (génération) reste.
        if (ttl >= 0) await probe.pexpire(key, ttl - ms);
      }
    },
  };
}

describeThrottleStoreContract('Redis (scripts Lua)', () => Promise.resolve(makeSubject()));

describe('stockage dans Redis', () => {
  it('durées de vie : 15 minutes sous le seuil, fin du blocage + 1 h au-delà', async () => {
    const { store, prefix } = makeSubject();
    const targets = passwordTargets('CLIENT', randomBytes(32).toString('hex'), '203.0.113.1');
    await store.attempt(targets);
    const keys = await keysOf(prefix);
    expect(keys).toHaveLength(2);
    for (const key of keys) {
      const ttl = await redis.pttl(key);
      expect(ttl).toBeGreaterThan(14 * MINUTE);
      expect(ttl).toBeLessThanOrEqual(15 * MINUTE);
    }
    for (let i = 0; i < 4; i += 1) await store.attempt(targets);
    const locked = await redis.pttl(keys.find((key) => key.includes(':lock:pwd:')) ?? '');
    expect(locked).toBeGreaterThan(60 * MINUTE);
    expect(locked).toBeLessThanOrEqual(61 * MINUTE);
  });

  it('témoin : empreinte seule dans la clé, 90 jours, index borné', async () => {
    const { store, prefix } = makeSubject();
    const userId = randomUUID();
    const token = (await store.issue({ userId, audience: 'ADMIN', generation: 0 })) ?? '';
    const keys = await keysOf(prefix);
    expect(keys.join('|')).not.toContain(token);
    const key = `${prefix}dev:ADMIN:${sessionTokenHash(token)}`;
    expect(keys.sort()).toEqual([`${prefix}dev-idx:ADMIN:${userId}`, key].sort());
    expect(await redis.pttl(key)).toBeGreaterThan(DEVICE_TTL_MS - MINUTE);
  });

  it('50 émissions concurrentes : 10 témoins dans Redis, pas un de plus', async () => {
    const { store, prefix } = makeSubject();
    const userId = randomUUID();
    await Promise.all(
      Array.from({ length: 50 }, () => store.issue({ userId, audience: 'CLIENT', generation: 0 })),
    );
    const keys = await keysOf(prefix);
    expect(keys.filter((key) => key.includes(':dev:CLIENT:'))).toHaveLength(10);
  });

  it('100 000 adresses inconnues tentées une fois : moins de 32 Mo', async () => {
    const store = new RedisThrottleStore({ redis, keyPrefix: 'amg:test:' });
    const usedMemory = async (): Promise<number> =>
      Number(/^used_memory:(\d+)/m.exec(await probe.info('memory'))?.[1]);
    const before = await usedMemory();
    for (let batch = 0; batch < 200; batch += 1) {
      const attempts = Array.from({ length: 500 }, (_, i) => {
        const ip = `198.${String(18 + (batch % 2))}.${String(batch)}.${String(i % 250)}`;
        return store.attempt(passwordTargets('CLIENT', randomBytes(32).toString('hex'), ip));
      });
      await Promise.all(attempts);
    }
    const used = (await usedMemory()) - before;
    const [sample] = await keysOf('amg:test:lock:ipacc:CLIENT:');
    const bytes = await probe.memory('USAGE', sample ?? '');
    expect(used, `${String(used)} octets, ${String(bytes)} pour une clé`).toBeLessThan(32_000_000);
    expect(used).toBeGreaterThan(1_000_000);
  }, 120_000);

  it('aucune erreur de connexion pendant la suite', () => {
    expect(errors).toEqual([]);
  });
});
