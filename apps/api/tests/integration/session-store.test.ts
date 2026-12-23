// Magasin de sessions Redis et ses scripts Lua contre un vrai Redis (même digest que la production),
// sous l'utilisateur ACL de l'API (commandes et préfixe de clés limités) : même contrat que le
// magasin en mémoire des tests HTTP, plus ce que seul Redis montre (empreinte comme clé, expiration
// Redis posée, ACL).
import { randomBytes, randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRedisClient } from '../../src/redis/redis-client.js';
import { RedisSessionStore } from '../../src/session/redis-session-store.js';
import { generateSessionToken, sessionTokenHash } from '../../src/session/session-token.js';
import {
  DEVICE_TTL_MS,
  SESSION_POLICIES,
  STORED_FIELDS,
  SessionStoreUnavailableError,
} from '../../src/session/session.types.js';
import { integrationConfig } from '../support/integration-env.js';
import { TestClock } from '../support/memory-session-store.js';
import {
  describeSessionGenerationContract,
  type GenerationSubject,
} from '../support/session-generation-contract.js';
import {
  createSessionIn,
  describeSessionStoreContract,
} from '../support/session-store-contract.js';

let redis: Redis;
const errors: Error[] = [];

beforeAll(async () => {
  redis = createRedisClient(integrationConfig(), (error) => errors.push(error));
  await redis.connect();
});

afterAll(() => {
  redis.disconnect(false);
});

/** Préfixe propre à chaque magasin du test, sous le préfixe autorisé par l'ACL (`amg:test:`). */
function isolatedPrefix(): string {
  return `amg:test:it-${randomBytes(6).toString('hex')}:`;
}

function makeSubject(): Promise<GenerationSubject & { readonly prefix: string }> {
  // Horloge réelle au départ : les expirations Redis (PEXPIREAT) restent dans le futur.
  const clock = new TestClock(Date.now());
  const prefix = isolatedPrefix();
  return Promise.resolve({
    prefix,
    store: new RedisSessionStore({ redis, keyPrefix: prefix, now: clock.now }),
    clock,
    cleanup: () => Promise.resolve(),
    plantDevice: async (audience, userId, generation) => {
      const token = generateSessionToken();
      const hash = sessionTokenHash(token);
      const key = `${prefix}dev:${audience}:${hash}`;
      const fields = { v: '1', uid: userId, gen: String(generation), ca: String(clock.now()) };
      await redis.hset(key, { ...fields, pn: '2', pu: '0', tn: '0', tu: '0', rn: '0', ru: '0' });
      await redis.pexpire(key, DEVICE_TTL_MS);
      await redis.zadd(`${prefix}dev-idx:${audience}:${userId}`, String(clock.now()), hash);
      return token;
    },
    deviceGeneration: async (audience, token) => {
      const key = `${prefix}dev:${audience}:${sessionTokenHash(token)}`;
      const generation = await redis.hget(key, 'gen');
      return generation === null ? null : Number(generation);
    },
  });
}

describeSessionStoreContract('Redis (scripts Lua)', makeSubject);
describeSessionGenerationContract('Redis (scripts Lua)', makeSubject);

