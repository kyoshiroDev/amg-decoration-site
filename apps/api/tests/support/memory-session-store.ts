// Magasin de sessions en mémoire des tests HTTP, aux mêmes règles que les scripts Lua
// (session-scripts.ts, session-generation-scripts.ts) : le contrat commun
// (session-store-contract.ts) est éprouvé contre lui et contre un vrai Redis. Chaque opération est
// synchrone jusqu'à sa promesse, donc atomique comme un script. Interrupteur `unavailable` : toute
// opération échoue comme un Redis en panne.
import {
  generatePublicId,
  generateSessionToken,
  isSessionToken,
  sessionTokenHash,
} from '../../src/session/session-token.js';
import {
  MAX_PENDING_SESSIONS,
  PENDING_SESSION_POLICIES,
  SESSION_FAILURE_LIMIT,
  SESSION_POLICIES,
  SessionStoreUnavailableError,
  idleExpiresAt,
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
  type SessionRecord,
  type SessionStore,
} from '../../src/session/session.types.js';

/** Horloge des tests : avance à la main. */
export class TestClock {
  #now: number;

  constructor(start = Date.UTC(2026, 10, 27, 9, 0, 0)) {
    this.#now = start;
  }

  readonly now = (): number => this.#now;

  advance(ms: number): void {
    this.#now += ms;
  }
}

/** Compteur de blocage d'un facteur : tentatives et fin du blocage. */
export interface MemoryCounter {
  readonly attempts: number;
  readonly until: number;
}

/** Témoin d'appareil : même contenu que le hachage `dev:<audience>:<empreinte>`. */
export interface MemoryDevice {
  readonly userId: string;
  readonly generation: number;
  readonly createdAt: number;
  /** Compteurs par facteur, conservés quand le témoin est réémis. */
  readonly counters: Map<string, MemoryCounter>;
}

const accountKey = (audience: SessionAudience, userId: string): string => `${audience}:${userId}`;

type Kind = 'complete' | 'pending';

export class MemorySessionStore implements SessionStore, OnceStore {
  /** Panne simulée : chaque opération lève l'erreur du vrai magasin. */
  unavailable = false;
  /** Témoins d'appareil, par audience et empreinte (posés par les tests ou le magasin de témoins). */
  readonly devices = new Map<string, MemoryDevice>();
  readonly #sessions = new Map<string, SessionRecord>();
  readonly #generations = new Map<string, number>();
  readonly #claims = new Map<string, number>();
  readonly #clock: TestClock;

  constructor(clock: TestClock) {
    this.#clock = clock;
  }

