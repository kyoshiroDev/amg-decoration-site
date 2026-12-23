// Compteurs de blocage et témoins d'appareil en mémoire des tests HTTP, aux mêmes règles que les
// scripts Lua (throttle-scripts.ts) ; contrat commun dans throttle-store-contract.ts. Partage les
// témoins, les générations, l'horloge et la panne simulée du magasin de sessions en mémoire.
import type { AttemptTarget, DeviceWitness } from '../../src/auth/throttle/lock-policies.js';
import {
  LOCK_ALERT_WINDOW_MS,
  MAX_DEVICES,
  type AttemptOutcome,
  type AttemptStore,
  type DeviceStore,
  type NewDevice,
} from '../../src/auth/throttle/throttle.types.js';
import {
  generateSessionToken,
  isSessionToken,
  sessionTokenHash,
} from '../../src/session/session-token.js';
import {
  DEVICE_TTL_MS,
  SessionStoreUnavailableError,
  type SessionAudience,
} from '../../src/session/session.types.js';
import type { MemoryCounter, MemoryDevice, MemorySessionStore } from './memory-session-store.js';

interface ExpiringCounter extends MemoryCounter {
  readonly expiresAt: number;
}

const ZERO: MemoryCounter = { attempts: 0, until: 0 };

export class MemoryThrottleStore implements AttemptStore, DeviceStore {
  readonly #sessions: MemorySessionStore;
  readonly #locks = new Map<string, ExpiringCounter>();
  readonly #alerts = new Map<string, number>();

  constructor(sessions: MemorySessionStore) {
    this.#sessions = sessions;
  }

  #atomic<T>(operation: (now: number) => T): Promise<T> {
    return new Promise((resolve) => {
      if (this.#sessions.unavailable) throw new SessionStoreUnavailableError();
      resolve(operation(this.#sessions.now()));
    });
  }

  #device(key: string, now: number): MemoryDevice | null {
    const device = this.#sessions.devices.get(key);
    if (device === undefined) return null;
    if (now < device.createdAt + DEVICE_TTL_MS) return device;
    this.#sessions.devices.delete(key);
    return null;
  }

  /** Témoin d'un compteur, s'il désigne toujours le même compte à la même génération. */
  #counters(
    target: Extract<AttemptTarget, { kind: 'device' }>,
    now: number,
  ): Map<string, MemoryCounter> | null {
    const device = this.#device(`${target.audience}:${target.witness.hash}`, now);
    if (device?.userId !== target.witness.userId) return null;
    return device.generation === target.witness.generation ? device.counters : null;
  }

  attempt(targets: readonly AttemptTarget[]): Promise<AttemptOutcome> {
    return this.#atomic((now): AttemptOutcome => {
      const states: MemoryCounter[] = [];
      for (const target of targets) {
        if (target.kind === 'device') {
          const counters = this.#counters(target, now);
          if (counters === null) return { status: 'device-gone' };
          states.push(counters.get(target.factor) ?? ZERO);
        } else {
          const counter = this.#locks.get(target.key);
          states.push(counter !== undefined && now < counter.expiresAt ? counter : ZERO);
        }
      }
      let retryAfterMs = 0;
      let scope: AttemptTarget['scope'] = 'account';
      targets.forEach((target, index) => {
        const wait = (states[index] ?? ZERO).until - now;
        if (wait > retryAfterMs) [retryAfterMs, scope] = [wait, target.scope];
      });
      if (retryAfterMs > 0) return { status: 'locked', scope, retryAfterMs };
      const counters = targets.map((target, index) => {
        const { policy } = target;
        const attempts = (states[index] ?? ZERO).attempts + 1;
        const lockMs =
          attempts >= policy.threshold
            ? Math.min(policy.baseMs * 2 ** (attempts - policy.threshold), policy.capMs)
            : 0;
        const until = lockMs > 0 ? now + lockMs : 0;
        if (target.kind === 'device') {
          this.#counters(target, now)?.set(target.factor, { attempts, until });
        } else {
          const locked = policy.lockedTtlMs + (policy.lockedTtlFrom === 'lock-end' ? lockMs : 0);
          const ttl = lockMs > 0 ? locked : policy.idleTtlMs;
          this.#locks.set(target.key, { attempts, until, expiresAt: now + ttl });
        }
        return { scope: target.scope, attempts, lockMs };
      });
      return { status: 'admitted', counters };
    });
  }

  clear(targets: readonly AttemptTarget[]): Promise<void> {
    return this.#atomic((now) => {
      for (const target of targets) {
        if (target.kind === 'device') this.#counters(target, now)?.delete(target.factor);
        else this.#locks.delete(target.key);
      }
    });
  }

  claimLockAlert(userId: string, audience: SessionAudience): Promise<boolean> {
    return this.#atomic((now) => {
      const key = `${audience}:${userId}`;
      if ((this.#alerts.get(key) ?? 0) > now) return false;
      this.#alerts.set(key, now + LOCK_ALERT_WINDOW_MS);
      return true;
    });
  }

  issue(device: NewDevice): Promise<string | null> {
    return this.#atomic((now) => {
      const { audience, userId, generation, previousToken } = device;
      if (this.#sessions.currentGeneration(audience, userId) !== generation) return null;
      const { devices } = this.#sessions;
      if (isSessionToken(previousToken)) {
        devices.delete(`${audience}:${sessionTokenHash(previousToken)}`);
      }
      const owned = [...devices]
        .filter(([key, other]) => key.startsWith(`${audience}:`) && other.userId === userId)
        .sort(([, a], [, b]) => a.createdAt - b.createdAt);
      const live = owned.filter(([, other]) => other.generation === generation);
      for (const [key] of owned) if (!live.some(([kept]) => kept === key)) devices.delete(key);
      for (const [key] of live.slice(0, Math.max(0, live.length + 1 - MAX_DEVICES))) {
        devices.delete(key);
      }
      const token = generateSessionToken();
      devices.set(`${audience}:${sessionTokenHash(token)}`, {
        userId,
        generation,
        createdAt: now,
        counters: new Map(),
      });
      return token;
    });
  }

  read(token: unknown, audience: SessionAudience): Promise<DeviceWitness | null> {
    if (!isSessionToken(token)) return Promise.resolve(null);
    return this.#atomic((now) => {
      const hash = sessionTokenHash(token);
      const device = this.#device(`${audience}:${hash}`, now);
      return device === null
        ? null
        : { hash, userId: device.userId, generation: device.generation };
    });
  }

  drop(witness: DeviceWitness, audience: SessionAudience): Promise<void> {
    return this.#atomic(() => {
      this.#sessions.devices.delete(`${audience}:${witness.hash}`);
    });
  }
}
