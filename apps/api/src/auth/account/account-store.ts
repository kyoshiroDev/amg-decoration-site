// Contrat d'accès aux comptes pour l'authentification (ADR-0024) : lectures par compte et transactions
// verrouillées. Les services ne voient ni Prisma ni SQL ; les tests HTTP emploient un double en
// mémoire tenu au même contrat (tests/support/account-store-contract.ts).
import type { SessionAudience } from '../../session/session.types.js';
import type { EncryptedTotpSecret } from '../totp-cipher.js';
import type { ActivationLink, ActivationOutcome, ActivationRequest } from './activation.js';
import type { CodesRegeneration, FactorEnrollment, SecretChangeOutcome } from './secret-change.js';

export const ACCOUNT_STORE = Symbol('ACCOUNT_STORE');

export type AccountStatus = 'INVITED' | 'ACTIVE' | 'DISABLED';

/** Compte vu par l'authentification : jamais renvoyé ni journalisé. */
export interface Account {
  readonly id: string;
  readonly role: SessionAudience;
  readonly status: AccountStatus;
  readonly email: string;
  readonly displayName: string;
  readonly passwordHash: string | null;
}

/** Facteur TOTP confirmé (une ligne non confirmée est traitée comme absente). */
export interface StoredFactor extends EncryptedTotpSecret {
  readonly lastUsedStep: number | null;
}

/** Empreinte d'un code à usage unique encore utilisable. */
export interface StoredCode {
  readonly id: string;
  readonly hmac: Uint8Array;
}

/** Preuve du facteur déjà vérifiée, à consommer dans une transaction. */
export type FactorProof =
  | {
      readonly method: 'totp';
      readonly step: number;
      /** Secret chiffré lu à la vérification : la preuve ne vaut que pour ce facteur. */
      readonly secretCiphertext: Uint8Array<ArrayBuffer>;
    }
  | { readonly method: 'recovery'; readonly codeId: string };

export interface ConsumedProof {
  /** Codes de secours encore utilisables ; `null` pour un code TOTP. */
  readonly remaining: number | null;
}

export interface AccountStore {
  /** Une lecture par l'index unique de l'email, compte trouvé ou non. */
  findByEmail(email: string): Promise<Account | null>;
  findById(userId: string): Promise<Account | null>;
  confirmedFactor(userId: string): Promise<StoredFactor | null>;
  unusedRecoveryCodes(userId: string): Promise<readonly StoredCode[]>;
  /** Ré-empreinte : seulement si l'empreinte est encore `from`. */
  replacePasswordHash(userId: string, from: string, to: string): Promise<boolean>;
  recordLogin(userId: string): Promise<void>;
  /**
   * Consomme la preuve (anti-rejeu TOTP, ou code de secours) sous le verrou du compte ; `null` : déjà
   * consommée, ou compte devenu inactif ou sans mot de passe.
   */
  consumeProof(userId: string, proof: FactorProof): Promise<ConsumedProof | null>;
  /** Code d'enrôlement vivant (un au plus par compte). */
  liveEnrollmentCode(userId: string): Promise<StoredCode | null>;
  /** Révoque ce code d'enrôlement (5 essais faux) ; sans effet s'il n'est plus vivant. */
  revokeEnrollmentCode(codeId: string): Promise<void>;
  /** Premier facteur ou remplacement, avec un lot neuf de codes de secours. */
  enrollFactor(enrollment: FactorEnrollment): Promise<SecretChangeOutcome>;
  regenerateRecoveryCodes(regeneration: CodesRegeneration): Promise<SecretChangeOutcome>;
  /** Retrait du facteur et de tous les codes de secours. */
  disableFactor(userId: string, proof: FactorProof): Promise<SecretChangeOutcome>;
  /** Nouvelle empreinte, seulement si celle vérifiée (`from`) est encore en place. */
  changePassword(userId: string, from: string, to: string): Promise<boolean>;
  /** Lien vivant d'un compte de cette audience, non désactivé. */
  findActivationLink(
    tokenHash: Buffer<ArrayBuffer>,
    audience: SessionAudience,
  ): Promise<ActivationLink | null>;
  /** Révoque ce lien ; `false` : il n'était plus vivant. */
  revokeActivationLink(linkId: string): Promise<boolean>;
  activate(request: ActivationRequest): Promise<ActivationOutcome>;
}
