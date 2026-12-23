// Codes de secours et codes d'enrôlement (ADR-0024, section 3) : 120 bits aléatoires en base32 de
// Crockford, 24 caractères affichés par groupes de quatre. La base ne garde qu'un HMAC-SHA-256
// poivré, lié au compte et à l'usage : le même code n'a pas la même empreinte sur deux comptes.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { RECOVERY_CODE_COUNT } from '@amg/shared-schemas';
import type { StoredCode } from './account/account-store.js';
import type { AuthKeys } from './keys/auth-keys.js';

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const CODE_BYTES = 15;

/** Code normalisé (24 caractères) : à n'afficher qu'une fois, jamais journalisé. */
export function generateCrockfordCode(): string {
  let bits = BigInt(`0x${randomBytes(CODE_BYTES).toString('hex')}`);
  let code = '';
  for (let i = 0; i < (CODE_BYTES * 8) / 5; i += 1) {
    code = ALPHABET.charAt(Number(bits & 31n)) + code;
    bits >>= 5n;
  }
  return code;
}

/** Forme affichée : `XXXX-XXXX-XXXX-XXXX-XXXX-XXXX`. */
export function formatCrockfordCode(code: string): string {
  return code.replace(/.{4}(?=.)/g, '$&-');
}

/** Un lot de codes de secours, tous différents. */
export function generateRecoveryCodes(): string[] {
  const codes = new Set<string>();
  while (codes.size < RECOVERY_CODE_COUNT) codes.add(generateCrockfordCode());
  return [...codes];
}

export type CodeKind = 'recovery' | 'enrollment';
const LABELS: Readonly<Record<CodeKind, string>> = Object.freeze({
  recovery: 'amg-recovery-v1',
  enrollment: 'amg-enrollment-v1',
});

/** HMAC-SHA-256 de `étiquette ‖ 0x00 ‖ user_id ‖ 0x00 ‖ code`, sous la sous-clé de l'usage. */
export function codeHmac(
  keys: AuthKeys,
  kind: CodeKind,
  userId: string,
  code: string,
): Buffer<ArrayBuffer> {
  const key = kind === 'recovery' ? keys.recoveryCodeKey : keys.enrollmentCodeKey;
  const digest = createHmac('sha256', key)
    .update([LABELS[kind], userId.toLowerCase(), code].join('\0'), 'utf8')
    .digest();
  return Buffer.from(digest);
}

/** Code correspondant, ou `null` : TOUTES les empreintes sont comparées, en temps constant. */
export function matchCode(
  stored: readonly StoredCode[],
  expected: Uint8Array,
  equal: (left: Uint8Array, right: Uint8Array) => boolean = timingSafeEqual,
): string | null {
  let matched: string | null = null;
  for (const { id, hmac } of stored) {
    if (hmac.length === expected.length && equal(hmac, expected)) matched = id;
  }
  return matched;
}
