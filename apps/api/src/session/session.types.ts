// Modèle des sessions (ADR-0023, « Sessions : durées et ré-authentification » et « Magasin de
// sessions » ; ADR-0024, section 1 : étapes, génération, sessions en attente) : politiques,
// enregistrement relu depuis le magasin, contrat du magasin.
import { MAX_SESSIONS, type SessionAudience } from '@amg/shared-schemas';
import { z } from 'zod';

export type { SessionAudience } from '@amg/shared-schemas';

/**
 * Étape d'authentification portée par la session : mot de passe vérifié et second facteur attendu
 * (`MFA_REQUIRED`) ou à enrôler (`MFA_ENROLL`), authentification complète (`AUTHENTICATED`).
 */
export const SESSION_STAGES = ['MFA_REQUIRED', 'MFA_ENROLL', 'AUTHENTICATED'] as const;
export type SessionStage = (typeof SESSION_STAGES)[number];
export type PendingStage = Exclude<SessionStage, 'AUTHENTICATED'>;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export interface SessionPolicy {
  readonly idleTimeoutMs: number;
  readonly absoluteLifetimeMs: number;
  readonly maxSessions: number;
}

/** Tableau de l'ADR : admin 30 min / 12 h / 3 sessions, client 24 h / 14 j / 5 sessions. */
export const SESSION_POLICIES: Readonly<Record<SessionAudience, SessionPolicy>> = Object.freeze({
  ADMIN: {
    idleTimeoutMs: 30 * MINUTE,
    absoluteLifetimeMs: 12 * HOUR,
    maxSessions: MAX_SESSIONS.ADMIN,
  },
  CLIENT: { idleTimeoutMs: DAY, absoluteLifetimeMs: 14 * DAY, maxSessions: MAX_SESSIONS.CLIENT },
});

export type PendingSessionPolicy = Pick<SessionPolicy, 'idleTimeoutMs' | 'absoluteLifetimeMs'>;

/** Délais propres des étapes en attente, jamais ceux de la session complète. */
export const PENDING_SESSION_POLICIES: Readonly<Record<PendingStage, PendingSessionPolicy>> =
  Object.freeze({
    MFA_REQUIRED: { idleTimeoutMs: 5 * MINUTE, absoluteLifetimeMs: 10 * MINUTE },
    MFA_ENROLL: { idleTimeoutMs: 10 * MINUTE, absoluteLifetimeMs: 20 * MINUTE },
  });

/** Sessions en attente au plus par compte, hors de la limite des sessions complètes. */
export const MAX_PENDING_SESSIONS = 3;

/** Essais de vérification d'une session, ratés ou en cours, avant sa révocation. */
export const SESSION_FAILURE_LIMIT = 5;

/** Durée de vie d'un témoin d'appareil (cookie et enregistrement Redis). */
export const DEVICE_TTL_MS = 90 * DAY;

/**
 * Champs d'un témoin d'appareil (hachage `dev:<audience>:<empreinte>`, ADR-0024 section 4) : version,
 * compte, génération, création, puis compteur et fin de blocage de chaque facteur (mot de passe,
 * TOTP, code de secours).
 */
export const DEVICE_FIELDS = ['v', 'uid', 'gen', 'ca', 'pn', 'pu', 'tn', 'tu', 'rn', 'ru'] as const;

/** Session telle que relue (dates en millisecondes depuis l'époque). */
export interface SessionRecord {
  readonly publicId: string;
  readonly userId: string;
  readonly audience: SessionAudience;
  readonly stage: SessionStage;
  readonly createdAt: number;
  readonly lastSeenAt: number;
  readonly absoluteExpiresAt: number;
  readonly idleTimeoutMs: number;
  /** Dernière authentification complète (ré-authentification récente, lot 4). */
  readonly authenticatedAt: number;
  readonly device: string | null;
  readonly network: string | null;
  /** Génération du compte à la création : périmée, la session est refusée et supprimée. */
  readonly generation: number;
  /** Essais ratés ou en cours dans cette session (codes en attente, ré-authentifications). */
  readonly failures: number;
  /** Enrôlement préautorisé par un code d'enrôlement déjà consommé (activation). */
  readonly enrollmentAuthorized: boolean;
  /** Ouverte avec un témoin d'appareil valide. */
  readonly knownDevice: boolean;
}

/** Horloge de l'API, en millisecondes (injectée, avancée à la main par les tests). */
export type Clock = () => number;

/** Une authentification est « récente » pendant 5 minutes. */
export const RECENT_AUTH_WINDOW_MS = 5 * MINUTE;

/** Fin (exclue) de la fenêtre des opérations sensibles. */
export function recentAuthUntil(record: SessionRecord): number {
  return record.authenticatedAt + RECENT_AUTH_WINDOW_MS;
}

