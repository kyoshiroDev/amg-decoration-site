// Identifiants de test : empreinte Argon2id réelle, secret TOTP chiffré pour le compte, codes de
// secours. Clés PUBLIQUES de test (test-config.ts).
import { randomUUID } from 'node:crypto';
import {
  codeHmac,
  formatCrockfordCode,
  generateCrockfordCode,
} from '../../src/auth/crockford-codes.js';
import { AuthKeys } from '../../src/auth/keys/auth-keys.js';
import { nodeRsArgon2 } from '../../src/auth/password/password-hasher.js';
import { encryptTotpSecret } from '../../src/auth/totp-cipher.js';
import { generateTotpSecret, hotp, totpStep } from '../../src/auth/totp.js';
import type { AccountSeed } from './account-store-contract.js';
import { loadTestConfig } from './test-config.js';

export const PASSWORD = 'une phrase de passe de test 42';
export const WRONG_PASSWORD = 'une autre phrase de passe 43';
export const testKeys = new AuthKeys(loadTestConfig().secrets);

let phc: Promise<string> | undefined;
/** Empreinte de `PASSWORD`, calculée une fois par fichier. */
export function passwordPhc(): Promise<string> {
  phc ??= nodeRsArgon2.hash(PASSWORD);
  return phc;
}

export interface TestCredentials {
  readonly seed: AccountSeed & { readonly id: string };
  readonly secret: Buffer;
  /** Codes de secours tels qu'affichés. */
  readonly codes: readonly string[];
}

/** Compte à mot de passe connu, avec ou sans second facteur (et trois codes de secours). */
export async function credentials(
  role: 'ADMIN' | 'CLIENT',
  options: { readonly factor?: boolean } = {},
): Promise<TestCredentials> {
  const id = randomUUID();
  const secret = generateTotpSecret();
  const codes = options.factor === true ? [0, 1, 2].map(() => generateCrockfordCode()) : [];
  return {
    secret,
    codes: codes.map(formatCrockfordCode),
    seed: {
      id,
      role,
      passwordHash: await passwordPhc(),
      factor:
        options.factor === true
          ? { ...encryptTotpSecret(testKeys, id, secret), lastUsedStep: null }
          : null,
      recoveryHmacs: codes.map((code) => codeHmac(testKeys, 'recovery', id, code)),
    },
  };
}

/** Code TOTP valable à `nowMs`, décalé de `offset` pas. */
export function totpCode(secret: Buffer, nowMs: number, offset = 0): string {
  return hotp(secret, totpStep(nowMs) + offset);
}

/** Code à 6 chiffres sûrement faux pour les trois pas admis. */
export function wrongTotpCode(secret: Buffer, nowMs: number): string {
  const valid = [-1, 0, 1].map((offset) => totpCode(secret, nowMs, offset));
  const wrong = ['000000', '111111', '222222', '333333'].find((code) => !valid.includes(code));
  return wrong ?? '444444';
}
