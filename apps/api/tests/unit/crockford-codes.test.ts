// Codes de secours et d'enrôlement (ADR-0024, section 3) : 120 bits en base32 de Crockford, empreinte
// poivrée liée au compte et à l'usage, comparaison de toutes les empreintes.
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { crockfordCodeSchema } from '@amg/shared-schemas';
import { describe, expect, it, vi } from 'vitest';
import {
  codeHmac,
  formatCrockfordCode,
  generateCrockfordCode,
  generateRecoveryCodes,
  matchCode,
} from '../../src/auth/crockford-codes.js';
import { testKeys } from '../support/credentials.js';

describe('codes à usage unique', () => {
  it('24 caractères de l’alphabet de Crockford, relus par le schéma partagé', () => {
    for (let i = 0; i < 200; i += 1) {
      const code = generateCrockfordCode();
      expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{24}$/);
      expect(crockfordCodeSchema.parse(formatCrockfordCode(code).toLowerCase())).toBe(code);
    }
    expect(formatCrockfordCode('0123456789ABCDEFGHJKMNPQ')).toBe('0123-4567-89AB-CDEF-GHJK-MNPQ');
  });

  it('un lot : 10 codes différents', () => {
    expect(new Set(generateRecoveryCodes()).size).toBe(10);
  });

  it('empreinte propre au compte et à l’usage', () => {
    const code = generateCrockfordCode();
    const user = randomUUID();
    const digest = codeHmac(testKeys, 'recovery', user, code);
    expect(digest).toHaveLength(32);
    expect(codeHmac(testKeys, 'recovery', user, code)).toEqual(digest);
    expect(codeHmac(testKeys, 'recovery', randomUUID(), code)).not.toEqual(digest);
    expect(codeHmac(testKeys, 'enrollment', user, code)).not.toEqual(digest);
  });

  it('compare toutes les empreintes, sans sortie anticipée', () => {
    const stored = [0, 1, 2].map((id) => ({ id: String(id), hmac: randomBytes(32) }));
    const equal = vi.fn(timingSafeEqual);
    expect(matchCode(stored, stored[0]?.hmac ?? Buffer.alloc(0), equal)).toBe('0');
    expect(equal).toHaveBeenCalledTimes(3);
    expect(matchCode(stored, randomBytes(32), equal)).toBeNull();
    expect(matchCode([], randomBytes(32), equal)).toBeNull();
  });
});
