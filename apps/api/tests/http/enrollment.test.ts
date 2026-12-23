// Enrôlement du TOTP (ADR-0024, sections 1 et 3) : premier facteur pendant la connexion ou depuis les
// réglages, code d'enrôlement de l'admin, remplacement avec preuve de l'ancien facteur. Une saisie
// fausse laisse la génération et toutes les sessions intactes.
import { enrollmentConfirmResponseSchema } from '@amg/shared-schemas';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { errorBody } from '../../src/http/error-bodies.js';
import type { Browser } from '../support/browser.js';
import { PASSWORD, totpCode, wrongTotpCode } from '../support/credentials.js';
import { startEnrollment } from '../support/enrollment.js';
import { AuthTestApp, type SeededAccount } from './auth-app.js';

const CONFIRM = '/auth/mfa/enrollment/confirm';
const WRONG_CODE = { ...errorBody(401), message: 'Code incorrect' };
const WRONG_ENROLLMENT_CODE = { ...errorBody(401), message: "Code d'enrôlement incorrect" };
const UNKNOWN_CODE = '0000-0000-0000-0000-0000-0000';
let t: AuthTestApp;

beforeEach(async () => {
  t = await AuthTestApp.start();
});
afterEach(async () => {
  await t.app.close();
});

const now = (): number => t.infra.clock.now();
const generation = ({ account }: SeededAccount): Promise<number> =>
  t.infra.store.generation(account.id, account.role);
const sessions = async ({ account }: SeededAccount): Promise<number> =>
  (await t.infra.store.list(account.id, account.role)).length;

/** Admin sans facteur, à l'étape `MFA_ENROLL`. */
async function enrollingAdmin(): Promise<{ seeded: SeededAccount; browser: Browser }> {
  const seeded = await t.seed('ADMIN');
  const browser = t.browser('ADMIN');
  const step = await browser.login(seeded.account.email, PASSWORD);
  expect(step.json()).toMatchObject({ stage: 'MFA_ENROLL' });
  return { seeded, browser };
}

