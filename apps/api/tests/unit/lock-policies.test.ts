// Clés et seuils des compteurs de blocage (ADR-0024, section 4) : aucune adresse en clair, audiences
// séparées, valeurs du tableau de l'ADR ; un cookie d'appareil mal formé ne coûte aucun appel Redis.
import { randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  LOCK_POLICIES,
  codeTargets,
  enrollmentLinkTargets,
  enrollmentTargets,
  passwordTargets,
  type AttemptTarget,
} from '../../src/auth/throttle/lock-policies.js';
import { RedisThrottleStore } from '../../src/auth/throttle/redis-throttle-store.js';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

function keys(targets: readonly AttemptTarget[]): string[] {
  return targets.map((target) => (target.kind === 'lock' ? target.key : 'témoin'));
}

describe('compteurs de blocage', () => {
  it('seuils et durées du tableau de l’ADR', () => {
    expect(LOCK_POLICIES.ipAccount).toMatchObject({ threshold: 10, baseMs: 15 * MINUTE });
    expect(LOCK_POLICIES.password).toMatchObject({ threshold: 5, baseMs: MINUTE });
    expect(LOCK_POLICIES.password.capMs).toBe(15 * MINUTE);
    for (const policy of [LOCK_POLICIES.totp, LOCK_POLICIES.recovery]) {
      expect(policy).toMatchObject({ threshold: 5, baseMs: 15 * MINUTE, capMs: DAY });
      expect(policy).toMatchObject({ lockedTtlFrom: 'now', lockedTtlMs: 2 * DAY });
    }
  });

  it('la clé d’un compte dérive de 128 bits de l’empreinte de l’email, par audience', () => {
    const hash = randomBytes(32).toString('hex');
    const account = Buffer.from(hash.slice(0, 32), 'hex').toString('base64url');
    expect(keys(passwordTargets('ADMIN', hash, '203.0.113.1'))).toEqual([
      `lock:ipacc:ADMIN:203.0.113.1:${account}`,
      `lock:pwd:ADMIN:${account}`,
    ]);
    expect(keys(passwordTargets('CLIENT', hash, '203.0.113.1'))).not.toEqual(
      keys(passwordTargets('ADMIN', hash, '203.0.113.1')),
    );
  });

  it('codes : compteurs du compte distincts par facteur ; lien : ni jeton ni empreinte de la base', () => {
    const userId = randomUUID();
    expect(keys(codeTargets('totp', 'CLIENT', userId))).toEqual([`lock:totp:CLIENT:${userId}`]);
    expect(keys(codeTargets('recovery', 'CLIENT', userId))).toEqual([`lock:rec:CLIENT:${userId}`]);
    expect(keys(enrollmentTargets('ADMIN', userId))).toEqual([`lock:enr:ADMIN:${userId}`]);
    const linkHash = randomBytes(32);
    const [key = ''] = keys(enrollmentLinkTargets('ADMIN', linkHash, MINUTE));
    expect(key).toMatch(/^lock:enr-link:ADMIN:[A-Za-z0-9_-]{43}$/);
    expect(key).not.toContain(linkHash.toString('base64url'));
  });
});

describe('lecture du témoin d’appareil', () => {
  it('cookie mal formé : ignoré sans hachage ni appel à Redis', async () => {
    const refuse = (): never => {
      throw new Error('aucun appel attendu');
    };
    const store = new RedisThrottleStore({
      redis: { eval: refuse, set: refuse, hmget: refuse },
      keyPrefix: 'amg:test:',
    });
    for (const token of [null, '', 'x'.repeat(42), 'x'.repeat(4_096), '%'.repeat(43)]) {
      expect(await store.read(token, 'CLIENT')).toBeNull();
    }
  });
});
