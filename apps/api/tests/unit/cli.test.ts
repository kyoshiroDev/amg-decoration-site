// Commandes serveur (ADR-0024, section 8), sans base ni Redis : arguments, terminal exigé, saisies,
// ordre des opérations, lien et code affichés une fois et absents du journal, codes de sortie.
import { PassThrough } from 'node:stream';
import type { JournalWriter } from '@amg/api-db';
import { describe, expect, it, vi } from 'vitest';
import { parseCommand } from '../../src/cli/arguments.js';
import type { CommandContext } from '../../src/cli/command-context.js';
import { runCommand } from '../../src/cli/commands.js';
import {
  ConcurrentIssuanceError,
  RefusedCommandError,
  UsageError,
  outcomeOf,
} from '../../src/cli/exit-codes.js';
import { OperatorJournal } from '../../src/cli/operator-journal.js';
import type { IssuedCredentials, OperatorStore } from '../../src/cli/operator.types.js';
import { localTime, openTerminal, type TerminalStreams } from '../../src/cli/terminal.js';
import { TotpDecryptionError } from '../../src/auth/totp-cipher.js';
import { SessionStoreUnavailableError } from '../../src/session/session.types.js';
import { testKeys } from '../support/credentials.js';

const ID = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
const EMAIL = 'titulaire@exemple.test';
const AT = new Date('2026-12-01T10:00:00.000Z');
const ACTIVE_ADMIN = { id: ID, role: 'ADMIN', status: 'ACTIVE' } as const;

function issued(purpose: IssuedCredentials['purpose']): IssuedCredentials {
  return {
    account: ACTIVE_ADMIN,
    purpose,
    linkExpiresAt: AT,
    codeExpiresAt: AT,
    revokedLinks: ['INVITATION'],
  };
}

interface Harness {
  readonly context: CommandContext;
  readonly lines: string[];
  /** Appels et événements, dans l'ordre. */
  readonly trace: string[];
  readonly events: unknown[];
  readonly store: { [Key in keyof OperatorStore]: ReturnType<typeof vi.fn<OperatorStore[Key]>> };
}

function harness(answers: readonly string[], journalFails = false): Harness {
  const lines: string[] = [];
  const trace: string[] = [];
  const events: unknown[] = [];
  const queue = [...answers];
  const store = {
    find: vi.fn<OperatorStore['find']>(() => Promise.resolve(ACTIVE_ADMIN)),
    createAdmin: vi.fn<OperatorStore['createAdmin']>(() => Promise.resolve(issued('INVITATION'))),
    resetMfa: vi.fn<OperatorStore['resetMfa']>(() => {
      trace.push('transaction');
      return Promise.resolve(issued('MFA_RESET'));
    }),
    issueEnrollmentCode: vi.fn<OperatorStore['issueEnrollmentCode']>(() => Promise.resolve(AT)),
    revokeLinks: vi.fn<OperatorStore['revokeLinks']>(() =>
      Promise.resolve({ links: ['INVITATION' as const], codes: 1 }),
    ),
    factorsNotAt: vi.fn<OperatorStore['factorsNotAt']>(() => Promise.resolve([ID])),
    reencryptFactor: vi.fn<OperatorStore['reencryptFactor']>(() => Promise.resolve(true)),
    factorVersions: vi.fn<OperatorStore['factorVersions']>(() =>
      Promise.resolve([{ version: testKeys.currentTotpKey.version, count: 1 }]),
    ),
  };
  const executeRaw = (_sql: TemplateStringsArray, ...values: unknown[]): Promise<number> => {
    if (journalFails) return Promise.reject(new Error('journal indisponible'));
    events.push(values);
    trace.push(String(values[0]));
    return Promise.resolve(1);
  };
  const writer: JournalWriter = { $executeRaw: executeRaw as JournalWriter['$executeRaw'] };
  return {
    lines,
    trace,
    events,
    store,
    context: {
      terminal: {
        ask: () => Promise.resolve(queue.shift() ?? ''),
        print: (line) => {
          lines.push(line);
          if (line.startsWith("Lien d'activation")) trace.push('lien affiché');
        },
      },
      accounts: store,
      sessions: {
        bumpGeneration: () => {
          trace.push('INCR');
          return Promise.resolve(1);
        },
        revokeAll: () => {
          trace.push('REVOKE_ALL');
          return Promise.resolve(2);
        },
      },
      attempts: {
        clear: () => {
          trace.push('compteur effacé');
          return Promise.resolve();
        },
      },
      keys: testKeys,
      journal: new OperatorJournal(writer),
      origins: { ADMIN: 'https://admin.exemple.test', CLIENT: 'https://espace.exemple.test' },
    },
  };
}

