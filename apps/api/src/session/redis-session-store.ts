// Magasin de sessions sur Redis (ADR-0023, « Magasin de sessions » ; ADR-0024, section 1) : un script
// Lua par opération (session-scripts.ts, session-generation-scripts.ts), réponses relues par des
// schémas stricts (session-replies.ts). Toute erreur de Redis ou réponse inattendue devient
// `SessionStoreUnavailableError` (503) : jamais d'accès accordé par défaut.
import type { Redis } from 'ioredis';
import {
  PROMOTE_SCRIPT,
  REVOKE_ALL_SCRIPT,
  REVOKE_OTHERS_AND_ROTATE_SCRIPT,
} from './session-generation-scripts.js';
import {
  parseCount,
  parseCreation,
  parseGeneration,
  parseList,
  parseLookup,
  parsePromotion,
  parseReservation,
  parseRevoked,
  parseRotatedAlone,
  parseRotation,
  parseSettlement,
} from './session-replies.js';
import {
  CREATE_SCRIPT,
  LIST_SCRIPT,
  RESERVE_ATTEMPT_SCRIPT,
  REVOKE_PUBLIC_ID_SCRIPT,
  REVOKE_SCRIPT,
  ROTATE_SCRIPT,
  SETTLE_ATTEMPT_SCRIPT,
  VALIDATE_SCRIPT,
} from './session-scripts.js';
import {
  generatePublicId,
  generateSessionToken,
  isSessionToken,
  sessionTokenHash,
} from './session-token.js';
import {
  DEVICE_TTL_MS,
  MAX_PENDING_SESSIONS,
  PENDING_SESSION_POLICIES,
  SESSION_FAILURE_LIMIT,
  SESSION_FORMAT,
  SESSION_POLICIES,
  STORED_FIELDS,
  SessionStoreUnavailableError,
  type AttemptReservation,
  type AttemptSettlement,
  type AttemptVerdict,
  type IssuedSession,
  type NewSession,
  type OnceStore,
  type PromoteRequest,
  type PromotedSession,
  type RevokeOthersRequest,
  type RotateOptions,
  type RotatedAloneSession,
  type SessionAudience,
  type SessionCreation,
  type SessionLookup,
  type SessionPolicy,
  type SessionRecord,
  type SessionStore,
} from './session.types.js';

/** Ce dont le magasin a besoin d'un client Redis. */
export type SessionRedis = Pick<Redis, 'eval' | 'set' | 'del' | 'get' | 'incr'>;

export interface RedisSessionStoreOptions {
  readonly redis: SessionRedis;
  /** Préfixe des clés de l'environnement (`amg:<env>:`). */
  readonly keyPrefix: string;
  /** Horloge en millisecondes (injectée par les tests). */
  readonly now?: () => number;
  readonly policies?: Readonly<Record<SessionAudience, SessionPolicy>>;
}

/** Compte inconnu : génération d'une clé fixe, jamais écrite (même nombre d'allers-retours). */
const UNKNOWN_ACCOUNT = '00000000-0000-0000-0000-000000000000';

const flag = (value: boolean | undefined): string => (value === true ? '1' : '0');

export class RedisSessionStore implements SessionStore, OnceStore {
  readonly #redis: SessionRedis;
  readonly #prefix: string;
  readonly #now: () => number;
  readonly #policies: Readonly<Record<SessionAudience, SessionPolicy>>;

  constructor(options: RedisSessionStoreOptions) {
    this.#redis = options.redis;
    this.#prefix = options.keyPrefix;
    this.#now = options.now ?? Date.now;
    this.#policies = options.policies ?? SESSION_POLICIES;
  }

  #time(): string {
    return String(Math.trunc(this.#now()));
  }

  #generationKey(audience: SessionAudience, userId: string): string {
    return `${this.#prefix}gen:${audience}:${userId}`;
  }

