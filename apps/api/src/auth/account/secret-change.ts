// Opérations qui changent un secret du compte (ADR-0024, sections 1 et 3) : demandes déjà vérifiées,
// et issues possibles une fois dans la transaction. Seules des consommations conditionnelles peuvent
// encore échouer, sous concurrence.
import type { EncryptedTotpSecret } from '../totp-cipher.js';
import type { ConsumedProof, FactorProof } from './account-store.js';

export type SecretChangeOutcome =
  /** `consumed` : preuve de l'ancien facteur, quand l'opération en exige une. */
  | { readonly status: 'done'; readonly consumed: ConsumedProof | null }
  /** Preuve ou code d'enrôlement consommé, révoqué ou expiré entre-temps : rien n'est modifié. */
  | { readonly status: 'proof-refused' }
  /** Compte ou facteur changé entre-temps : rien n'est modifié. */
  | { readonly status: 'conflict' }
  /** Un nouveau code de secours existe déjà pour ce compte : à refaire avec un autre tirage. */
  | { readonly status: 'code-collision' };

export type EnrollmentTarget =
  /** Aucun facteur en place ; code d'enrôlement à consommer s'il est exigé. */
  | { readonly kind: 'first'; readonly enrollmentCodeId: string | null }
  | {
      readonly kind: 'replacement';
      readonly previousCiphertext: Uint8Array<ArrayBuffer>;
      readonly proof: FactorProof;
    };

export interface FactorEnrollment {
  readonly userId: string;
  readonly secret: EncryptedTotpSecret;
  /** Pas du code qui a confirmé le nouveau facteur : il ne peut plus servir. */
  readonly step: number;
  readonly recoveryHmacs: readonly Buffer<ArrayBuffer>[];
  readonly target: EnrollmentTarget;
}

export interface CodesRegeneration {
  readonly userId: string;
  readonly proof: FactorProof;
  readonly recoveryHmacs: readonly Buffer<ArrayBuffer>[];
}
