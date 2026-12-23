// Régénération des codes de secours (ADR-0024, section 3) : preuve du facteur dans la requête, codes
// montrés une fois, code faux sans effet sur la génération ni sur les sessions.
import { recoveryCodesResponseSchema } from '@amg/shared-schemas';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { errorBody } from '../../src/http/error-bodies.js';
import { PASSWORD, wrongTotpCode } from '../support/credentials.js';
import { AuthTestApp } from './auth-app.js';

const PATH = '/auth/recovery-codes';
let t: AuthTestApp;

beforeEach(async () => {
  t = await AuthTestApp.start();
});
afterEach(async () => {
  await t.app.close();
});

it.each(['ADMIN', 'CLIENT'] as const)(
  '%s : anciens codes effacés, session renouvelée',
  async (role) => {
    const seeded = await t.seed(role, { factor: true });
    const other = await t.signIn(seeded, '198.51.100.2');
    const browser = await t.signIn(seeded);
    const before = new Map(browser.cookies);
    const response = await browser.post(PATH, { recoveryCode: seeded.codes[0] });
    expect(response.statusCode).toBe(200);
    const { recoveryCodes, csrfToken } = recoveryCodesResponseSchema.parse(response.json());
    expect(csrfToken).toBe(browser.csrf);
    expect(browser.cookies).not.toEqual(before);
    // Rotation seule : les autres sessions restent.
    expect((await other.get('/session')).statusCode).toBe(200);
    expect(t.events.slice(-3)).toMatchObject([
      { type: 'MFA_SUCCEEDED', details: { method: 'recovery', context: 'regenerate' } },
      { type: 'RECOVERY_CODE_USED', details: { remaining: 2, context: 'regenerate' } },
      { type: 'RECOVERY_CODES_REGENERATED', details: { count: 10, reason: 'regenerate' } },
    ]);
    const next = t.browser(role, '198.51.100.3');
    await next.login(seeded.account.email, PASSWORD);
    const old = await next.post('/auth/mfa/recovery', { code: seeded.codes[1] });
    expect(old.statusCode).toBe(401);
    const fresh = await next.post('/auth/mfa/recovery', { code: recoveryCodes[9] });
    expect(fresh.statusCode).toBe(200);
  },
);

it('code faux : codes, génération et sessions intacts', async () => {
  const seeded = await t.seed('CLIENT', { factor: true });
  const browser = await t.signIn(seeded);
  const cookies = new Map(browser.cookies);
  const currentCode = wrongTotpCode(seeded.secret, t.infra.clock.now());
  const response = await browser.post(PATH, { currentCode });
  expect(response.json()).toEqual({ ...errorBody(401), message: 'Code incorrect' });
  expect(browser.cookies).toEqual(cookies);
  expect((await browser.get('/session')).statusCode).toBe(200);
  expect(await t.infra.store.generation(seeded.account.id, 'CLIENT')).toBe(0);
  expect(await t.infra.accounts.unusedRecoveryCodes(seeded.account.id)).toHaveLength(3);
});

it('refus : aucune preuve, deux preuves, aucun facteur, authentification ancienne', async () => {
  const bare = await t.signIn(await t.seed('CLIENT'), '198.51.100.2');
  expect((await bare.post(PATH, { currentCode: '000000' })).statusCode).toBe(409);
  const seeded = await t.seed('CLIENT', { factor: true });
  const browser = await t.signIn(seeded);
  expect((await browser.post(PATH)).statusCode).toBe(400);
  const both = { currentCode: t.code(seeded), recoveryCode: seeded.codes[0] };
  expect((await browser.post(PATH, both)).statusCode).toBe(400);
  t.infra.clock.advance(5 * 60_000);
  expect((await browser.post(PATH, { recoveryCode: seeded.codes[0] })).statusCode).toBe(403);
});

it('session en attente, ou d’une autre audience : refusée', async () => {
  const seeded = await t.seed('CLIENT', { factor: true });
  const browser = t.browser('CLIENT');
  await browser.login(seeded.account.email, PASSWORD);
  expect((await browser.post(PATH, { recoveryCode: seeded.codes[0] })).statusCode).toBe(401);
  expect((await browser.post('/auth/mfa/enrollment')).statusCode).toBe(401);
});
