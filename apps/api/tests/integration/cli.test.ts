// Commandes serveur sur PostgreSQL et Redis réels (ADR-0024, sections 8 et 9) : parcours complet d'une
// réinitialisation, événements hors budget même quand les plafonds des clients sont atteints.
import type { PrismaClient } from '@amg/api-db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runCommand } from '../../src/cli/commands.js';
import { openContext, type OpenedContext } from '../../src/cli/context.js';
import { prismaClientFromConfig } from '../../src/database/database.module.js';
import { JOURNAL_DAILY_LIMITS, journalWindows } from '../../src/journal/journal-budget.js';
import { RedisJournalBudget } from '../../src/journal/redis-journal-budget.js';
import { createRedisClient, redisKeyPrefix } from '../../src/redis/redis-client.js';
import { PASSWORD, WRONG_PASSWORD } from '../support/credentials.js';
import { integrationConfig } from '../support/integration-env.js';
import { describeOperatorStoreContract } from '../support/operator-store-contract.js';
import { RealApp } from '../support/real-app.js';

let prisma: PrismaClient;
let t: RealApp;
let answers: string[] = [];
let lines: string[] = [];
let opened: OpenedContext;

beforeAll(async () => {
  prisma = prismaClientFromConfig(integrationConfig());
  t = await RealApp.start();
  opened = await openContext(integrationConfig(), {
    ask: () => Promise.resolve(answers.shift() ?? ''),
    print: (line) => {
      lines.push(line);
    },
  });
});
afterAll(async () => {
  await opened.close();
  await t.close();
  await prisma.$disconnect();
});

describeOperatorStoreContract('PostgreSQL', () => prisma);

describe('commandes', () => {
  it('reset-mfa : sessions fermées, puis activation avec le lien et le code affichés', async () => {
    const account = await t.seed('CLIENT', { factor: true });
    const holder = t.browser('CLIENT');
    await holder.login(account.email, PASSWORD);
    await holder.post('/auth/mfa/recovery', { code: account.codes[0] });
    expect((await holder.get('/session')).statusCode).toBe(200);

    answers = [account.email, account.email];
    lines = [];
    const { context } = opened;
    expect(await runCommand({ name: 'reset-mfa', verified: 'in-person' }, context)).toBe(0);
    expect((await holder.get('/session')).statusCode).toBe(401);
    expect((await t.browser('CLIENT').login(account.email, PASSWORD)).statusCode).toBe(401);

    const output = lines.join('\n');
    const token = /activation#([\w-]{43})/.exec(output)?.[1] ?? '';
    const enrollmentCode = /(?:[0-9A-Z]{4}-){5}[0-9A-Z]{4}/.exec(output)?.[0] ?? '';
    const browser = t.browser('CLIENT');
    await browser.get('/auth/pre-session');
    const activated = await browser.post('/auth/activation', {
      token,
      password: WRONG_PASSWORD,
      enrollmentCode,
    });
    expect(activated.json()).toMatchObject({ stage: 'AUTHENTICATED' });
    const events = await t.events(account.id);
    expect(events.map(({ type }) => type)).toEqual(
      expect.arrayContaining(['MFA_RESET', 'ACTIVATION_LINK_ISSUED', 'ENROLLMENT_CODE_ISSUED']),
    );
    const serverSide = events.find(({ type }) => type === 'MFA_RESET');
    expect(serverSide).toMatchObject({ actorId: null, ip: null, device: null });
  });

  it('après 100 régénérations par des clients : celle de l’admin et `reset-mfa` encore écrits', async () => {
    const config = integrationConfig();
    const redis = createRedisClient(config, () => undefined);
    await redis.connect();
    const keyPrefix = redisKeyPrefix('test');
    const budget = new RedisJournalBudget({ redis, keyPrefix });
    const { day, hour } = journalWindows(Date.now());
    const type = 'RECOVERY_CODES_REGENERATED';
    try {
      for (let i = 0; i < JOURNAL_DAILY_LIMITS[type]; i += 1) {
        const windows = { minute: Math.floor(i / 60), hour, day };
        await budget.admit(type, { path: 'anonymous' }, windows);
      }
      const admin = await t.seed('ADMIN', { factor: true });
      const browser = t.browser('ADMIN');
      await browser.login(admin.email, PASSWORD);
      await browser.post('/auth/mfa/recovery', { code: admin.codes[0] });
      const proof = { recoveryCode: admin.codes[1] };
      expect((await browser.post('/auth/recovery-codes', proof)).statusCode).toBe(200);
      answers = [admin.email, admin.email];
      const command = { name: 'reset-mfa', verified: 'callback' } as const;
      expect(await runCommand(command, opened.context)).toBe(0);
      const types = (await t.events(admin.id)).map((event) => event.type);
      expect(types).toEqual(expect.arrayContaining([type, 'MFA_RESET']));
    } finally {
      await redis.del(`${keyPrefix}jb:d:${type}:${String(day)}`);
      redis.disconnect(false);
    }
  });
});
