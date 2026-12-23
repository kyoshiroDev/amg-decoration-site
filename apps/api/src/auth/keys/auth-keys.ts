// Clés de l'authentification (ADR-0024, sections 3 et 4), dérivées au démarrage des deux secrets
// `TOTP_KEYS` et `RECOVERY_PEPPER`. Aucune clé maîtresse n'est utilisée directement : HKDF-SHA-256
// (sel vide, `info` propre à chaque usage) en dérive une sous-clé par usage, si bien qu'aucune
// valeur calculée pour un usage ne sert à un autre.
//   TOTP_KEYS (par version) : secrets TOTP chiffrés, tickets d'enrôlement ;
//   RECOVERY_PEPPER : empreintes des codes de secours, des codes d'enrôlement, et de l'email dans
//   les clés Redis des limiteurs (une liste d'adresses ne retrouve pas les comptes visés dans un
//   instantané de Redis).
// Les clés ne sortent que par les accesseurs ; toute sérialisation affiche un masque.
import { createHmac, hkdfSync } from 'node:crypto';
import { inspect } from 'node:util';
import { emailSchema } from '@amg/shared-schemas';
import { SECRET_MASK, type SecretValue } from '../../config/secret-value.js';
import { MASTER_KEY_BYTES, decodeMasterKey, parseTotpKeys } from './totp-keys.js';

/** `info` HKDF de chaque usage : jamais deux usages sous la même valeur. */
export const HKDF_INFO = Object.freeze({
  totpSecret: 'amg-totp-secret-v1',
  enrollTicket: 'amg-totp-enroll-ticket-v1',
  recoveryCode: 'amg-recovery-code-v1',
  enrollmentCode: 'amg-enrollment-code-v1',
  accountHash: 'amg-account-hash-v1',
});

/** Sous-clé de 32 octets : HKDF-SHA-256, sel vide (RFC 5869 : sel absent = zéros de HashLen). */
export function deriveSubkey(master: Buffer, info: string): Buffer {
  return Buffer.from(hkdfSync('sha256', master, Buffer.alloc(0), info, MASTER_KEY_BYTES));
}

/** Sous-clés d'une version de clé TOTP. */
export interface TotpKeyVersion {
  readonly version: number;
  /** AES-256-GCM des secrets TOTP en base. */
  readonly secretKey: Buffer;
  /** AES-256-GCM des tickets d'enrôlement (jamais stockés). */
  readonly ticketKey: Buffer;
}

/** Secrets de l'API dont dérivent les clés de l'authentification. */
export interface AuthKeySecrets {
  readonly TOTP_KEYS: SecretValue;
  readonly RECOVERY_PEPPER: SecretValue;
}

/** Secret invalide malgré la validation de `loadEnv` (configuration construite à la main). */
export class AuthKeysError extends Error {
  constructor(name: string) {
    super(`${name} : format invalide`);
    this.name = 'AuthKeysError';
  }
}

/** Email normalisé comme `emailSchema` (minuscules, espaces retirés), même s'il est invalide. */
function normalizeEmail(email: string): string {
  const parsed = emailSchema.safeParse(email);
  return parsed.success ? parsed.data : email.trim().toLowerCase();
}

export class AuthKeys {
  readonly #totp: ReadonlyMap<number, TotpKeyVersion>;
  readonly #current: TotpKeyVersion;
  readonly #recoveryCode: Buffer;
  readonly #enrollmentCode: Buffer;
  readonly #accountHash: Buffer;

  constructor(secrets: AuthKeySecrets) {
    const parsed = parseTotpKeys(secrets.TOTP_KEYS.reveal());
    if (!parsed.ok) throw new AuthKeysError('TOTP_KEYS');
    const pepper = decodeMasterKey(secrets.RECOVERY_PEPPER.reveal());
    if (pepper === null) throw new AuthKeysError('RECOVERY_PEPPER');
    const totp = new Map<number, TotpKeyVersion>();
    for (const [version, master] of parsed.keys) {
      totp.set(
        version,
        Object.freeze({
          version,
          secretKey: deriveSubkey(master, HKDF_INFO.totpSecret),
          ticketKey: deriveSubkey(master, HKDF_INFO.enrollTicket),
        }),
      );
      master.fill(0);
    }
    const current = totp.get(parsed.currentVersion);
    if (current === undefined) throw new AuthKeysError('TOTP_KEYS');
    this.#totp = totp;
    this.#current = current;
    this.#recoveryCode = deriveSubkey(pepper, HKDF_INFO.recoveryCode);
    this.#enrollmentCode = deriveSubkey(pepper, HKDF_INFO.enrollmentCode);
    this.#accountHash = deriveSubkey(pepper, HKDF_INFO.accountHash);
    pepper.fill(0);
  }

  /** Version courante (chiffrement des nouveaux secrets et tickets). */
  get currentTotpKey(): TotpKeyVersion {
    return this.#current;
  }

  /** Version demandée (déchiffrement), ou `undefined` si elle n'est plus configurée. */
  totpKey(version: number): TotpKeyVersion | undefined {
    return this.#totp.get(version);
  }

  /** Versions configurées, croissantes (commande `rotate-totp-key`). */
  get totpVersions(): readonly number[] {
    return [...this.#totp.keys()].sort((left, right) => left - right);
  }

  /** Sous-clé HMAC des codes de secours. */
  get recoveryCodeKey(): Buffer {
    return this.#recoveryCode;
  }

  /** Sous-clé HMAC des codes d'enrôlement. */
  get enrollmentCodeKey(): Buffer {
    return this.#enrollmentCode;
  }

  /**
   * Empreinte de l'email normalisé dans les clés Redis (limiteurs, compteurs de blocage) :
   * HMAC-SHA-256 en hexadécimal. Adresses inconnues comprises (aucun oracle d'existence).
   */
  accountHash(email: string): string {
    return createHmac('sha256', this.#accountHash)
      .update(normalizeEmail(email), 'utf8')
      .digest('hex');
  }

  toString(): string {
    return SECRET_MASK;
  }

  toJSON(): string {
    return SECRET_MASK;
  }

  [inspect.custom](): string {
    return SECRET_MASK;
  }
}
