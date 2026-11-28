// Secrets de l'API, chacun lu depuis `<NOM>_FILE` (fichier monté par Compose, ADR-0023). Chaque lot
// ajoute ici les siens avec leurs bornes : base au lot 1, journal et Redis au lot 3, clés TOTP et
// poivre des codes au lot 4 (ADR-0024 ; la clé Resend est un secret du worker seul, lot 5). Aucun
// poivre de session : le jeton est un aléa de 256 bits, stocké sous son empreinte SHA-256.
import { DB_PASSWORD_MAX_LENGTH, DB_PASSWORD_MIN_LENGTH } from '@amg/api-db';
import {
  MAX_TOTP_KEY_VERSIONS,
  parseTotpKeys,
  recoveryPepperError,
} from '../auth/keys/totp-keys.js';
import type { SecretSpec } from './load-env.js';

/** Une entrée `<version>:<clé>` fait de 45 (`1:…`) à 47 caractères (`255:…`). */
const TOTP_KEYS_MAX_LENGTH = MAX_TOTP_KEY_VERSIONS * 47 + (MAX_TOTP_KEY_VERSIONS - 1);

export const API_SECRETS = [
  /** Mot de passe du rôle PostgreSQL de l'API (`amg_app`), jamais celui des migrations. */
  { name: 'DB_PASSWORD', minLength: DB_PASSWORD_MIN_LENGTH, maxLength: DB_PASSWORD_MAX_LENGTH },
  /** Mot de passe du rôle du journal de sécurité (`amg_journal`), propre à chaque environnement. */
  {
    name: 'DB_JOURNAL_PASSWORD',
    minLength: DB_PASSWORD_MIN_LENGTH,
    maxLength: DB_PASSWORD_MAX_LENGTH,
  },
  /** Mot de passe de l'utilisateur ACL Redis de l'API (`openssl rand -base64 32`). */
  { name: 'REDIS_PASSWORD', minLength: 32, maxLength: 256 },
  /**
   * Clés maîtresses des secrets TOTP et des tickets d'enrôlement, versionnées
   * (`1:<clé>[,2:<clé>…]`, la plus haute courante ; `openssl rand 32 | basenc --base64url | tr -d =`).
   */
  {
    name: 'TOTP_KEYS',
    minLength: 45,
    maxLength: TOTP_KEYS_MAX_LENGTH,
    validate: (raw: string) => {
      const parsed = parseTotpKeys(raw);
      return parsed.ok ? null : parsed.reason;
    },
  },
  /**
   * Clé maîtresse des empreintes des codes de secours et d'enrôlement et de l'email dans Redis
   * (32 octets en base64url sans remplissage, même commande).
   */
  { name: 'RECOVERY_PEPPER', minLength: 43, maxLength: 43, validate: recoveryPepperError },
] as const satisfies readonly SecretSpec[];

export type ApiSecrets = typeof API_SECRETS;