/** Échéance d'inactivité d'une session (prolongée à chaque requête), bornée par l'échéance absolue. */
export function idleExpiresAt(record: SessionRecord): number {
  return Math.min(record.lastSeenAt + record.idleTimeoutMs, record.absoluteExpiresAt);
}

export interface NewSession {
  readonly userId: string;
  readonly audience: SessionAudience;
  readonly stage: SessionStage;
  readonly device: string | null;
  readonly network: string | null;
  /** Génération lue par l'appelant AVANT sa vérification : création refusée si elle a changé. */
  readonly generation: number;
  readonly enrollmentAuthorized?: boolean;
  readonly knownDevice?: boolean;
}

export interface IssuedSession {
  /** Jeton en clair, à ne poser que dans le cookie : jamais journalisé ni stocké. */
  readonly token: string;
  readonly record: SessionRecord;
}

export interface CreatedSession extends IssuedSession {
  /** Identifiants publics des sessions révoquées au-delà de la limite (les plus anciennes). */
  readonly evicted: readonly string[];
}

export type SessionCreation =
  | ({ readonly status: 'created' } & CreatedSession)
  /** Génération changée depuis sa lecture (secret changé, révocation globale) : 401. */
  | { readonly status: 'stale' }
  /** Trois sessions en attente, toutes d'appareils connus, et pas la nouvelle : 429. */
  | { readonly status: 'full'; readonly retryAfterMs: number };

export interface PromoteRequest {
  readonly token: string;
  readonly audience: SessionAudience;
  readonly stage: PendingStage;
  /** Génération de la session validée par la garde (`G0`). */
  readonly sessionGeneration: number;
  /**
   * Premier enrôlement : génération rendue par `beginSecretChange` (`G1`) ; toutes les autres
   * sessions sont supprimées, sous une génération neuve. Absente : connexion ordinaire, les autres
   * sessions restent.
   */
  readonly secretChangeGeneration?: number;
}

export interface PromotedSession extends CreatedSession {
  /** Sessions supprimées par un premier enrôlement (0 pour une connexion ordinaire). */
  readonly revoked: number;
}

export interface RevokeOthersRequest {
  readonly token: string;
  readonly audience: SessionAudience;
  /** Génération de la session validée par la garde (`G0`). */
  readonly sessionGeneration: number;
  /** `G1` après un changement de secret ; absente : `G0` (« fermer les autres sessions »). */
  readonly secretChangeGeneration?: number;
  readonly reauthenticated?: boolean;
  /** Témoin de l'appareil courant (cookie), réémis sous la nouvelle génération s'il est valide. */
  readonly deviceToken?: string | null;
}

export interface RotatedAloneSession extends IssuedSession {
  /** Sessions supprimées, la courante exclue. */
  readonly revoked: number;
  /** Nouveau témoin de l'appareil courant, à ne poser que dans son cookie. */
  readonly deviceToken: string | null;
}

/** Réservation d'un essai : accordée, refusée (5 essais déjà pris) ou session absente. */
export const ATTEMPT_RESERVATIONS = ['reserved', 'exhausted', 'absent'] as const;
export type AttemptReservation = (typeof ATTEMPT_RESERVATIONS)[number];

/**
 * Suite d'un essai réservé : échec (la session est révoquée si tous les essais sont pris), essai
 * rendu (non vérifié) ou réussite (compteur remis à zéro).
 */
export type AttemptVerdict = 'failed' | 'released' | 'succeeded';
export const ATTEMPT_SETTLEMENTS = ['kept', 'revoked', 'absent'] as const;
export type AttemptSettlement = (typeof ATTEMPT_SETTLEMENTS)[number];

/** Résultat de la validation d'un jeton présenté à une audience. */
export type SessionLookup =
  | { readonly status: 'valid'; readonly record: SessionRecord }
  | { readonly status: 'absent' }
  /** Session vivante d'une autre audience : refusée, sans être prolongée ni supprimée. */
  | { readonly status: 'audience'; readonly userId: string; readonly publicId: string };

export interface RotateOptions {
  /** Authentification complète à l'instant : date de dernière authentification remise à jour. */
  readonly reauthenticated?: boolean;
}

/**
 * Contrat du magasin. Toute erreur (Redis indisponible, réponse illisible) est levée en
 * `SessionStoreUnavailableError` : jamais d'accès accordé par défaut.
 */
