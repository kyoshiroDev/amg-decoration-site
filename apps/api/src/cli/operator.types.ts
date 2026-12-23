// Contrat des opérations de comptes réservées à l'exploitant (ADR-0024, section 8). Les secrets sont
// tirés par l'appelant et n'arrivent ici que sous forme d'empreintes.
import type { ActivationPurpose } from '@amg/api-db';
import type { AccountStatus } from '../auth/account/account-store.js';
import type { EncryptedTotpSecret } from '../auth/totp-cipher.js';
import type { SessionAudience } from '../session/session.types.js';

/** Vie des liens montrés dans un terminal, avant l'envoi par email du lot 5. */
export const TERMINAL_LINK_HOURS = 1;
export const ENROLLMENT_CODE_MINUTES = 30;

export interface OperatorAccount {
  readonly id: string;
  readonly role: SessionAudience;
  readonly status: AccountStatus;
}

/** Empreintes d'un lien et d'un code neufs ; celle du code dépend du compte. */
export interface NewCredentials {
  readonly tokenHash: Buffer<ArrayBuffer>;
  readonly enrollmentHmac: (userId: string) => Buffer<ArrayBuffer>;
}

export interface IssuedCredentials {
  readonly account: OperatorAccount;
  readonly purpose: ActivationPurpose;
  readonly linkExpiresAt: Date;
  readonly codeExpiresAt: Date;
  /** Usages des liens révoqués par cette émission. */
  readonly revokedLinks: readonly ActivationPurpose[];
}

export interface NewAdmin extends NewCredentials {
  readonly email: string;
  /** `null` : compte `INVITED` attendu, réémission seulement. */
  readonly displayName: string | null;
}

export interface StoredFactorSecret extends EncryptedTotpSecret {
  readonly userId: string;
}

/** Refus : `RefusedCommandError` ; émission simultanée : `ConcurrentIssuanceError`. */
export interface OperatorStore {
  find(email: string): Promise<OperatorAccount | null>;
  /** Refuse s'il existe un admin actif, ou invité sous une autre adresse. */
  createAdmin(admin: NewAdmin): Promise<IssuedCredentials>;
  resetMfa(userId: string, credentials: NewCredentials): Promise<IssuedCredentials>;
  issueEnrollmentCode(userId: string, hmac: Buffer<ArrayBuffer>): Promise<Date>;
  /** Usages des liens révoqués ; `codes` : codes d'enrôlement révoqués. */
  revokeLinks(
    userId: string,
  ): Promise<{ readonly links: readonly ActivationPurpose[]; readonly codes: number }>;
  /** Facteurs chiffrés sous une autre version que `version`. */
  factorsNotAt(version: number): Promise<readonly string[]>;
  /** Rechiffre un facteur sous le verrou du compte ; `false` : il a changé entre-temps. */
  reencryptFactor(
    userId: string,
    version: number,
    reencrypt: (secret: StoredFactorSecret) => EncryptedTotpSecret,
  ): Promise<boolean>;
  /** Nombre de facteurs par version de clé. */
  factorVersions(): Promise<readonly { readonly version: number; readonly count: number }[]>;
}
