// Infrastructure en mémoire des tests HTTP (`npm run test`, sans Redis ni base) : magasin de sessions
// en mémoire (memory-session-store.ts, même contrat que Redis), journal qui retient les événements,
// limitation de débit en mémoire du processus. Jamais utilisable hors de NODE_ENV=test (createApp le
// refuse).
import type { JournalWriter, SecurityEventInput } from '@amg/api-db';
import type { Infrastructure } from '../../src/infrastructure/infrastructure.js';
import { MemoryAccountStore } from './memory-account-store.js';
import { MemoryJournalBudget } from './memory-journal-budget.js';
import { MemorySessionStore, TestClock } from './memory-session-store.js';
import { MemoryThrottleStore } from './memory-throttle-store.js';

/** Journal des tests : événements décodés depuis les valeurs de l'INSERT paramétré. */
export class MemoryJournal {
  readonly events: SecurityEventInput[] = [];
  /** Panne simulée de la base du journal. */
  failing = false;

  readonly writer: JournalWriter = {
    $executeRaw: ((_strings: TemplateStringsArray, ...values: unknown[]) => {
      if (this.failing) return Promise.reject(new Error('journal indisponible'));
      const [type, userId, actorId, ip, device, details] = values;
      this.events.push({
        type,
        userId,
        actorId,
        ip,
        device,
        details: typeof details === 'string' ? (JSON.parse(details) as unknown) : details,
      } as SecurityEventInput);
      return Promise.resolve(1);
    }) as unknown as JournalWriter['$executeRaw'],
  };
}

export interface MemoryInfrastructure extends Infrastructure {
  readonly clock: TestClock;
  readonly store: MemorySessionStore;
  readonly throttle: MemoryThrottleStore;
  readonly accounts: MemoryAccountStore;
  readonly journalEvents: MemoryJournal;
  readonly journalBudget: MemoryJournalBudget;
}

export function memoryInfrastructure(clock = new TestClock()): MemoryInfrastructure {
  const store = new MemorySessionStore(clock);
  const throttle = new MemoryThrottleStore(store);
  const accounts = new MemoryAccountStore(clock);
  const journal = new MemoryJournal();
  return {
    clock,
    store,
    throttle,
    accounts,
    accountStore: accounts,
    journalEvents: journal,
    sessionStore: store,
    onceStore: store,
    attemptStore: throttle,
    deviceStore: throttle,
    now: clock.now,
    journal: journal.writer,
    journalBudget: new MemoryJournalBudget(),
    rateLimitRedis: null,
    start: () => undefined,
    close: () => Promise.resolve(),
  };
}