export interface SessionStore {
  create(session: NewSession): Promise<SessionCreation>;
  validate(token: string, audience: SessionAudience): Promise<SessionLookup>;
  /** Nouvelle session sous un nouveau jeton, l'ancienne supprimée ; `null` si invalide. */
  rotate(
    token: string,
    audience: SessionAudience,
    options?: RotateOptions,
  ): Promise<IssuedSession | null>;
  /** Session en attente → session complète ; `null` : refus (401), session en attente perdue. */
  promote(request: PromoteRequest): Promise<PromotedSession | null>;
  /** Toutes les sessions du compte supprimées sauf la courante, réécrite ; `null` : refus (401). */
  revokeOthersAndRotate(request: RevokeOthersRequest): Promise<RotatedAloneSession | null>;
  /** Réserve un essai AVANT la vérification : jamais plus de 5 en cours ou ratés. */
  reserveAttempt(token: string, audience: SessionAudience): Promise<AttemptReservation>;
  settleAttempt(
    token: string,
    audience: SessionAudience,
    verdict: AttemptVerdict,
  ): Promise<AttemptSettlement>;
  /** Révoque la session du jeton (de cette audience) ; rend l'enregistrement révoqué. */
  revoke(token: string, audience: SessionAudience): Promise<SessionRecord | null>;
  /** Révoque une session complète du compte par son identifiant public ; `false` si inconnue. */
  revokeByPublicId(userId: string, audience: SessionAudience, publicId: string): Promise<boolean>;
  /** Génération neuve et toutes les sessions du compte révoquées, en attente comprises. */
  revokeAll(userId: string, audience: SessionAudience): Promise<number>;
  /** Sessions complètes et vivantes du compte, de la plus ancienne à la plus récente. */
  list(userId: string, audience: SessionAudience): Promise<readonly SessionRecord[]>;
  /** Génération du compte ; `null` (compte inconnu) : même lecture, sur une clé fixe. */
  generation(userId: string | null, audience: SessionAudience): Promise<number>;
  /** `INCR₁` sans session courante (activation, commande serveur) ; rend la nouvelle génération. */
  bumpGeneration(userId: string, audience: SessionAudience): Promise<number>;
  /**
   * `INCR₁` d'une opération qui change un secret et garde la session courante, AVANT sa
   * transaction : rend `G1`, ou `null` si `G1 ≠ G0 + 1` (une autre révocation a eu lieu : 401, rien
   * ne doit être modifié en base).
   */
  beginSecretChange(session: SessionRecord): Promise<number | null>;
}

/** Anti-répétition (événements de journal) : `true` la première fois dans la fenêtre. */
export interface OnceStore {
  claim(key: string, windowMs: number): Promise<boolean>;
  /** Libère une clé réservée dont l'événement n'a pas pu être écrit. */
  release(key: string): Promise<void>;
}

/** Magasin indisponible ou réponse inattendue : la requête reçoit 503, sans détail. */
export class SessionStoreUnavailableError extends Error {
  constructor(options?: ErrorOptions) {
    super('Magasin de sessions indisponible', options);
    this.name = 'SessionStoreUnavailableError';
  }
}

/** Version du format : un enregistrement d'une autre version (v1) est illisible, donc absent. */
export const SESSION_FORMAT = '2';

/** Format d'un enregistrement relu (champs du hachage Redis), refusé en bloc s'il s'écarte. */
const integer = z
  .string()
  .regex(/^\d{1,15}$/)
  .transform(Number);
const flag = z.enum(['0', '1']).transform((value) => value === '1');
export const storedSessionSchema = z
  .strictObject({
    v: z.literal(SESSION_FORMAT),
    pid: z.string().regex(/^[A-Za-z0-9_-]{22}$/),
    uid: z.uuid(),
    aud: z.enum(['ADMIN', 'CLIENT']),
    stg: z.enum(SESSION_STAGES),
    ca: integer,
    ls: integer,
    ae: integer,
    it: integer,
    aa: integer,
    dev: z.string().max(64),
    net: z.string().max(64),
    gen: integer,
    fa: integer,
    enr: flag,
    kd: flag,
  })
  .transform((raw): SessionRecord => ({
    publicId: raw.pid,
    userId: raw.uid,
    audience: raw.aud,
    stage: raw.stg,
    createdAt: raw.ca,
    lastSeenAt: raw.ls,
    absoluteExpiresAt: raw.ae,
    idleTimeoutMs: raw.it,
    authenticatedAt: raw.aa,
    device: raw.dev === '' ? null : raw.dev,
    network: raw.net === '' ? null : raw.net,
    generation: raw.gen,
    failures: raw.fa,
    enrollmentAuthorized: raw.enr,
    knownDevice: raw.kd,
  }));

/** Ordre des champs dans les scripts et leurs réponses (indices Lua à partir de 1). */
export const STORED_FIELDS = [
  'v',
  'pid',
  'uid',
  'aud',
  'stg',
  'ca',
  'ls',
  'ae',
  'it',
  'aa',
  'dev',
  'net',
  'gen',
  'fa',
  'enr',
  'kd',
] as const;
