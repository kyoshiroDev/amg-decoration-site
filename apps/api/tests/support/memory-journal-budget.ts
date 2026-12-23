// Budget du journal en mémoire (tests HTTP) : mêmes règles que les scripts Redis, vérifiées par le
// contrat commun (journal-budget-contract.ts). Les compteurs n'expirent pas : leurs clés portent la
// fenêtre.
import type { SecurityEventType } from '@amg/api-db';
import {
  JOURNAL_ADMIN_ANONYMOUS_DAILY_LIMIT,
  JOURNAL_ADMIN_DAILY_LIMIT,
  JOURNAL_CLIENT_DAILY_LIMIT,
  JOURNAL_DAILY_LIMITS,
  JOURNAL_EVENT_TYPES,
  JOURNAL_MINUTE_LIMIT,
  type JournalBudgetStore,
  type JournalSource,
  type JournalWindows,
  type SuppressedCount,
} from '../../src/journal/journal-budget.js';

export class MemoryJournalBudget implements JournalBudgetStore {
  readonly #counts = new Map<string, number>();
  /** Panne simulée de Redis. */
  failing = false;

  admit(
    type: SecurityEventType,
    source: Exclude<JournalSource, { path: 'server' }>,
    windows: JournalWindows,
  ): Promise<boolean> {
    if (this.failing) return Promise.reject(new Error('budget indisponible'));
    const { minute, day, hour } = windows;
    const admin = source.path === 'authenticated' && source.audience === 'ADMIN';
    const limits: [string, number][] = admin
      ? [[`a:auth:${type}:${String(day)}`, JOURNAL_ADMIN_DAILY_LIMIT]]
      : [
          [`m:${type}:${String(minute)}`, JOURNAL_MINUTE_LIMIT],
          [`d:${type}:${String(day)}`, JOURNAL_DAILY_LIMITS[type]],
        ];
    if (source.path === 'authenticated' && !admin) {
      limits.push([`u:${type}:${source.userId}:${String(day)}`, JOURNAL_CLIENT_DAILY_LIMIT]);
    }
    if (limits.some(([key, limit]) => this.#count(key) >= limit)) {
      this.#bump(`s:${type}:${String(hour)}`);
      if (admin) this.#bump(`s:a:${type}:${String(hour)}`);
      return Promise.resolve(false);
    }
    for (const [key] of limits) this.#bump(key);
    return Promise.resolve(true);
  }

  admitAdminReserve(type: SecurityEventType, { day, hour }: JournalWindows): Promise<boolean> {
    if (this.failing) return Promise.reject(new Error('budget indisponible'));
    const reserve = `a:pre:${type}:${String(day)}`;
    if (this.#count(reserve) >= JOURNAL_ADMIN_ANONYMOUS_DAILY_LIMIT) {
      this.#bump(`s:a:${type}:${String(hour)}`);
      return Promise.resolve(false);
    }
    this.#bump(reserve);
    const lost = `s:${type}:${String(hour)}`;
    this.#counts.set(lost, Math.max(0, this.#count(lost) - 1));
    return Promise.resolve(true);
  }

  suppressed(hour: number): Promise<readonly SuppressedCount[]> {
    if (this.failing) return Promise.reject(new Error('budget indisponible'));
    return Promise.resolve(
      JOURNAL_EVENT_TYPES.map((type) => ({
        type,
        suppressed: this.#count(`s:${type}:${String(hour)}`),
        adminSuppressed: this.#count(`s:a:${type}:${String(hour)}`),
      })).filter(({ suppressed }) => suppressed > 0),
    );
  }

  #count(key: string): number {
    return this.#counts.get(key) ?? 0;
  }

  #bump(key: string): void {
    this.#counts.set(key, this.#count(key) + 1);
  }
}