describe('premier enrôlement', () => {
  it('client, depuis ses réglages : session renouvelée, les autres fermées, codes montrés', async () => {
    const seeded = await t.seed('CLIENT');
    const other = await t.signIn(seeded, '198.51.100.2');
    const browser = await t.signIn(seeded);
    const before = new Map(browser.cookies);
    const started = await startEnrollment(browser);
    expect(started.otpauthUri).toMatch(/^otpauth:\/\/totp\/AMG%20Espace%20client:/);
    expect(seeded.account.factor).toBeNull();

    const code = totpCode(started.bytes, now());
    const response = await browser.post(CONFIRM, { ticket: started.ticket, code });
    expect(response.statusCode).toBe(200);
    const body = enrollmentConfirmResponseSchema.parse(response.json());
    expect(new Set(body.recoveryCodes).size).toBe(10);
    for (const [name, value] of before) expect(browser.cookies.get(name)).not.toBe(value);
    expect((await browser.get('/session')).statusCode).toBe(200);
    expect((await other.get('/session')).statusCode).toBe(401);
    expect(t.events.slice(-3)).toMatchObject([
      { type: 'MFA_ENROLLED', details: { replaced: false, context: 'settings' } },
      { type: 'RECOVERY_CODES_REGENERATED', details: { reason: 'enrollment' } },
      { type: 'SESSIONS_REVOKED_ALL', details: { reason: 'mfa', count: 1 } },
    ]);

    // Le code de confirmation ne ressert pas ; les codes de secours remis fonctionnent.
    const next = t.browser('CLIENT', '198.51.100.3');
    expect((await next.login(seeded.account.email, PASSWORD)).json()).toMatchObject({
      stage: 'MFA_REQUIRED',
    });
    expect((await next.post('/auth/mfa/verify', { code })).json()).toEqual(WRONG_CODE);
    const recovery = await next.post('/auth/mfa/recovery', { code: body.recoveryCodes[0] });
    expect(recovery.statusCode).toBe(200);
  });

  it('admin sans facteur : code d’enrôlement exigé, puis session complète', async () => {
    const { seeded, browser } = await enrollingAdmin();
    const enrollmentCode = t.issueEnrollmentCode(seeded);
    expect((await browser.get('/auth/status')).json()).toMatchObject({
      stage: 'MFA_ENROLL',
      enrollmentCodeRequired: true,
    });
    const { ticket, bytes } = await startEnrollment(browser);
    const body = { ticket, code: totpCode(bytes, now()) };
    expect((await browser.post(CONFIRM, body)).statusCode).toBe(400);
    const response = await browser.post(CONFIRM, { ...body, enrollmentCode });
    expect(response.json()).toMatchObject({ stage: 'AUTHENTICATED' });
    expect(seeded.account.enrollmentCode?.state).toBe('consumed');
    expect((await browser.get('/session')).statusCode).toBe(200);
    expect(t.eventTypes).toEqual([
      'MFA_ENROLLED',
      'RECOVERY_CODES_REGENERATED',
      'SESSIONS_REVOKED_ALL',
      'LOGIN_SUCCEEDED',
    ]);
    expect(t.events.at(-1)).toMatchObject({
      details: { via: 'password', secondFactor: 'enrollment' },
    });
  });

  it('code d’enrôlement faux : tout reste intact, puis code révoqué au 5e essai', async () => {
    const { seeded, browser } = await enrollingAdmin();
    const enrollmentCode = t.issueEnrollmentCode(seeded);
    const { ticket, bytes } = await startEnrollment(browser);
    const body = { ticket, code: totpCode(bytes, now()) };
    for (let i = 1; i <= 5; i += 1) {
      expect(seeded.account.enrollmentCode?.state).toBe('live');
      const response = await browser.post(CONFIRM, { ...body, enrollmentCode: UNKNOWN_CODE });
      expect(response.json()).toEqual(WRONG_ENROLLMENT_CODE);
    }
    expect(seeded.account.enrollmentCode?.state).toBe('revoked');
    expect(await generation(seeded)).toBe(0);
    expect(t.events.at(-1)).toMatchObject({
      type: 'ACCOUNT_LOCKED',
      details: { factor: 'enrollment', scope: 'account', attempts: 5 },
    });
    // Le bon code ne vaut plus rien ; un code neuf, si, sans attendre.
    expect((await browser.post(CONFIRM, { ...body, enrollmentCode })).json()).toEqual(
      WRONG_ENROLLMENT_CODE,
    );
    const fresh = t.issueEnrollmentCode(seeded);
    expect((await browser.post(CONFIRM, { ...body, enrollmentCode: fresh })).statusCode).toBe(200);
  });

  it('deux confirmations simultanées : une session complète au plus, un seul facteur', async () => {
    const seeded = await t.seed('ADMIN');
    const enrollmentCode = t.issueEnrollmentCode(seeded);
    const ready: (() => ReturnType<Browser['post']>)[] = [];
    for (const address of ['198.51.100.4', '198.51.100.5']) {
      const browser = t.browser('ADMIN', address);
      await browser.login(seeded.account.email, PASSWORD);
      const { ticket, bytes } = await startEnrollment(browser);
      const code = totpCode(bytes, now());
      ready.push(() => browser.post(CONFIRM, { ticket, code, enrollmentCode }));
    }
    const results = await Promise.all(ready.map((confirm) => confirm()));
    const statuses = results.map(({ statusCode }) => statusCode);
    // Le second `INCR₁` peut aussi invalider la session du premier : déconnexion, sûre.
    expect(statuses.filter((status) => status === 200).length).toBeLessThanOrEqual(1);
    expect(statuses.every((status) => [200, 401, 409].includes(status))).toBe(true);
    expect(await sessions(seeded)).toBeLessThanOrEqual(1);
    expect(t.eventTypes.filter((type) => type === 'MFA_ENROLLED').length).toBeLessThanOrEqual(1);
  });
});

