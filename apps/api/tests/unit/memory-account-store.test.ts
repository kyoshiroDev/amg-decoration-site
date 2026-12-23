// Les comptes en mémoire des tests HTTP respectent le même contrat que ceux de PostgreSQL (éprouvé
// contre une vraie base par tests/integration/account-store.test.ts).
import { randomUUID } from 'node:crypto';
import { describeAccountStoreContract } from '../support/account-store-contract.js';
import { MemoryAccountStore } from '../support/memory-account-store.js';
import { TestClock } from '../support/memory-session-store.js';

describeAccountStoreContract('mémoire (tests HTTP)', () => {
  const store = new MemoryAccountStore(new TestClock());
  return {
    store,
    seed: ({ recoveryHmacs = [], ...values } = {}) =>
      Promise.resolve(
        store.seed({
          ...values,
          recoveryCodes: recoveryHmacs.map((hmac) => ({ id: randomUUID(), hmac, consumed: false })),
        }),
      ),
    setStatus: (userId, status) => {
      const account = store.accounts.get(userId);
      if (account !== undefined) account.status = status;
      return Promise.resolve();
    },
  };
});
