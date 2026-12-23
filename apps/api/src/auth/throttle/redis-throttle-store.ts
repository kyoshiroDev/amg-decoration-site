// Compteurs de blocage et témoins d'appareil sur Redis (ADR-0024, section 4) : un script Lua par
// opération (throttle-scripts.ts), réponses relues par des schémas stricts. Toute erreur devient
// `SessionStoreUnavailableError` (503) : jamais de tentative admise sans compteur.
import type { Redis } from 'ioredis';
import { z } from 'zod';
import {
  generateSessionToken,
  isSessionToken,
  sessionTokenHash,
} from '../../session/session-token.js';
import {
  DEVICE_TTL_MS,
  SessionStoreUnavailableError,
  type SessionAudience,
} from '../../session/session.types.js';
import { DEVICE_COUNTER_FIELDS, type AttemptTarget, type DeviceWitness } from './lock-policies.js';
import {
  ATTEMPT_SCRIPT,
  CLEAR_SCRIPT,
  DEVICE_DROP_SCRIPT,
  DEVICE_ISSUE_SCRIPT,
} from './throttle-scripts.js';
import {
  LOCK_ALERT_WINDOW_MS,
  MAX_DEVICES,
  type AttemptOutcome,
  type AttemptStore,
  type DeviceStore,
  type NewDevice,
} from './throttle.types.js';

export type ThrottleRedis = Pick<Redis, 'eval' | 'set' | 'hmget'>;

export interface RedisThrottleStoreOptions {
  readonly redis: ThrottleRedis;
  /** Préfixe des clés de l'environnement (`amg:<env>:`). */
  readonly keyPrefix: string;
  /** Horloge en millisecondes (injectée par les tests). */
  readonly now?: () => number;
}

const integer = z.number().int().min(0);
const attemptReply = z.union([
  z.tuple([z.literal('device-gone')]),
  z.tuple([z.literal('locked'), z.number().int().min(1), z.number().int().min(1)]),
  z.tuple([z.literal('admitted')], z.tuple([integer, integer])),
]);
const witnessReply = z.union([
  z.tuple([z.null(), z.null(), z.null()]),
  z.tuple([z.literal('1'), z.uuid(), z.string().regex(/^\d{1,15}$/)]),
]);

/** Valeurs d'un compteur, dans l'ordre lu par les scripts. */
function targetArguments(target: AttemptTarget): (string | number)[] {
  const { policy } = target;
  const identity =
    target.kind === 'lock'
      ? ['lock', target.key, '', '', '', '']
      : [
          'device',
          `dev:${target.audience}:${target.witness.hash}`,
          ...DEVICE_COUNTER_FIELDS[target.factor],
          target.witness.userId,
          target.witness.generation,
        ];
  return [
    ...identity,
    policy.threshold,
    policy.baseMs,
    policy.capMs,
    policy.idleTtlMs,
    policy.lockedTtlFrom,
    policy.lockedTtlMs,
  ];
}

export class RedisThrottleStore implements AttemptStore, DeviceStore {
  readonly #redis: ThrottleRedis;
  readonly #prefix: string;
  readonly #now: () => number;

  constructor(options: RedisThrottleStoreOptions) {
    this.#redis = options.redis;
    this.#prefix = options.keyPrefix;
    this.#now = options.now ?? Date.now;
  }

  async #guard<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error: unknown) {
      throw new SessionStoreUnavailableError({ cause: error });
    }
  }

  #run(script: string, args: readonly (string | number)[]): Promise<unknown> {
    const now = String(Math.trunc(this.#now()));
    return this.#redis.eval(script, 0, this.#prefix, now, ...args.map(String));
  }

  attempt(targets: readonly AttemptTarget[]): Promise<AttemptOutcome> {
    return this.#guard(async (): Promise<AttemptOutcome> => {
      const reply = attemptReply.parse(
        await this.#run(ATTEMPT_SCRIPT, [targets.length, ...targets.flatMap(targetArguments)]),
      );
      if (reply[0] === 'device-gone') return { status: 'device-gone' };
      if (reply[0] === 'locked') {
        const blocked = targets[reply[1] - 1];
        if (blocked === undefined) throw new RangeError('compteur inconnu');
        return { status: 'locked', scope: blocked.scope, retryAfterMs: reply[2] };
      }
      const [, ...counters] = reply;
      if (counters.length !== targets.length) throw new RangeError('compteurs manquants');
      return {
        status: 'admitted',
        counters: targets.map((target, index) => {
          const [attempts, lockMs] = counters[index] ?? [0, 0];
          return { scope: target.scope, attempts, lockMs };
        }),
      };
    });
  }

  async clear(targets: readonly AttemptTarget[]): Promise<void> {
    await this.#guard(() =>
      this.#run(CLEAR_SCRIPT, [targets.length, ...targets.flatMap(targetArguments)]),
    );
  }

  claimLockAlert(userId: string, audience: SessionAudience): Promise<boolean> {
    const key = `${this.#prefix}alert:lock:${audience}:${userId}`;
    return this.#guard(
      async () => (await this.#redis.set(key, '1', 'PX', LOCK_ALERT_WINDOW_MS, 'NX')) === 'OK',
    );
  }

  issue(device: NewDevice): Promise<string | null> {
    return this.#guard(async () => {
      const token = generateSessionToken();
      const issued = await this.#run(DEVICE_ISSUE_SCRIPT, [
        device.audience,
        device.userId,
        device.generation,
        sessionTokenHash(token),
        isSessionToken(device.previousToken) ? sessionTokenHash(device.previousToken) : '',
        DEVICE_TTL_MS,
        MAX_DEVICES,
      ]);
      return z.union([z.literal(0), z.literal(1)]).parse(issued) === 1 ? token : null;
    });
  }

  async read(token: unknown, audience: SessionAudience): Promise<DeviceWitness | null> {
    // Format strict avant tout hachage : un cookie mal formé ne coûte rien.
    if (!isSessionToken(token)) return null;
    return this.#guard(async () => {
      const hash = sessionTokenHash(token);
      const key = `${this.#prefix}dev:${audience}:${hash}`;
      const reply = witnessReply.parse(await this.#redis.hmget(key, 'v', 'uid', 'gen'));
      if (reply[0] === null) return null;
      return { hash, userId: reply[1], generation: Number(reply[2]) };
    });
  }

  async drop(witness: DeviceWitness, audience: SessionAudience): Promise<void> {
    await this.#guard(() =>
      this.#run(DEVICE_DROP_SCRIPT, [audience, witness.userId, witness.hash]),
    );
  }
}