describe('ticket', () => {
  it('d’une autre session ou expiré : 400, rien ne change', async () => {
    const seeded = await t.seed('CLIENT');
    const first = await t.signIn(seeded);
    const second = await t.signIn(seeded, '198.51.100.2');
    const { ticket, bytes } = await startEnrollment(first);
    const code = totpCode(bytes, now());
    expect((await second.post(CONFIRM, { ticket, code })).statusCode).toBe(400);
    const pending = await enrollingAdmin();
    const own = await startEnrollment(pending.browser);
    t.infra.clock.advance(9 * 60_000);
    await pending.browser.get('/auth/status');
    t.infra.clock.advance(60_000);
    const late = { ticket: own.ticket, code: totpCode(own.bytes, now()) };
    expect((await pending.browser.post(CONFIRM, late)).statusCode).toBe(400);
    expect(await generation(seeded)).toBe(0);
    expect(await sessions(seeded)).toBe(2);
  });

  it('exige une ré-authentification récente depuis une session complète', async () => {
    const browser = await t.signIn(await t.seed('CLIENT'));
    t.infra.clock.advance(5 * 60_000);
    const response = await browser.post('/auth/mfa/enrollment');
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ code: 'REAUTH_REQUIRED' });
  });
});

describe('remplacement', () => {
  it('refusé sans preuve ou avec un code faux : génération et sessions intactes', async () => {
    const seeded = await t.seed('ADMIN', { factor: true });
    await t.signIn(seeded, '198.51.100.2');
    const browser = await t.signIn(seeded);
    const { ticket, bytes } = await startEnrollment(browser);
    const body = { ticket, code: totpCode(bytes, now()) };
    const previous = seeded.account.factor;
    expect((await browser.post(CONFIRM, body)).statusCode).toBe(400);
    const currentCode = wrongTotpCode(seeded.secret, now());
    expect((await browser.post(CONFIRM, { ...body, currentCode })).json()).toEqual(WRONG_CODE);
    const recoveryCode = UNKNOWN_CODE;
    expect((await browser.post(CONFIRM, { ...body, recoveryCode })).json()).toEqual(WRONG_CODE);
    const wrongNew = wrongTotpCode(bytes, now());
    expect(
      (await browser.post(CONFIRM, { ticket, code: wrongNew, currentCode: t.code(seeded) })).json(),
    ).toEqual(WRONG_CODE);
    expect(seeded.account.factor).toBe(previous);
    expect(await generation(seeded)).toBe(0);
    expect(await sessions(seeded)).toBe(2);
  });

  it('avec le code en cours : ancien secret refusé ensuite, autres sessions fermées', async () => {
    const seeded = await t.seed('ADMIN', { factor: true });
    const other = await t.signIn(seeded, '198.51.100.2');
    const browser = await t.signIn(seeded);
    const { ticket, bytes } = await startEnrollment(browser);
    const response = await browser.post(CONFIRM, {
      ticket,
      code: totpCode(bytes, now()),
      currentCode: t.code(seeded),
    });
    expect(response.statusCode).toBe(200);
    expect((await other.get('/session')).statusCode).toBe(401);
    expect((await browser.get('/session')).statusCode).toBe(200);
    expect(t.events.slice(-4)).toMatchObject([
      { type: 'MFA_SUCCEEDED', details: { context: 'enrollment', method: 'totp' } },
      { type: 'MFA_ENROLLED', details: { replaced: true, context: 'settings' } },
      { type: 'RECOVERY_CODES_REGENERATED' },
      { type: 'SESSIONS_REVOKED_ALL', details: { reason: 'mfa', count: 1 } },
    ]);
    t.infra.clock.advance(60_000);
    const next = t.browser('ADMIN', '198.51.100.3');
    await next.login(seeded.account.email, PASSWORD);
    expect((await next.post('/auth/mfa/verify', { code: t.code(seeded) })).statusCode).toBe(401);
    expect((await next.post('/auth/mfa/verify', { code: totpCode(bytes, now()) })).statusCode).toBe(
      200,
    );
  });

  it('5 preuves fausses : session révoquée, événement `reauth-failures`', async () => {
    const seeded = await t.seed('CLIENT', { factor: true });
    const browser = await t.signIn(seeded);
    const { ticket, bytes } = await startEnrollment(browser);
    const body = { ticket, code: totpCode(bytes, now()) };
    for (let i = 0; i < 5; i += 1) {
      await browser.post(CONFIRM, { ...body, currentCode: wrongTotpCode(seeded.secret, now()) });
    }
    expect((await browser.get('/session')).statusCode).toBe(401);
    expect(t.events).toContainEqual(
      expect.objectContaining({
        type: 'SESSION_REVOKED',
        details: expect.objectContaining({ reason: 'reauth-failures' }) as unknown,
      }),
    );
  });
});