describe('stockage dans Redis', () => {
  it('la clé est l’empreinte du jeton ; ni le jeton ni un dérivé en clair dans les champs', async () => {
    const prefix = isolatedPrefix();
    const store = new RedisSessionStore({ redis, keyPrefix: prefix });
    const { token } = await createSessionIn(store, {
      userId: randomUUID(),
      audience: 'CLIENT',
      stage: 'AUTHENTICATED',
      device: null,
      network: null,
    });
    expect(await redis.exists(`${prefix}sess:${token}`)).toBe(0);
    const key = `${prefix}sess:${sessionTokenHash(token)}`;
    expect(await redis.exists(key)).toBe(1);
    const fields = await redis.hmget(key, ...STORED_FIELDS);
    expect(fields.join('|')).not.toContain(token);
    // Expiration Redis posée à l'échéance d'inactivité (ramasse-miettes).
    const ttl = await redis.pttl(key);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(SESSION_POLICIES.CLIENT.idleTimeoutMs);
  });

  it('un enregistrement v1 (lot 3) est illisible, donc absent', async () => {
    const prefix = isolatedPrefix();
    const store = new RedisSessionStore({ redis, keyPrefix: prefix });
    const { token, record } = await createSessionIn(store, {
      userId: randomUUID(),
      audience: 'CLIENT',
      stage: 'AUTHENTICATED',
      device: null,
      network: null,
    });
    await redis.hset(`${prefix}sess:${sessionTokenHash(token)}`, 'v', '1');
    expect(await store.validate(token, 'CLIENT')).toEqual({ status: 'absent' });
    expect(await store.rotate(token, 'CLIENT')).toBeNull();
    expect(await store.list(record.userId, 'CLIENT')).toEqual([]);
  });

  it('le témoin réémis garde ses compteurs, expire à 90 jours et remplace l’ancien dans l’index', async () => {
    const { store, plantDevice, prefix } = await makeSubject();
    const userId = randomUUID();
    const session = await createSessionIn(store, {
      userId,
      audience: 'ADMIN',
      stage: 'AUTHENTICATED',
      device: null,
      network: null,
    });
    const deviceToken = await plantDevice('ADMIN', userId, 0);
    const rotated = await store.revokeOthersAndRotate({
      token: session.token,
      audience: 'ADMIN',
      sessionGeneration: 0,
      deviceToken,
    });
    const hash = sessionTokenHash(rotated?.deviceToken ?? '');
    const key = `${prefix}dev:ADMIN:${hash}`;
    expect(await redis.hmget(key, 'uid', 'gen', 'pn')).toEqual([userId, '1', '2']);
    expect(await redis.pttl(key)).toBeGreaterThan(DEVICE_TTL_MS - 60_000);
    expect(await redis.zrange(`${prefix}dev-idx:ADMIN:${userId}`, '0', '-1')).toEqual([hash]);
  });

  it('la génération n’expire pas', async () => {
    const prefix = isolatedPrefix();
    const store = new RedisSessionStore({ redis, keyPrefix: prefix });
    const userId = randomUUID();
    await store.revokeAll(userId, 'CLIENT');
    expect(await redis.get(`${prefix}gen:CLIENT:${userId}`)).toBe('1');
    expect(await redis.pttl(`${prefix}gen:CLIENT:${userId}`)).toBe(-1);
  });

  it('l’utilisateur ACL de l’API n’atteint aucune clé hors de son préfixe ni aucune commande d’administration', async () => {
    await expect(redis.set('autre-projet:cle', '1')).rejects.toThrow(/NOPERM/);
    await expect(redis.get('amg:prod:sess:x')).rejects.toThrow(/NOPERM/);
    await expect(redis.keys('amg:test:*')).rejects.toThrow(/NOPERM/);
    await expect(redis.call('FLUSHALL')).rejects.toThrow(/NOPERM/);
    await expect(redis.call('CONFIG', 'GET', 'requirepass')).rejects.toThrow(/NOPERM/);
    // Un script ne contourne pas l'ACL : une clé hors préfixe y est refusée aussi.
    await expect(redis.eval("return redis.call('GET', 'autre-projet:cle')", 0)).rejects.toThrow(
      /NOPERM|permission/i,
    );
  });

  it('Redis injoignable : le magasin lève l’erreur d’indisponibilité, sans attendre', async () => {
    const down = createRedisClient(integrationConfig({ REDIS_PORT: '1' }), () => undefined);
    down.connect().catch(() => undefined);
    const store = new RedisSessionStore({ redis: down, keyPrefix: isolatedPrefix() });
    try {
      const started = Date.now();
      await expect(store.validate('A'.repeat(43), 'ADMIN')).rejects.toBeInstanceOf(
        SessionStoreUnavailableError,
      );
      expect(Date.now() - started).toBeLessThan(3_000);
    } finally {
      down.disconnect(false);
    }
  });

  it('aucune erreur de connexion pendant la suite', () => {
    expect(errors).toEqual([]);
  });
});
