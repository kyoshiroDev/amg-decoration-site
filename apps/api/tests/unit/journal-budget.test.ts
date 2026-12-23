// Budget du journal (ADR-0024, section 9) : calcul au pire sous 2 Gio, contrat du magasin en mémoire,
// décision et reprise par SecurityJournal, repli borné si Redis est injoignable, synthèse horaire.
import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { SecurityEventType, type SecurityEventInput } from '@amg/api-db';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  JOURNAL_ADMIN_ANONYMOUS_DAILY_LIMIT,
  JOURNAL_ADMIN_DAILY_LIMIT,
  JOURNAL_DAILY_LIMITS,
  JOURNAL_EVENT_TYPES,
  JOURNAL_SERVER_DAILY_ESTIMATE,
  journalHourIso,
  journalWindows,
} from '../../src/journal/journal-budget.js';
import { JournalSynthesis } from '../../src/journal/journal-synthesis.service.js';
import {
  JOURNAL_FALLBACK_DAILY_LIMIT,
  SecurityJournal,
} from '../../src/journal/security-journal.service.js';
import { describeJournalBudgetContract } from '../support/journal-budget-contract.js';
import {
  memoryInfrastructure,
  type MemoryInfrastructure,
} from '../support/memory-infrastructure.js';
import { MemoryJournalBudget } from '../support/memory-journal-budget.js';

const HOUR = 60 * 60_000;
const LOGIN_FAILED: SecurityEventInput = {
  type: 'LOGIN_FAILED',
  userId: null,
  actorId: null,
  ip: '203.0.113.7',
  device: null,
  details: { audience: 'ADMIN', reason: 'wrong-password', knownDevice: false },
};

describeJournalBudgetContract('mémoire (tests HTTP)', () => new MemoryJournalBudget());

let infra: MemoryInfrastructure;
let journal: SecurityJournal;

const makeJournal = () =>
  new SecurityJournal(infra.journal, infra.onceStore, infra.journalBudget, infra.now);

beforeEach(() => {
  // Pannes simulées : avertissements attendus.
  Logger.overrideLogger(false);
  infra = memoryInfrastructure();
  journal = makeJournal();
});

describe('plafonds', () => {
  it('tous les types de l’énumération, et un pire cas sous 2 Gio par an à 512 octets', () => {
    expect([...JOURNAL_EVENT_TYPES].sort()).toEqual(Object.values(SecurityEventType).sort());
    const types = JOURNAL_EVENT_TYPES.length;
    const global = Object.values(JOURNAL_DAILY_LIMITS).reduce((sum, limit) => sum + limit, 0);
    expect(global).toBe(9_300);
    const daily =
      global +
      types * JOURNAL_ADMIN_DAILY_LIMIT +
      2 * JOURNAL_ADMIN_ANONYMOUS_DAILY_LIMIT +
      JOURNAL_SERVER_DAILY_ESTIMATE +
      types * 24;
    expect(daily).toBe(11_202);
    expect(daily * 365 * 512).toBeLessThan(2 * 1024 ** 3);
  });
});

describe('écriture selon la source', () => {
  it('une commande serveur est toujours écrite, budget épuisé ou en panne', async () => {
    infra.journalBudget.failing = true;
    for (let i = 0; i < 200; i += 1) {
      expect(await journal.record(LOGIN_FAILED, { path: 'server' })).toBe('written');
    }
  });

  it('budget injoignable : repli borné par jour, sans exception', async () => {
    infra.journalBudget.failing = true;
    for (let i = 0; i < JOURNAL_FALLBACK_DAILY_LIMIT + 20; i += 1) {
      await journal.record(LOGIN_FAILED, { path: 'anonymous' });
    }
    expect(infra.journalEvents.events).toHaveLength(JOURNAL_FALLBACK_DAILY_LIMIT);
    infra.clock.advance(24 * HOUR);
    expect(await journal.record(LOGIN_FAILED, { path: 'anonymous' })).toBe('written');
  });

  it('écriture impossible : `failed`, jamais d’exception', async () => {
    infra.journalEvents.failing = true;
    expect(await journal.record(LOGIN_FAILED, { path: 'anonymous' })).toBe('failed');
  });

  it('anti-répétition : un événement supprimé par le budget garde sa clé', async () => {
    const source = { path: 'authenticated', audience: 'CLIENT', userId: randomUUID() } as const;
    for (let i = 0; i < 12; i += 1)
      await journal.recordOnce(`cle-${String(i)}`, LOGIN_FAILED, source);
    expect(infra.journalEvents.events).toHaveLength(10);
    const release = vi.spyOn(infra.onceStore, 'release');
    await journal.recordOnce('cle-11', LOGIN_FAILED, source);
    expect(release).not.toHaveBeenCalled();
  });
});

describe('synthèse horaire', () => {
  const synthesis = () =>
    new JournalSynthesis(infra.journalBudget, infra.onceStore, infra.now, makeJournal());
  const syntheses = () => infra.journalEvents.events.filter(({ type }) => type === 'RATE_LIMITED');

  /** Place l'horloge au début d'une heure, puis y supprime 10 événements. */
  const suppressTen = async (): Promise<string> => {
    infra.clock.advance(HOUR - (infra.clock.now() % HOUR));
    const { hour } = journalWindows(infra.clock.now());
    for (let i = 0; i < 70; i += 1) await journal.record(LOGIN_FAILED, { path: 'anonymous' });
    return journalHourIso(hour);
  };

  it('une seule par heure écoulée et par type, même avec deux répliques', async () => {
    const hour = await suppressTen();
    const replicas = [synthesis(), synthesis()];
    const runAll = () => Promise.all(replicas.map((replica) => replica.run()));
    await runAll();
    expect(syntheses()).toEqual([]);
    // L'heure vient de finir : marge d'une minute avant la synthèse.
    infra.clock.advance(HOUR);
    await runAll();
    expect(syntheses()).toEqual([]);
    infra.clock.advance(60_000);
    await runAll();
    await runAll();
    expect(syntheses()).toEqual([
      {
        type: 'RATE_LIMITED',
        userId: null,
        actorId: null,
        ip: null,
        device: null,
        details: {
          limiter: 'journal-budget',
          suppressedType: 'LOGIN_FAILED',
          suppressed: 10,
          adminSuppressed: 0,
          hour,
        },
      },
    ]);
  });

  it('écriture impossible : reprise au passage suivant', async () => {
    await suppressTen();
    infra.clock.advance(HOUR + 60_000);
    infra.journalEvents.failing = true;
    await synthesis().run();
    infra.journalEvents.failing = false;
    await synthesis().run();
    expect(syntheses()).toHaveLength(1);
  });

  it('budget en panne : erreur absorbée', async () => {
    infra.journalBudget.failing = true;
    await expect(synthesis().run()).resolves.toBeUndefined();
  });
});