describe('arguments', () => {
  it('commandes admises', () => {
    expect(parseCommand(['create-admin'])).toEqual({ name: 'create-admin' });
    expect(parseCommand(['reset-mfa', '--verified', 'callback'])).toEqual({
      name: 'reset-mfa',
      verified: 'callback',
    });
  });

  it.each([
    [[]],
    [['autre']],
    [['create-admin', EMAIL]],
    [['reset-mfa']],
    [['reset-mfa', '--verified']],
    [['reset-mfa', '--verified', 'email']],
    [['reset-mfa', '--verified', 'callback', EMAIL]],
  ])('refuse %j', (args) => {
    expect(() => parseCommand(args)).toThrow(UsageError);
  });
});

describe('terminal', () => {
  const streams = (input: boolean, output: boolean): TerminalStreams =>
    ({
      input: Object.assign(new PassThrough(), { isTTY: input }),
      output: Object.assign(new PassThrough(), { isTTY: output }),
    }) as unknown as TerminalStreams;

  it('refuse une entrée ou une sortie redirigée', () => {
    expect(() => openTerminal(streams(false, true))).toThrow(UsageError);
    expect(() => openTerminal(streams(true, false))).toThrow(UsageError);
  });

  it('rend la saisie ; fin de saisie : refus, jamais une attente sans fin', async () => {
    const answered = streams(true, true);
    const first = openTerminal(answered).ask('Adresse : ');
    answered.input.push('réponse\n');
    expect(await first).toBe('réponse');
    const ended = streams(true, true);
    const second = openTerminal(ended).ask('Adresse : ');
    ended.input.push(null);
    await expect(second).rejects.toThrow(UsageError);
  });

  it('échéances à l’heure de Paris, fuseau affiché', () => {
    expect(localTime(AT)).toMatch(/1 décembre 2026.*11:00:00 UTC\+1/);
  });
});

