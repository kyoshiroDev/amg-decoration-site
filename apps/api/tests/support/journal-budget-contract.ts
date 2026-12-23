// Contrat du budget du journal (ADR-0024, section 9), commun au magasin en mémoire des tests HTTP et
// aux scripts Redis (tests/integration/journal-budget.test.ts).
import { randomUUID } from 'node:crypto';
import type { SecurityEventType } from '@amg/api-db';
import { beforeEach, describe, expect, it } from 'vitest';
import type {
  JournalBudgetStore,
  JournalSource,
  JournalWindows,
} from '../../src/journal/journal-budget.js';

type BudgetedSource = Exclude<JournalSource, { path: 'server' }>;

const ANONYMOUS: BudgetedSource = { path: 'anonymous' };
const admin = (): BudgetedSource => ({
  path: 'authenticated',
  audience: 'ADMIN',
  userId: randomUUID(),
});
const client = (): BudgetedSource => ({
  path: 'authenticated',
  audience: 'CLIENT',
  userId: randomUUID(),
});
const START: JournalWindows = { minute: 29_000_040, hour: 483_334, day: 20_138 };

export function describeJournalBudgetContract(
  name: string,
  makeStore: () => JournalBudgetStore,
): void {
  describe(`budget du journal : ${name}`, () => {
    let store: JournalBudgetStore;
    beforeEach(() => {
      store = makeStore();
    });

    /** Nombre d'événements admis sur `count` présentés ensemble. */
    const admitted = async (
      type: SecurityEventType,
      source: BudgetedSource,
      count: number,
      windows = START,
    ): Promise<number> => {
      const outcomes = await Promise.all(
        Array.from({ length: count }, () => store.admit(type, source, windows)),
      );
      return outcomes.filter(Boolean).length;
    };

    /** Épuise un plafond quotidien global, minute après minute. */
    const exhaust = async (type: SecurityEventType, limit: number): Promise<void> => {
      let total = 0;
      for (let i = 0; i * 60 < limit; i += 1) {
        total += await admitted(type, ANONYMOUS, 60, { ...START, minute: START.minute + i });
      }
      expect(total).toBe(limit);
    };

    it('plafond global : 60 par minute et par type, même en rafale concurrente', async () => {
      expect(await admitted('LOGIN_FAILED', ANONYMOUS, 80)).toBe(60);
      expect(await admitted('ACCOUNT_LOCKED', ANONYMOUS, 80)).toBe(60);
      const next = { ...START, minute: START.minute + 1 };
      expect(await admitted('LOGIN_FAILED', ANONYMOUS, 1, next)).toBe(1);
    });

    it('plafond quotidien par type, rouvert le lendemain', async () => {
      await exhaust('ACCESS_DENIED', 500);
      const later = { ...START, minute: START.minute + 100 };
      expect(await admitted('ACCESS_DENIED', ANONYMOUS, 5, later)).toBe(0);
      expect(await admitted('ACCESS_DENIED', ANONYMOUS, 5, { ...later, day: START.day + 1 })).toBe(
        5,
      );
    });

    it('compte client : 10 par jour et par type, sans entamer celui d’un autre', async () => {
      const one = client();
      expect(await admitted('PASSWORD_CHANGED', one, 15)).toBe(10);
      expect(await admitted('MFA_ENROLLED', one, 1)).toBe(1);
      expect(await admitted('PASSWORD_CHANGED', client(), 15)).toBe(10);
    });

    it('un événement de client refusé par son plafond ne prend rien au plafond global', async () => {
      const one = client();
      await admitted('LOGOUT', one, 200);
      expect(await admitted('LOGOUT', ANONYMOUS, 80)).toBe(50);
    });

    it('réserve admin authentifiée : 50 par type, indépendante des plafonds globaux', async () => {
      await exhaust('PASSWORD_CHANGED', 100);
      const later = { ...START, minute: START.minute + 10 };
      expect(await admitted('PASSWORD_CHANGED', client(), 1, later)).toBe(0);
      expect(await admitted('PASSWORD_CHANGED', admin(), 60, later)).toBe(50);
      // Elle ne prend rien aux plafonds globaux.
      expect(await admitted('LOGOUT', admin(), 50)).toBe(50);
      expect(await admitted('LOGOUT', ANONYMOUS, 80)).toBe(60);
    });

    it('réserve admin non authentifiée : 50 par type, distincte de l’authentifiée', async () => {
      const reserve = async (count: number) =>
        (
          await Promise.all(
            Array.from({ length: count }, () => store.admitAdminReserve('LOGIN_FAILED', START)),
          )
        ).filter(Boolean).length;
      expect(await reserve(60)).toBe(50);
      expect(await admitted('LOGIN_FAILED', admin(), 60)).toBe(50);
    });

    it('supprimés de l’heure : total, et part qui visait l’admin', async () => {
      await admitted('LOGIN_FAILED', ANONYMOUS, 70);
      await admitted('LOGOUT', admin(), 53);
      const other = { ...START, hour: START.hour + 1 };
      await admitted('LOGIN_FAILED', ANONYMOUS, 1, other);
      expect(await store.suppressed(START.hour)).toEqual([
        { type: 'LOGIN_FAILED', suppressed: 10, adminSuppressed: 0 },
        { type: 'LOGOUT', suppressed: 3, adminSuppressed: 3 },
      ]);
      expect(await store.suppressed(other.hour)).toEqual([
        { type: 'LOGIN_FAILED', suppressed: 1, adminSuppressed: 0 },
      ]);
    });

    it('repris sur la réserve admin, l’événement n’est plus un supprimé', async () => {
      await admitted('LOGIN_FAILED', ANONYMOUS, 112);
      for (let i = 0; i < 52; i += 1) await store.admitAdminReserve('LOGIN_FAILED', START);
      expect(await store.suppressed(START.hour)).toEqual([
        { type: 'LOGIN_FAILED', suppressed: 2, adminSuppressed: 2 },
      ]);
    });
  });
}
