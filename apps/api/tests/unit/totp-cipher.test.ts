// Chiffrement des secrets TOTP et tickets d'enrôlement (ADR-0024, section 3) : AAD liée au compte et à
// la version, rotation de clé, échec de déchiffrement en erreur interne ; ticket de 76 caractères lié
// au compte et à la session, 10 minutes.
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { AuthKeys } from '../../src/auth/keys/auth-keys.js';
import {
  ENROLLMENT_TICKET_TTL_MS,
  TotpDecryptionError,
  decryptTotpSecret,
  encryptTotpSecret,
  openEnrollmentTicket,
  sealEnrollmentTicket,
} from '../../src/auth/totp-cipher.js';
import { generateTotpSecret } from '../../src/auth/totp.js';
import { SecretValue } from '../../src/config/secret-value.js';
import { statusOf } from '../../src/http/api-exception.filter.js';
import { generatePublicId } from '../../src/session/session-token.js';

const KEY_1 = 'ERERERERERERERERERERERERERERERERERERERERERE';
const KEY_2 = 'IiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiI';

function keys(totpKeys: string): AuthKeys {
  return new AuthKeys({
    TOTP_KEYS: new SecretValue(totpKeys),
    RECOVERY_PEPPER: new SecretValue('MzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzM'),
  });
}

const CURRENT = keys(`1:${KEY_1},2:${KEY_2}`);
const USER = randomUUID();
const NOW = Date.UTC(2026, 10, 28);

function flipped(bytes: Uint8Array): Buffer<ArrayBuffer> {
  const copy = Buffer.from(bytes);
  copy.writeUInt8(copy.readUInt8(0) ^ 1, 0);
  return copy;
}

describe('secret TOTP au repos', () => {
  it('chiffre sous la clé courante, IV neuf à chaque fois, et se relit', () => {
    const secret = generateTotpSecret();
    const first = encryptTotpSecret(CURRENT, USER, secret);
    const second = encryptTotpSecret(CURRENT, USER, secret);
    expect(first.keyVersion).toBe(2);
    expect(first.secretIv).toHaveLength(12);
    expect(first.secretAuthTag).toHaveLength(16);
    expect(first.secretCiphertext).toHaveLength(20);
    expect(first.secretIv).not.toEqual(second.secretIv);
    expect(first.secretCiphertext).not.toEqual(secret);
    expect(decryptTotpSecret(CURRENT, USER, first)).toEqual(secret);
  });

  it('déchiffre une version plus ancienne encore configurée, pas une version retirée', () => {
    const secret = generateTotpSecret();
    const old = encryptTotpSecret(keys(`1:${KEY_1}`), USER, secret);
    expect(decryptTotpSecret(CURRENT, USER, old)).toEqual(secret);
    expect(() => decryptTotpSecret(keys(`2:${KEY_2}`), USER, old)).toThrow(TotpDecryptionError);
  });

  it('refuse l’AAD d’un autre compte ou d’une autre version, même à clé égale', () => {
    const factor = encryptTotpSecret(CURRENT, USER, generateTotpSecret());
    expect(() => decryptTotpSecret(CURRENT, randomUUID(), factor)).toThrow(TotpDecryptionError);
    const sameKeyTwice = keys(`2:${KEY_2},3:${KEY_2}`);
    expect(() => decryptTotpSecret(sameKeyTwice, USER, { ...factor, keyVersion: 3 })).toThrow(
      TotpDecryptionError,
    );
  });

  it('refuse un chiffré, un IV ou une étiquette altérés : erreur interne (500), sans détail', () => {
    const factor = encryptTotpSecret(CURRENT, USER, generateTotpSecret());
    const altered = [
      { ...factor, secretCiphertext: flipped(factor.secretCiphertext) },
      { ...factor, secretIv: flipped(factor.secretIv) },
      { ...factor, secretAuthTag: flipped(factor.secretAuthTag) },
      { ...factor, secretAuthTag: factor.secretAuthTag.slice(0, 4) },
    ];
    for (const candidate of altered) {
      let caught: unknown;
      try {
        decryptTotpSecret(CURRENT, USER, candidate);
      } catch (error: unknown) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(TotpDecryptionError);
      expect(statusOf(caught)).toBe(500);
      expect(String(caught)).not.toContain(USER);
    }
  });
});

describe('ticket d’enrôlement', () => {
  const SESSION = generatePublicId();

  it('fait exactement 76 caractères et rend le secret à la même session', () => {
    const secret = generateTotpSecret();
    const { ticket, expiresAt } = sealEnrollmentTicket(CURRENT, USER, SESSION, secret, NOW);
    expect(ticket).toMatch(/^[A-Za-z0-9_-]{76}$/);
    expect(expiresAt).toBe(NOW + ENROLLMENT_TICKET_TTL_MS);
    expect(openEnrollmentTicket(CURRENT, USER, SESSION, ticket, NOW)).toEqual(secret);
  });

  it('expire à 10 minutes pile', () => {
    const { ticket, expiresAt } = sealEnrollmentTicket(
      CURRENT,
      USER,
      SESSION,
      generateTotpSecret(),
      NOW,
    );
    expect(openEnrollmentTicket(CURRENT, USER, SESSION, ticket, expiresAt - 1)).not.toBeNull();
    expect(openEnrollmentTicket(CURRENT, USER, SESSION, ticket, expiresAt)).toBeNull();
  });

  it('refuse un ticket d’une autre session, d’un autre compte ou d’une clé retirée', () => {
    const { ticket } = sealEnrollmentTicket(CURRENT, USER, SESSION, generateTotpSecret(), NOW);
    expect(openEnrollmentTicket(CURRENT, USER, generatePublicId(), ticket, NOW)).toBeNull();
    expect(openEnrollmentTicket(CURRENT, randomUUID(), SESSION, ticket, NOW)).toBeNull();
    expect(openEnrollmentTicket(keys(`1:${KEY_1}`), USER, SESSION, ticket, NOW)).toBeNull();
  });

  it('refuse un ticket de longueur fausse ou altéré, sans lever d’erreur', () => {
    const { ticket } = sealEnrollmentTicket(CURRENT, USER, SESSION, generateTotpSecret(), NOW);
    const altered = Buffer.from(ticket, 'base64url');
    altered.writeUInt8(altered.readUInt8(20) ^ 1, 20);
    for (const candidate of [
      '',
      ticket.slice(0, 75),
      `${ticket}A`,
      ticket.replace(/.$/, '='),
      altered.toString('base64url'),
    ]) {
      expect(openEnrollmentTicket(CURRENT, USER, SESSION, candidate, NOW)).toBeNull();
    }
  });

  it('n’est pas déchiffrable comme un secret en base (sous-clés distinctes)', () => {
    const { ticket } = sealEnrollmentTicket(CURRENT, USER, SESSION, generateTotpSecret(), NOW);
    const bytes = Buffer.from(ticket, 'base64url');
    expect(() =>
      decryptTotpSecret(CURRENT, USER, {
        keyVersion: bytes.readUInt8(0),
        secretIv: bytes.subarray(1, 13),
        secretCiphertext: bytes.subarray(13, 41),
        secretAuthTag: bytes.subarray(41),
      }),
    ).toThrow(TotpDecryptionError);
  });
});
