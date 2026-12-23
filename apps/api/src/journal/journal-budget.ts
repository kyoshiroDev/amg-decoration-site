// Budget du journal de sécurité (ADR-0024, section 9) : 2 Gio au pire sur 12 mois, soit 11 491 lignes
// de 512 octets par jour. Sources séparées, pour qu'un flot d'événements d'une source ne fasse pas
// taire les autres : commandes serveur hors budget, réserves propres à l'admin, plafond par compte
// client, plafonds globaux. Au-delà, l'événement est compté dans la synthèse de l'heure.
import type { SecurityEventType } from '@amg/api-db';
import type { SessionAudience } from '../session/session.types.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Lissage des plafonds globaux : lignes par minute et par type. */
export const JOURNAL_MINUTE_LIMIT = 60;
/** Par jour, par compte client et par type (chemins authentifiés). */
export const JOURNAL_CLIENT_DAILY_LIMIT = 10;
/** Par jour et par type : réserve admin des chemins authentifiés. */
export const JOURNAL_ADMIN_DAILY_LIMIT = 50;
/** Par jour et par type : réserve admin du chemin non authentifié. */
export const JOURNAL_ADMIN_ANONYMOUS_DAILY_LIMIT = 50;
/** Lignes des commandes serveur retenues pour le calcul (saisie manuelle au terminal). */
export const JOURNAL_SERVER_DAILY_ESTIMATE = 100;

/** Plafond global quotidien (jour UTC) de chaque type : 9 300 lignes au total. */
export const JOURNAL_DAILY_LIMITS: Readonly<Record<SecurityEventType, number>> = Object.freeze({
  LOGIN_FAILED: 2_000,
  LOGIN_SUCCEEDED: 1_500,
  SESSION_REVOKED: 1_000,
  LOGOUT: 500,
  ACCOUNT_LOCKED: 500,
  RATE_LIMITED: 500,
  ACCESS_DENIED: 500,
  CSRF_REJECTED: 500,
  MFA_FAILED: 500,
  MFA_SUCCEEDED: 500,
  MFA_ENROLLED: 100,
  MFA_RESET: 100,
  RECOVERY_CODE_USED: 100,
  RECOVERY_CODES_REGENERATED: 100,
  ENROLLMENT_CODE_ISSUED: 100,
  ACTIVATION_LINK_ISSUED: 100,
  ACTIVATION_LINK_CONSUMED: 100,
  ACTIVATION_LINK_REVOKED: 100,
  PASSWORD_CHANGED: 100,
  EMAIL_CHANGED: 100,
  ACCOUNT_DISABLED: 100,
  SESSIONS_REVOKED_ALL: 100,
  NEW_DEVICE_ALERT: 100,
});

export const JOURNAL_EVENT_TYPES = Object.freeze(
  Object.keys(JOURNAL_DAILY_LIMITS),
) as readonly SecurityEventType[];

export type JournalSource =
  /** Commande serveur : hors budget. */
  | { readonly path: 'server' }
  /** Aucune authentification : plafonds globaux seuls, quel que soit le compte visé. */
  | { readonly path: 'anonymous' }
  /** Mot de passe juste ou session valide, du compte `userId`. */
  | {
      readonly path: 'authenticated';
      readonly audience: SessionAudience;
      readonly userId: string;
    };

/** Fenêtres de l'instant `now` (jour et heure UTC, en numéros depuis l'origine). */
export interface JournalWindows {
  readonly minute: number;
  readonly hour: number;
  readonly day: number;
}

export function journalWindows(now: number): JournalWindows {
  return {
    minute: Math.floor(now / MINUTE),
    hour: Math.floor(now / HOUR),
    day: Math.floor(now / DAY),
  };
}

/** Début de l'heure numéro `hour`, en ISO 8601. */
export function journalHourIso(hour: number): string {
  return new Date(hour * HOUR).toISOString();
}

export interface SuppressedCount {
  readonly type: SecurityEventType;
  readonly suppressed: number;
  /** Dont ceux qui visaient l'admin. */
  readonly adminSuppressed: number;
}

export interface JournalBudgetStore {
  /** Décide et compte, atomiquement ; `false` : à ne pas écrire (compté dans l'heure). */
  admit(
    type: SecurityEventType,
    source: Exclude<JournalSource, { path: 'server' }>,
    windows: JournalWindows,
  ): Promise<boolean>;
  /**
   * Événement anonyme supprimé par les plafonds globaux et qui visait l'admin : place dans la réserve
   * propre à l'admin (`true` : à écrire, retiré des supprimés de l'heure).
   */
  admitAdminReserve(type: SecurityEventType, windows: JournalWindows): Promise<boolean>;
  /** Types qui ont des supprimés dans l'heure donnée. */
  suppressed(hour: number): Promise<readonly SuppressedCount[]>;
}
