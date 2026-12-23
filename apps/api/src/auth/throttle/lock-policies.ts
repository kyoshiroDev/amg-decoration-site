// Compteurs à blocage progressif (ADR-0024, section 4, tableau « Compteurs ») : seuils, durées et
// clés. Un compteur « compte seul » à fenêtre fixe permettrait de bloquer le titulaire à distance :
// il est contourné par le témoin d'appareil, dont les compteurs propres remplacent tous ceux sans
// témoin du facteur concerné, `lock:ipacc` compris.
import { createHash } from 'node:crypto';
import type { SessionAudience } from '../../session/session.types.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export interface LockPolicy {
  /** Tentative à partir de laquelle un blocage est posé (elle est encore admise). */
  readonly threshold: number;
  /** Premier blocage ; doublé à chaque tentative suivante, jusqu'au plafond. */
  readonly baseMs: number;
  readonly capMs: number;
  /** Vie de la clé sous le seuil, après la dernière tentative. */
  readonly idleTtlMs: number;
  /** Vie de la clé dès le seuil atteint, comptée depuis la fin du blocage ou depuis maintenant. */
  readonly lockedTtlFrom: 'lock-end' | 'now';
  readonly lockedTtlMs: number;
}

const policy = (
  threshold: number,
  baseMs: number,
  capMs: number,
  idleTtlMs: number,
  lockedTtlFrom: LockPolicy['lockedTtlFrom'],
  lockedTtlMs: number,
): LockPolicy => Object.freeze({ threshold, baseMs, capMs, idleTtlMs, lockedTtlFrom, lockedTtlMs });

export const LOCK_POLICIES = Object.freeze({
  ipAccount: policy(10, 15 * MINUTE, DAY, 15 * MINUTE, 'lock-end', HOUR),
  password: policy(5, MINUTE, 15 * MINUTE, 15 * MINUTE, 'lock-end', HOUR),
  totp: policy(5, 15 * MINUTE, DAY, 15 * MINUTE, 'now', 2 * DAY),
  recovery: policy(5, 15 * MINUTE, DAY, 15 * MINUTE, 'now', 2 * DAY),
  /**
   * Code d'enrôlement : 5 essais par code, jamais un 6e, même concurrent (blocage jusqu'à la fin de
   * vie du code). Au 5e échec, l'appelant révoque le code en base puis efface le compteur.
   */
  enrollment: policy(5, 30 * MINUTE, 30 * MINUTE, 30 * MINUTE, 'lock-end', 0),
});

/** Facteurs dont un témoin d'appareil porte ses propres compteurs, et leurs champs. */
export const DEVICE_COUNTER_FIELDS = Object.freeze({
  password: ['pn', 'pu'],
  totp: ['tn', 'tu'],
  recovery: ['rn', 'ru'],
} as const);
export type DeviceFactor = keyof typeof DEVICE_COUNTER_FIELDS;

/** Témoin d'appareil retenu : il désigne le compte et porte sa génération courante. */
export interface DeviceWitness {
  /** Empreinte SHA-256 du jeton du cookie. */
  readonly hash: string;
  readonly userId: string;
  readonly generation: number;
}

/** Portée d'un compteur (`ACCOUNT_LOCKED`, champ `scope`). */
export type LockScope = 'account' | 'device' | 'ip-account' | 'link';

export type AttemptTarget =
  | {
      readonly kind: 'lock';
      readonly scope: Exclude<LockScope, 'device'>;
      /** Clé sans le préfixe de l'environnement. */
      readonly key: string;
      readonly policy: LockPolicy;
    }
  | {
      readonly kind: 'device';
      readonly scope: 'device';
      readonly audience: SessionAudience;
      readonly factor: DeviceFactor;
      readonly witness: DeviceWitness;
      readonly policy: LockPolicy;
    };

/**
 * Empreinte de l'email dans une clé : 128 premiers bits du HMAC-SHA-256 (`AuthKeys.accountHash`), en
 * base64url. Assez pour qu'aucune collision ne soit réaliste, trois fois plus court en mémoire Redis.
 */
function accountPart(accountHash: string): string {
  return Buffer.from(accountHash, 'hex').subarray(0, 16).toString('base64url');
}

/** Mot de passe, sans témoin : IP et compte, puis compte seul (adresses inconnues comprises). */
export function passwordTargets(
  audience: SessionAudience,
  accountHash: string,
  ipGroup: string,
): readonly AttemptTarget[] {
  const account = accountPart(accountHash);
  return [
    {
      kind: 'lock',
      scope: 'ip-account',
      key: `lock:ipacc:${audience}:${ipGroup}:${account}`,
      policy: LOCK_POLICIES.ipAccount,
    },
    {
      kind: 'lock',
      scope: 'account',
      key: `lock:pwd:${audience}:${account}`,
      policy: LOCK_POLICIES.password,
    },
  ];
}

/** Code TOTP ou code de secours, sans témoin : deux compteurs distincts du compte. */
export function codeTargets(
  factor: 'totp' | 'recovery',
  audience: SessionAudience,
  userId: string,
): readonly AttemptTarget[] {
  const name = factor === 'totp' ? 'totp' : 'rec';
  return [
    {
      kind: 'lock',
      scope: 'account',
      key: `lock:${name}:${audience}:${userId}`,
      policy: LOCK_POLICIES[factor],
    },
  ];
}

/** Code d'enrôlement à la connexion d'un admin sans facteur. */
export function enrollmentTargets(
  audience: SessionAudience,
  userId: string,
): readonly AttemptTarget[] {
  return [
    {
      kind: 'lock',
      scope: 'account',
      key: `lock:enr:${audience}:${userId}`,
      policy: LOCK_POLICIES.enrollment,
    },
  ];
}

/** Code d'enrôlement à l'activation : compteur du lien, jusqu'à l'échéance du lien. */
export function enrollmentLinkTargets(
  audience: SessionAudience,
  linkTokenHash: Uint8Array,
  linkLifetimeMs: number,
): readonly AttemptTarget[] {
  // Empreinte de l'empreinte : la valeur de la base ne figure pas dans Redis.
  const link = createHash('sha256').update(linkTokenHash).digest('base64url');
  const lifetime = Math.max(1, Math.trunc(linkLifetimeMs));
  return [
    {
      kind: 'lock',
      scope: 'link',
      key: `lock:enr-link:${audience}:${link}`,
      policy: {
        ...LOCK_POLICIES.enrollment,
        baseMs: lifetime,
        capMs: lifetime,
        idleTtlMs: lifetime,
      },
    },
  ];
}

/** Compteur du témoin d'appareil : seul compteur du facteur quand un témoin est retenu. */
export function deviceTargets(
  factor: DeviceFactor,
  audience: SessionAudience,
  witness: DeviceWitness,
): readonly AttemptTarget[] {
  const lockPolicy = LOCK_POLICIES[factor];
  return [{ kind: 'device', scope: 'device', audience, factor, witness, policy: lockPolicy }];
}