describe('commandes', () => {
  it('`create-admin` : lien et code affichés une fois, jamais journalisés', async () => {
    const t = harness([EMAIL, ` ${EMAIL.toUpperCase()} `, 'Titulaire']);
    t.store.find.mockResolvedValue(null);
    expect(await runCommand({ name: 'create-admin' }, t.context)).toBe(0);
    expect(t.store.createAdmin.mock.calls[0]?.[0]).toMatchObject({
      email: EMAIL,
      displayName: 'Titulaire',
    });
    const output = t.lines.join('\n');
    const token = /https:\/\/admin\.exemple\.test\/activation#([\w-]{43})$/m.exec(output)?.[1];
    const code = /(?:[0-9A-Z]{4}-){5}[0-9A-Z]{4}/.exec(output)?.[0];
    expect(token).toBeDefined();
    expect(code).toBeDefined();
    const journal = JSON.stringify(t.events);
    for (const secret of [token, code, code?.replaceAll('-', ''), EMAIL]) {
      expect(journal).not.toContain(secret);
    }
    expect(t.trace).toEqual([
      'lien affiché',
      'ACTIVATION_LINK_REVOKED',
      'ACTIVATION_LINK_ISSUED',
      'ENROLLMENT_CODE_ISSUED',
      'compteur effacé',
    ]);
  });

  it('`create-admin` sur un compte invité : réémission, sans redemander le nom', async () => {
    const t = harness([EMAIL, EMAIL]);
    t.store.find.mockResolvedValue({ ...ACTIVE_ADMIN, status: 'INVITED' });
    await runCommand({ name: 'create-admin' }, t.context);
    expect(t.store.createAdmin.mock.calls[0]?.[0].displayName).toBeNull();
  });

  it('saisies différentes ou invalides : refus avant toute lecture', async () => {
    for (const answers of [
      [EMAIL, 'autre@exemple.test'],
      ['pas une adresse', EMAIL],
    ]) {
      const t = harness(answers);
      const run = runCommand({ name: 'reset-mfa', verified: 'in-person' }, t.context);
      await expect(run).rejects.toThrow(UsageError);
      expect(t.store.find).not.toHaveBeenCalled();
      expect(t.trace).toEqual([]);
    }
  });

  it('`reset-mfa` : génération, transaction, révocation, dans cet ordre', async () => {
    const t = harness([EMAIL, EMAIL]);
    expect(await runCommand({ name: 'reset-mfa', verified: 'callback' }, t.context)).toBe(0);
    expect(t.trace).toEqual([
      'INCR',
      'transaction',
      'lien affiché',
      'MFA_RESET',
      'ACTIVATION_LINK_REVOKED',
      'ACTIVATION_LINK_ISSUED',
      'ENROLLMENT_CODE_ISSUED',
      'REVOKE_ALL',
      'SESSIONS_REVOKED_ALL',
      'compteur effacé',
    ]);
    expect(JSON.stringify(t.events[0])).toContain('callback');
  });

  it('`reset-mfa` : fermeture des sessions en échec après affichage, message et sortie en 1', async () => {
    const t = harness([EMAIL, EMAIL]);
    const failure = new SessionStoreUnavailableError();
    const context = {
      ...t.context,
      sessions: { ...t.context.sessions, revokeAll: () => Promise.reject(failure) },
    };
    const run = runCommand({ name: 'reset-mfa', verified: 'callback' }, context);
    await expect(run).rejects.toBe(failure);
    expect(t.trace).toContain('lien affiché');
    expect(t.trace).not.toContain('SESSIONS_REVOKED_ALL');
    expect(t.lines.at(-1)).toMatch(/fermeture des sessions non confirmée.*revoke-sessions/);
    expect(outcomeOf(failure)).toEqual([1, 'ÉCHEC : SessionStoreUnavailableError']);
  });

  it('codes de sortie des refus', () => {
    expect(outcomeOf(new UsageError('Saisie.'))).toEqual([2, 'Saisie.']);
    expect(outcomeOf(new RefusedCommandError('Non.'))).toEqual([3, 'REFUS : Non.']);
    expect(outcomeOf(new ConcurrentIssuanceError())[0]).toBe(75);
  });

  it('compte inconnu ou désactivé : refus, rien n’est touché', async () => {
    for (const found of [null, { ...ACTIVE_ADMIN, status: 'DISABLED' as const }]) {
      const t = harness([EMAIL, EMAIL]);
      t.store.find.mockResolvedValue(found);
      const run = runCommand({ name: 'reset-mfa', verified: 'callback' }, t.context);
      await expect(run).rejects.toThrow(RefusedCommandError);
      expect(t.trace).toEqual([]);
    }
  });

  it('émission concurrente : rien n’est affiché', async () => {
    const t = harness([EMAIL, EMAIL]);
    t.store.issueEnrollmentCode.mockRejectedValue(new ConcurrentIssuanceError());
    const run = runCommand({ name: 'issue-enrollment-code' }, t.context);
    await expect(run).rejects.toThrow(ConcurrentIssuanceError);
    expect(t.lines).toEqual([]);
  });

  it('journal indisponible : résultat affiché, sortie en erreur', async () => {
    const t = harness([EMAIL, EMAIL], true);
    expect(await runCommand({ name: 'revoke-links' }, t.context)).toBe(1);
    expect(t.lines[0]).toBe("Révoqués : 1 lien(s), 1 code(s) d'enrôlement.");
    expect(t.lines.at(-1)).toMatch(/absent\(s\) du journal/);
  });

  it('`rotate-totp-key` : un secret illisible n’arrête pas les autres, mais interdit le retrait', async () => {
    const t = harness([]);
    expect(await runCommand({ name: 'rotate-totp-key' }, t.context)).toBe(0);
    expect(t.lines.at(-1)).toMatch(/peuvent être retirées/);

    const broken = harness([]);
    broken.store.factorsNotAt.mockResolvedValue([ID, ID]);
    broken.store.reencryptFactor.mockRejectedValueOnce(new TotpDecryptionError());
    broken.store.factorVersions.mockResolvedValue([
      { version: 99, count: 1 },
      { version: testKeys.currentTotpKey.version, count: 1 },
    ]);
    expect(await runCommand({ name: 'rotate-totp-key' }, broken.context)).toBe(1);
    expect(broken.store.reencryptFactor).toHaveBeenCalledTimes(2);
    expect(broken.lines.at(-1)).toMatch(/Ne pas retirer/);
  });
});
