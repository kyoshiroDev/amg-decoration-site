// Le magasin en mémoire des tests HTTP respecte le même contrat que le magasin Redis (éprouvé contre
// un vrai Redis par tests/integration/session-store.test.ts) : les tests HTTP en dépendent.
import { generateSessionToken, sessionTokenHash } from '../../src/session/session-token.js';
import { MemorySessionStore, TestClock } from '../support/memory-session-store.js';
import {
  describeSessionGenerationContract,
  type GenerationSubject,
} from '../support/session-generation-contract.js';
import { describeSessionStoreContract } from '../support/session-store-contract.js';

function makeSubject(): Promise<GenerationSubject> {
  const clock = new TestClock();
  const store = new MemorySessionStore(clock);
  return Promise.resolve({
    store,
    clock,
    cleanup: () => Promise.resolve(),
    plantDevice: (audience, userId, generation) => {
      const token = generateSessionToken();
      const device = { userId, generation, createdAt: clock.now(), counters: new Map() };
      store.devices.set(`${audience}:${sessionTokenHash(token)}`, device);
      return Promise.resolve(token);
    },
    deviceGeneration: (audience, token) => {
      const device = store.devices.get(`${audience}:${sessionTokenHash(token)}`);
      return Promise.resolve(device?.generation ?? null);
    },
  });
}

describeSessionStoreContract('mémoire (tests HTTP)', makeSubject);
describeSessionGenerationContract('mémoire (tests HTTP)', makeSubject);
