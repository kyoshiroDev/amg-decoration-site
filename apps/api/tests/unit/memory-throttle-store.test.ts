// Les compteurs et témoins en mémoire des tests HTTP respectent le même contrat que ceux de Redis
// (éprouvé contre un vrai Redis par tests/integration/throttle-store.test.ts).
import { MemorySessionStore, TestClock } from '../support/memory-session-store.js';
import { MemoryThrottleStore } from '../support/memory-throttle-store.js';
import { describeThrottleStoreContract } from '../support/throttle-store-contract.js';

describeThrottleStoreContract('mémoire (tests HTTP)', () => {
  const clock = new TestClock();
  const sessions = new MemorySessionStore(clock);
  return Promise.resolve({
    store: new MemoryThrottleStore(sessions),
    sessions,
    clock,
    elapse: (ms) => {
      clock.advance(ms);
      return Promise.resolve();
    },
  });
});
