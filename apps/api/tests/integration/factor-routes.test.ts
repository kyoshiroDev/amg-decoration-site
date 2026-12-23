// Enrôlement et codes de secours sur PostgreSQL et Redis réels (ADR-0024, sections 1 et 3) : parcours
// complet, saisie fausse sans effet, courses entre deux requêtes du même compte.
import { recoveryCodesResponseSchema } from '@amg/shared-schemas';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PASSWORD, totpCode, wrongTotpCode } from '../support/credentials.js';
import { startEnrollment } from '../support/enrollment.js';
import { RealApp } from '../support/real-app.js';

const CONFIRM = '/auth/mfa/enrollment/confirm';
let t: RealApp;

beforeAll(async () => {
  t = await RealApp.start();
});
afterAll(async () => {
  await t.close();
});

describe('enrôlement', () => {
  it('admin : code faux sans effet, puis facteur et session complète', async () => {
    const account = await t.seed('ADMIN');
    const enrollmentCode = await t.issueEnrollmentCode(account.id);
    const browser = t.browser('ADMIN');
    await browser.login(account.email, PASSWORD);
    const { ticket, bytes } = await startEnrollment(browser);
    const body = { ticket, code: totpCode(bytes, Date.now()) };
    const wrong = await browser.post(CONFIRM, {
      ...body,
      enrollmentCode: '0000-0000-0000-0000-0000-0000',
    });
    expect(wrong.statusCode).toBe(401);
    expect(await t.sessions.generation(account.id, 'ADMIN')).toBe(0);
    expect((await browser.post(CONFIRM, { ...body, enrollmentCode })).statusCode).toBe(200);
    expect((await browser.get('/session')).statusCode).toBe(200);
    expect(await t.accounts.prisma.recoveryCode.count({ where: { userId: account.id } })).toBe(10);
    expect((await t.events(account.id)).map(({ type }) => type)).toEqual([
      'MFA_FAILED',
      'MFA_ENROLLED',
      'RECOVERY_CODES_REGENERATED',
      'SESSIONS_REVOKED_ALL',
      'LOGIN_SUCCEEDED',
    ]);
  });

  it('deux premiers enrôlements simultanés : un facteur au plus, jamais deux sessions', async () => {
    const account = await t.seed('CLIENT');
    const ready: (() => Promise<number>)[] = [];
    for (const browser of [t.browser('CLIENT'), t.browser('CLIENT')]) {
      await browser.login(account.email, PASSWORD);
      const { ticket, bytes } = await startEnrollment(browser);
      const code = totpCode(bytes, Date.now());
      ready.push(async () => (await browser.post(CONFIRM, { ticket, code })).statusCode);
    }
    const statuses = await Promise.all(ready.map((confirm) => confirm()));
    expect(statuses.filter((status) => status === 200).length).toBeLessThanOrEqual(1);
    expect(statuses.every((status) => [200, 401, 409].includes(status))).toBe(true);
    expect((await t.sessions.list(account.id, 'CLIENT')).length).toBeLessThanOrEqual(1);
  });
});

describe('codes de secours', () => {
  it('code faux sans effet ; même code présenté deux fois : une seule régénération', async () => {
    const account = await t.seed('CLIENT', { factor: true });
    const browser = t.browser('CLIENT');
    await browser.login(account.email, PASSWORD);
    await browser.post('/auth/mfa/recovery', { code: account.codes[0] });
    const wrong = { currentCode: wrongTotpCode(account.secret, Date.now()) };
    expect((await browser.post('/auth/recovery-codes', wrong)).statusCode).toBe(401);
    expect(await t.sessions.generation(account.id, 'CLIENT')).toBe(0);
    const proof = { recoveryCode: account.codes[1] };
    const results = await Promise.all([
      browser.post('/auth/recovery-codes', proof),
      browser.post('/auth/recovery-codes', proof),
    ]);
    const succeeded = results.filter(({ statusCode }) => statusCode === 200);
    expect(succeeded).toHaveLength(1);
    expect(recoveryCodesResponseSchema.safeParse(succeeded[0]?.json()).success).toBe(true);
  });
});
