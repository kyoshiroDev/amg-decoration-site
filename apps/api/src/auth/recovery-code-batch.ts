// Lot de codes de secours (ADR-0024, section 3) : affiché une seule fois, seules les empreintes vont
// en base. Un tirage déjà connu du compte (23505, hors de toute probabilité) est refait une fois.
import { codeHmac, formatCrockfordCode, generateRecoveryCodes } from './crockford-codes.js';
import type { SecretChangeOutcome } from './account/secret-change.js';
import type { AuthKeys } from './keys/auth-keys.js';

export interface IssuedBatch {
  readonly outcome: Exclude<SecretChangeOutcome, { status: 'code-collision' }>;
  /** Codes tels qu'affichés, à ne rendre que si l'opération a abouti. */
  readonly recoveryCodes: string[];
}

export async function withRecoveryCodes(
  keys: AuthKeys,
  userId: string,
  run: (hmacs: readonly Buffer<ArrayBuffer>[]) => Promise<SecretChangeOutcome>,
): Promise<IssuedBatch> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const codes = generateRecoveryCodes();
    const outcome = await run(codes.map((code) => codeHmac(keys, 'recovery', userId, code)));
    if (outcome.status !== 'code-collision') {
      return { outcome, recoveryCodes: codes.map(formatCrockfordCode) };
    }
  }
  throw new Error('Codes de secours : deux tirages en collision');
}
