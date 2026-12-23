// Contrats des compteurs de blocage et des témoins d'appareil (ADR-0024, section 4). Toute erreur est
// levée en `SessionStoreUnavailableError` (503) : jamais de tentative admise sans compteur.
import type { SessionAudience } from '../../session/session.types.js';
import type { AttemptTarget, DeviceWitness, LockScope } from './lock-policies.js';

/** État d'un compteur après la réservation d'une tentative. */
export interface AttemptCounter {
  readonly scope: LockScope;
  readonly attempts: number;
  /** Blocage posé par cette tentative (0 : aucun). */
  readonly lockMs: number;
}

export type AttemptOutcome =
  /** Tentative réservée sur chaque compteur : la vérification peut avoir lieu. */
  | { readonly status: 'admitted'; readonly counters: readonly AttemptCounter[] }
  /** Un compteur est bloqué : rien n'a été compté, aucune vérification à faire. */
  | { readonly status: 'locked'; readonly scope: LockScope; readonly retryAfterMs: number }
  /** Témoin disparu ou périmé depuis sa lecture : reprendre avec les compteurs sans témoin. */
  | { readonly status: 'device-gone' };

export interface AttemptStore {
  /** Réserve une tentative sur tous les compteurs, ou sur aucun (un seul script). */
  attempt(targets: readonly AttemptTarget[]): Promise<AttemptOutcome>;
  /** Succès : remet à zéro les compteurs de la tentative, et eux seuls. */
  clear(targets: readonly AttemptTarget[]): Promise<void>;
  /** Alerte de blocage : vrai une fois par compte et par heure. */
  claimLockAlert(userId: string, audience: SessionAudience): Promise<boolean>;
}

export interface NewDevice {
  readonly userId: string;
  readonly audience: SessionAudience;
  readonly generation: number;
  /** Jeton du témoin présenté par le navigateur, remplacé. */
  readonly previousToken?: string | null;
}

export interface DeviceStore {
  /**
   * Témoin neuf après une authentification complète ; rend son jeton (pour le cookie seulement), ou
   * `null` si la génération du compte a changé.
   */
  issue(device: NewDevice): Promise<string | null>;
  /** Témoin du cookie ; `null` si mal formé (sans aucun hachage), inconnu ou expiré. */
  read(token: unknown, audience: SessionAudience): Promise<DeviceWitness | null>;
  /** Supprime un témoin ignoré (autre compte, génération périmée). */
  drop(witness: DeviceWitness, audience: SessionAudience): Promise<void>;
}

/** Témoins au plus par compte : au-delà, le plus ancien est supprimé. */
export const MAX_DEVICES = 10;

/** Une alerte de blocage au plus par compte et par heure. */
export const LOCK_ALERT_WINDOW_MS = 60 * 60_000;