  /** Opération atomique : panne simulée en tête, puis calcul synchrone. */
  #atomic<T>(operation: () => T): Promise<T> {
    return new Promise((resolve) => {
      if (this.unavailable) throw new SessionStoreUnavailableError();
      resolve(operation());
    });
  }

  /** Horloge et génération partagées avec les compteurs en mémoire (memory-throttle-store.ts). */
  now(): number {
    return this.#clock.now();
  }

  currentGeneration(audience: SessionAudience, userId: string): number {
    return this.#generation(audience, userId);
  }

  #generation(audience: SessionAudience, userId: string): number {
    return this.#generations.get(accountKey(audience, userId)) ?? 0;
  }

  #bump(audience: SessionAudience, userId: string): number {
    const next = this.#generation(audience, userId) + 1;
    this.#generations.set(accountKey(audience, userId), next);
    return next;
  }

  #alive(record: SessionRecord): boolean {
    return this.#clock.now() < idleExpiresAt(record);
  }

  /** Session vivante et de la génération courante ; sinon supprimée. */
  #usable(hash: string): SessionRecord | null {
    const record = this.#sessions.get(hash);
    if (record === undefined) return null;
    const current = this.#generation(record.audience, record.userId);
    if (this.#alive(record) && record.generation === current) return record;
    this.#sessions.delete(hash);
    return null;
  }

  #owned(userId: string, audience: SessionAudience, kind: Kind): [string, SessionRecord][] {
    const owned: [string, SessionRecord][] = [];
    for (const [hash, record] of [...this.#sessions]) {
      if (record.userId !== userId || record.audience !== audience) continue;
      if ((record.stage === 'AUTHENTICATED') !== (kind === 'complete')) continue;
      if (this.#usable(hash) !== null) owned.push([hash, record]);
    }
    return owned.sort(([, a], [, b]) => a.createdAt - b.createdAt);
  }

  #evict(userId: string, audience: SessionAudience, keep: string): string[] {
    const owned = this.#owned(userId, audience, 'complete');
    const excess = Math.max(0, owned.length - SESSION_POLICIES[audience].maxSessions);
    const victims = owned.filter(([hash]) => hash !== keep).slice(0, excess);
    for (const [hash] of victims) this.#sessions.delete(hash);
    return victims.map(([, record]) => record.publicId);
  }

  #wipe(userId: string, audience: SessionAudience, keep?: string): number {
    let count = 0;
    for (const [hash, record] of [...this.#sessions]) {
      if (record.userId !== userId || record.audience !== audience || hash === keep) continue;
      this.#sessions.delete(hash);
      count += 1;
    }
    return count;
  }

  create(session: NewSession): Promise<SessionCreation> {
    return this.#atomic((): SessionCreation => {
      const { userId, audience, stage } = session;
      if (session.generation !== this.#generation(audience, userId)) return { status: 'stale' };
      const policy =
        stage === 'AUTHENTICATED' ? SESSION_POLICIES[audience] : PENDING_SESSION_POLICIES[stage];
      const now = this.#clock.now();
      const token = generateSessionToken();
      const record: SessionRecord = {
        publicId: generatePublicId(),
        userId,
        audience,
        stage,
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
      const hash = sessionTokenHash(token);
      if (stage === 'AUTHENTICATED') {
        this.#sessions.set(hash, record);
        return {
          status: 'created',
          token,
          record,
          evicted: this.#evict(userId, audience, hash),
        };
      }
      const pending = this.#owned(userId, audience, 'pending');
      if (pending.length >= MAX_PENDING_SESSIONS) {
        const [oldest] = pending;
        const unknown = pending.find(([, other]) => !other.knownDevice);
        if (unknown === undefined && !record.knownDevice && oldest !== undefined) {
          return { status: 'full', retryAfterMs: Math.max(1, idleExpiresAt(oldest[1]) - now) };
        }
        const victim = unknown ?? oldest;
        if (victim !== undefined) this.#sessions.delete(victim[0]);
      }
      this.#sessions.set(hash, record);
      return { status: 'created', token, record, evicted: [] };
    });
  }

  validate(token: string, audience: SessionAudience): Promise<SessionLookup> {
    return this.#atomic((): SessionLookup => {
      const hash = sessionTokenHash(token);
      const record = this.#usable(hash);
      if (record === null) return { status: 'absent' };
      if (record.audience !== audience) {
        return { status: 'audience', userId: record.userId, publicId: record.publicId };
      }
      const touched = { ...record, lastSeenAt: this.#clock.now() };
      this.#sessions.set(hash, touched);
      return { status: 'valid', record: touched };
    });
  }

  /** Remplace `hash` par `record` sous un nouveau jeton. */
  #reissue(hash: string, record: SessionRecord): IssuedSession {
    const token = generateSessionToken();
    this.#sessions.delete(hash);
    this.#sessions.set(sessionTokenHash(token), record);
    return { token, record };
  }

  #rotated(record: SessionRecord, reauthenticated: boolean | undefined): SessionRecord {
    const now = this.#clock.now();
    return {
      ...record,
      publicId: generatePublicId(),
      lastSeenAt: now,
      ...(reauthenticated === true ? { authenticatedAt: now, failures: 0 } : {}),
    };
  }

  rotate(
    token: string,
    audience: SessionAudience,
    options: RotateOptions = {},
  ): Promise<IssuedSession | null> {
    return this.#atomic(() => {
      const hash = sessionTokenHash(token);
      const record = this.#usable(hash);
      if (record?.audience !== audience) return null;
      return this.#reissue(hash, this.#rotated(record, options.reauthenticated));
    });
  }

  /** Session du jeton si elle porte G0 et que le compte est à la génération attendue. */
  #expected(
    hash: string,
    request: PromoteRequest | RevokeOthersRequest,
    stage: SessionRecord['stage'],
  ): SessionRecord | null {
    const record = this.#sessions.get(hash);
    if (record === undefined) return null;
    if (!this.#alive(record)) {
      this.#sessions.delete(hash);
      return null;
    }
    if (record.audience !== request.audience || record.stage !== stage) return null;
    const expected = request.secretChangeGeneration ?? request.sessionGeneration;
    if (
      record.generation !== request.sessionGeneration ||
      this.#generation(record.audience, record.userId) !== expected
    ) {
      this.#sessions.delete(hash);
      return null;
    }
    return record;
  }

  promote(request: PromoteRequest): Promise<PromotedSession | null> {
    return this.#atomic(() => {
      const hash = sessionTokenHash(request.token);
      const pending = this.#expected(hash, request, request.stage);
      if (pending === null) return null;
      const { audience, userId } = pending;
      this.#sessions.delete(hash);
      let generation = pending.generation;
      let revoked = 0;
      if (request.secretChangeGeneration !== undefined) {
        generation = this.#bump(audience, userId);
        revoked = this.#wipe(userId, audience);
      }
      const now = this.#clock.now();
      const policy = SESSION_POLICIES[audience];
      const issued = this.#reissue(hash, {
        ...pending,
        publicId: generatePublicId(),
        stage: 'AUTHENTICATED',
        createdAt: now,
        lastSeenAt: now,
        authenticatedAt: now,
        absoluteExpiresAt: now + policy.absoluteLifetimeMs,
        idleTimeoutMs: policy.idleTimeoutMs,
        generation,
        failures: 0,
        enrollmentAuthorized: false,
      });
      const evicted = this.#evict(userId, audience, sessionTokenHash(issued.token));
      return { ...issued, evicted, revoked };
    });
  }

  revokeOthersAndRotate(request: RevokeOthersRequest): Promise<RotatedAloneSession | null> {
    return this.#atomic(() => {
      const hash = sessionTokenHash(request.token);
      const record = this.#expected(hash, request, 'AUTHENTICATED');
      if (record === null) return null;
      const { audience, userId } = record;
      const generation = this.#bump(audience, userId);
      const revoked = this.#wipe(userId, audience, hash);
      const issued = this.#reissue(hash, {
        ...this.#rotated(record, request.reauthenticated),
        generation,
      });
      let deviceToken: string | null = null;
      if (isSessionToken(request.deviceToken)) {
        const oldKey = `${audience}:${sessionTokenHash(request.deviceToken)}`;
        const device = this.devices.get(oldKey);
        if (device?.userId === userId && device.generation === request.sessionGeneration) {
          deviceToken = generateSessionToken();
          this.devices.delete(oldKey);
          this.devices.set(`${audience}:${sessionTokenHash(deviceToken)}`, {
            ...device,
            generation,
            createdAt: this.#clock.now(),
          });
        }
      }
      return { ...issued, revoked, deviceToken };
    });
  }

  reserveAttempt(token: string, audience: SessionAudience): Promise<AttemptReservation> {
    return this.#atomic(() => {
      const hash = sessionTokenHash(token);
      const record = this.#usable(hash);
      if (record?.audience !== audience) return 'absent';
      if (record.failures >= SESSION_FAILURE_LIMIT) return 'exhausted';
      this.#sessions.set(hash, { ...record, failures: record.failures + 1 });
      return 'reserved';
    });
  }

  settleAttempt(
    token: string,
    audience: SessionAudience,
    verdict: AttemptVerdict,
  ): Promise<AttemptSettlement> {
    return this.#atomic(() => {
      const hash = sessionTokenHash(token);
      const record = this.#usable(hash);
      if (record?.audience !== audience) return 'absent';
      if (verdict === 'failed') {
        if (record.failures < SESSION_FAILURE_LIMIT) return 'kept';
        this.#sessions.delete(hash);
        return 'revoked';
      }
      const failures = verdict === 'released' ? Math.max(record.failures - 1, 0) : 0;
      this.#sessions.set(hash, { ...record, failures });
      return 'kept';
    });
  }

  revoke(token: string, audience: SessionAudience): Promise<SessionRecord | null> {
    return this.#atomic(() => {
      const hash = sessionTokenHash(token);
      const record = this.#sessions.get(hash);
      if (record?.audience !== audience) return null;
      this.#sessions.delete(hash);
      return record;
    });
  }

  revokeByPublicId(userId: string, audience: SessionAudience, publicId: string): Promise<boolean> {
    return this.#atomic(() => {
      const found = this.#owned(userId, audience, 'complete').find(
        ([, record]) => record.publicId === publicId,
      );
      return found !== undefined && this.#sessions.delete(found[0]);
    });
  }

  revokeAll(userId: string, audience: SessionAudience): Promise<number> {
    return this.#atomic(() => {
      this.#bump(audience, userId);
      return this.#wipe(userId, audience);
    });
  }

  list(userId: string, audience: SessionAudience): Promise<readonly SessionRecord[]> {
    return this.#atomic(() =>
      this.#owned(userId, audience, 'complete').map(([, record]) => record),
    );
  }

  generation(userId: string | null, audience: SessionAudience): Promise<number> {
    return this.#atomic(() => (userId === null ? 0 : this.#generation(audience, userId)));
  }

  bumpGeneration(userId: string, audience: SessionAudience): Promise<number> {
    return this.#atomic(() => this.#bump(audience, userId));
  }

  beginSecretChange(session: SessionRecord): Promise<number | null> {
    return this.#atomic(() => {
      const generation = this.#bump(session.audience, session.userId);
      return generation === session.generation + 1 ? generation : null;
    });
  }

  release(key: string): Promise<void> {
    return this.#atomic(() => {
      this.#claims.delete(key);
    });
  }

  claim(key: string, windowMs: number): Promise<boolean> {
    return this.#atomic(() => {
      const now = this.#clock.now();
      const until = this.#claims.get(key);
      if (until !== undefined && until > now) return false;
      this.#claims.set(key, now + windowMs);
      return true;
    });
  }
}