  /** Toute erreur de Redis, y compris de lecture de la réponse, devient 503. */
  async #guard<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error: unknown) {
      throw new SessionStoreUnavailableError({ cause: error });
    }
  }

  /** Exécute un script ; ARGV[1] est toujours le préfixe des clés. */
  #run<T>(
    parse: (reply: unknown) => T,
    script: string,
    args: readonly (string | number)[],
  ): Promise<T> {
    return this.#guard(async () =>
      parse(await this.#redis.eval(script, 0, this.#prefix, ...args.map(String))),
    );
  }

  async create(session: NewSession): Promise<SessionCreation> {
    const complete = session.stage === 'AUTHENTICATED';
    const policy = complete
      ? this.#policies[session.audience]
      : PENDING_SESSION_POLICIES[session.stage];
    const limit = complete ? this.#policies[session.audience].maxSessions : MAX_PENDING_SESSIONS;
    const token = generateSessionToken();
    const now = Math.trunc(this.#now());
    const record: SessionRecord = {
      publicId: generatePublicId(),
      userId: session.userId,
      audience: session.audience,
      stage: session.stage,
      createdAt: now,
      lastSeenAt: now,
      absoluteExpiresAt: now + policy.absoluteLifetimeMs,
      idleTimeoutMs: policy.idleTimeoutMs,
      authenticatedAt: now,
      device: session.device,
      network: session.network,
      generation: session.generation,
      failures: 0,
      enrollmentAuthorized: session.enrollmentAuthorized === true,
      knownDevice: session.knownDevice === true,
    };
    const stored: Readonly<Record<(typeof STORED_FIELDS)[number], string>> = {
      v: SESSION_FORMAT,
      pid: record.publicId,
      uid: record.userId,
      aud: record.audience,
      stg: record.stage,
      ca: String(now),
      ls: String(now),
      ae: String(record.absoluteExpiresAt),
      it: String(record.idleTimeoutMs),
      aa: String(now),
      dev: record.device ?? '',
      net: record.network ?? '',
      gen: String(record.generation),
      fa: '0',
      enr: flag(record.enrollmentAuthorized),
      kd: flag(record.knownDevice),
    };
    const reply = await this.#run(parseCreation, CREATE_SCRIPT, [
      now,
      sessionTokenHash(token),
      session.generation,
      limit,
      ...STORED_FIELDS.map((field) => stored[field]),
    ]);
    return reply.status === 'created' ? { ...reply, token, record } : reply;
  }

  validate(token: string, audience: SessionAudience): Promise<SessionLookup> {
    return this.#run(parseLookup, VALIDATE_SCRIPT, [
      this.#time(),
      sessionTokenHash(token),
      audience,
    ]);
  }

  async rotate(
    token: string,
    audience: SessionAudience,
    options: RotateOptions = {},
  ): Promise<IssuedSession | null> {
    const newToken = generateSessionToken();
    const record = await this.#run(parseRotation, ROTATE_SCRIPT, [
      this.#time(),
      sessionTokenHash(token),
      audience,
      sessionTokenHash(newToken),
      generatePublicId(),
      flag(options.reauthenticated),
    ]);
    return record === null ? null : { token: newToken, record };
  }

  async promote(request: PromoteRequest): Promise<PromotedSession | null> {
    const policy = this.#policies[request.audience];
    const newToken = generateSessionToken();
    const promoted = await this.#run(parsePromotion, PROMOTE_SCRIPT, [
      this.#time(),
      sessionTokenHash(request.token),
      request.audience,
      sessionTokenHash(newToken),
      generatePublicId(),
      request.stage,
      request.sessionGeneration,
      request.secretChangeGeneration ?? request.sessionGeneration,
      flag(request.secretChangeGeneration !== undefined),
      policy.absoluteLifetimeMs,
      policy.idleTimeoutMs,
      policy.maxSessions,
    ]);
    return promoted === null ? null : { ...promoted, token: newToken };
  }

  async revokeOthersAndRotate(request: RevokeOthersRequest): Promise<RotatedAloneSession | null> {
    const newToken = generateSessionToken();
    const newDeviceToken = generateSessionToken();
    // Cookie d'appareil mal formé : ignoré avant tout hachage.
    const device = isSessionToken(request.deviceToken) ? sessionTokenHash(request.deviceToken) : '';
    const rotated = await this.#run(parseRotatedAlone, REVOKE_OTHERS_AND_ROTATE_SCRIPT, [
      this.#time(),
      sessionTokenHash(request.token),
      request.audience,
      sessionTokenHash(newToken),
      generatePublicId(),
      request.sessionGeneration,
      request.secretChangeGeneration ?? request.sessionGeneration,
      flag(request.reauthenticated),
      device,
      sessionTokenHash(newDeviceToken),
      DEVICE_TTL_MS,
    ]);
    if (rotated === null) return null;
    return {
      token: newToken,
      record: rotated.record,
      revoked: rotated.revoked,
      deviceToken: rotated.deviceReissued ? newDeviceToken : null,
    };
  }

  reserveAttempt(token: string, audience: SessionAudience): Promise<AttemptReservation> {
    return this.#run(parseReservation, RESERVE_ATTEMPT_SCRIPT, [
      this.#time(),
      sessionTokenHash(token),
      audience,
      SESSION_FAILURE_LIMIT,
    ]);
  }

  settleAttempt(
    token: string,
    audience: SessionAudience,
    verdict: AttemptVerdict,
  ): Promise<AttemptSettlement> {
    return this.#run(parseSettlement, SETTLE_ATTEMPT_SCRIPT, [
      this.#time(),
      sessionTokenHash(token),
      audience,
      SESSION_FAILURE_LIMIT,
      verdict,
    ]);
  }

  revoke(token: string, audience: SessionAudience): Promise<SessionRecord | null> {
    return this.#run(parseRevoked, REVOKE_SCRIPT, [sessionTokenHash(token), audience]);
  }

  async revokeByPublicId(
    userId: string,
    audience: SessionAudience,
    publicId: string,
  ): Promise<boolean> {
    const args = [audience, userId, publicId];
    return (await this.#run(parseCount, REVOKE_PUBLIC_ID_SCRIPT, args)) === 1;
  }

  revokeAll(userId: string, audience: SessionAudience): Promise<number> {
    return this.#run(parseCount, REVOKE_ALL_SCRIPT, [audience, userId]);
  }

  list(userId: string, audience: SessionAudience): Promise<readonly SessionRecord[]> {
    return this.#run(parseList, LIST_SCRIPT, [this.#time(), audience, userId]);
  }

  generation(userId: string | null, audience: SessionAudience): Promise<number> {
    const key = this.#generationKey(audience, userId ?? UNKNOWN_ACCOUNT);
    return this.#guard(async () => parseGeneration(await this.#redis.get(key)));
  }

  bumpGeneration(userId: string, audience: SessionAudience): Promise<number> {
    const key = this.#generationKey(audience, userId);
    return this.#guard(async () => parseCount(await this.#redis.incr(key)));
  }

  async beginSecretChange(session: SessionRecord): Promise<number | null> {
    const generation = await this.bumpGeneration(session.userId, session.audience);
    return generation === session.generation + 1 ? generation : null;
  }

  /** Anti-répétition : `SET NX PX`, vrai si la clé n'existait pas. */
  claim(key: string, windowMs: number): Promise<boolean> {
    return this.#guard(
      async () =>
        (await this.#redis.set(`${this.#prefix}once:${key}`, '1', 'PX', windowMs, 'NX')) === 'OK',
    );
  }

  async release(key: string): Promise<void> {
    await this.#guard(() => this.#redis.del(`${this.#prefix}once:${key}`));
  }
}
