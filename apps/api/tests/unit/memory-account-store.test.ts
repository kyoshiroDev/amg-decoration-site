// Les comptes en mémoire des tests HTTP respectent les mêmes contrats que ceux de PostgreSQL (éprouvés
// contre une vraie base par tests/integration/account-store.test.ts).
import { randomUUID } from 'node:crypto';
import {
  describeAccountStoreContract,
  type AccountSubject,
} from '../support/account-store-contract.js';
import { describeActivationContract } from '../support/activation-contract.js';
import { describeFactorChangesContract } from '../support/factor-changes-contract.js';
import {
  MemoryAccountStore,
  liveMemoryCode,
  liveMemoryLink,
} from '../support/memory-account-store.js';
import { TestClock } from '../support/memory-session-store.js';

function subject(): AccountSubject {
  const clock = new TestClock();
  const store = new MemoryAccountStore(clock);
  return {
    store,
    seed: ({ recoveryHmacs = [], enrollmentHmac, link, ...values } = {}) =>
      Promise.resolve(
        store.seed({
          ...values,
          recoveryCodes: recoveryHmacs.map((hmac) => ({ id: randomUUID(), hmac, consumed: false })),
          enrollmentCode:
            enrollmentHmac === undefined ? null : liveMemoryCode(enrollmentHmac, clock.now()),
          link:
            link === undefined ? null : liveMemoryLink(link.tokenHash, link.purpose, clock.now()),
        }),
      ),
    setStatus: (userId, status) => {
      const account = store.accounts.get(userId);
      if (account !== undefined) account.status = status;
      return Promise.resolve();
    },
  };
}

describeAccountStoreContract('mémoire (tests HTTP)', subject);
describeFactorChangesContract('mémoire (tests HTTP)', subject);
describeActivationContract('mémoire (tests HTTP)', subject);
