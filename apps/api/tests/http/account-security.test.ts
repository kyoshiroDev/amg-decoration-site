// Ré-authentification, mot de passe, autres sessions et retrait du TOTP (ADR-0024, sections 1, 3 et 6).
import { reauthResponseSchema, revokeOthersResponseSchema } from '@amg/shared-schemas';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PasswordHasher } from '../../src/auth/password/password-hasher.js';
import { PASSWORD_HASHER } from '../../src/auth/password/password.module.js';
import { errorBody } from '../../src/http/error-bodies.js';
import { PASSWORD, WRONG_PASSWORD, wrongTotpCode } from '../support/credentials.js';
import { AuthTestApp, type SeededAccount } from './auth-app.js';

const REFUSED = { ...errorBody(401), message: 'Ré-authentification refusée' };
const NEW_PASSWORD = 'encore une phrase bien longue 44';
let t: AuthTestApp;

beforeEach(async () => {
  t = await AuthTestApp.start();
});
afterEach(async () => {
  await t.app.close();
});

const generation = ({ account }: SeededAccount): Promise<number> =>
  t.infra.store.generation(account.id, account.role);
const STALE = 6 * 60_000;

describe('ré-authentification', () => {
  it.each(['ADMIN', 'CLIENT'] as const)('%s : rouvre 5 minutes, jeton neuf', async (role) => {
    const seeded = await t.seed(role, { factor: true });
    const browser = await t.signIn(seeded);
    t.infra.clock.advance(STALE);
    expect((await browser.post('/sessions/revoke-others')).statusCode).toBe(403);
    const before = new Map(browser.cookies);
    const body = { password: PASSWORD, totpCode: t.code(seeded) };
    const response = await browser.post('/auth/reauth', body);
    const { recentAuthUntil } = reauthResponseSchema.parse(response.json());
    expect(Date.parse(recentAuthUntil)).toBe(t.infra.clock.now() + 5 * 60_000);
    expect(browser.cookies).not.toEqual(before);
    expect((await browser.post('/sessions/revoke-others')).statusCode).toBe(200);
  });

  it('client sans facteur : mot de passe seul', async () => {
    const browser = await t.signIn(await t.seed('CLIENT'));
    expect((await browser.post('/auth/reauth', { password: PASSWORD })).statusCode).toBe(200);
  });

  it('un seul refus quel que soit le facteur ; code non consommé si le mot de passe est faux', async () => {
    const seeded = await t.seed('ADMIN', { factor: true });
    const browser = await t.signIn(seeded);
    const totpCode = t.code(seeded);
    const wrongCode = wrongTotpCode(seeded.secret, t.infra.clock.now());
    for (const body of [
      { password: WRONG_PASSWORD, totpCode },
      { password: PASSWORD, totpCode: wrongCode },
      { password: PASSWORD },
      { password: WRONG_PASSWORD, recoveryCode: seeded.codes[0] },
    ]) {
      const response = await browser.post('/auth/reauth', body);
      expect([response.statusCode, response.json()]).toEqual([401, REFUSED]);
    }
    expect(await t.infra.accounts.unusedRecoveryCodes(seeded.account.id)).toHaveLength(3);
    const response = await browser.post('/auth/reauth', { password: PASSWORD, totpCode });
    expect(response.statusCode).toBe(200);
  });

  it('5 échecs : session révoquée, même avec le bon mot de passe ensuite', async () => {
    const seeded = await t.seed('CLIENT');
    const other = await t.signIn(seeded, '198.51.100.2');
    const browser = await t.signIn(seeded);
    for (let i = 0; i < 5; i += 1) {
      const response = await browser.post('/auth/reauth', { password: WRONG_PASSWORD });
      expect(response.json()).toEqual(REFUSED);
    }
    expect((await browser.post('/auth/reauth', { password: PASSWORD })).statusCode).toBe(401);
    expect((await other.get('/session')).statusCode).toBe(200);
    expect(t.events.at(-1)).toMatchObject({
      type: 'SESSION_REVOKED',
      details: { reason: 'reauth-failures' },
    });
  });
});

describe('mot de passe', () => {
  it('changé : autres sessions fermées, ancien refusé, session courante gardée', async () => {
    const seeded = await t.seed('CLIENT');
    const other = await t.signIn(seeded, '198.51.100.2');
    const browser = await t.signIn(seeded);
    const body = { currentPassword: PASSWORD, newPassword: NEW_PASSWORD };
    const response = await browser.post('/auth/password', body);
    expect(response.json()).toEqual({ csrfToken: browser.csrf });
    expect((await browser.get('/session')).statusCode).toBe(200);
    expect((await other.get('/session')).statusCode).toBe(401);
    expect(t.events.slice(-2)).toMatchObject([
      { type: 'PASSWORD_CHANGED', details: { via: 'settings' } },
      { type: 'SESSIONS_REVOKED_ALL', details: { reason: 'password', count: 1 } },
    ]);
    const old = await t.browser('CLIENT', '198.51.100.3').login(seeded.account.email, PASSWORD);
    expect(old.statusCode).toBe(401);
    // Le témoin de l'appareil courant a été réémis sous la génération neuve.
    await browser.post('/session/logout');
    const back = await browser.login(seeded.account.email, NEW_PASSWORD);
    expect(back.statusCode).toBe(200);
    expect(t.events.at(-1)).toMatchObject({ details: { knownDevice: true } });
  });

  it('actuel faux, identique ou trop faible : rien ne change', async () => {
    const seeded = await t.seed('CLIENT');
    const browser = await t.signIn(seeded);
    const wrong = { currentPassword: WRONG_PASSWORD, newPassword: NEW_PASSWORD };
    expect((await browser.post('/auth/password', wrong)).json()).toEqual(REFUSED);
    const same = { currentPassword: PASSWORD, newPassword: PASSWORD };
    expect((await browser.post('/auth/password', same)).json()).toMatchObject({
      statusCode: 422,
      reasons: ['unchanged'],
    });
    const weak = { currentPassword: PASSWORD, newPassword: 'court' };
    expect((await browser.post('/auth/password', weak)).statusCode).toBe(422);
    expect(await generation(seeded)).toBe(0);
    t.infra.clock.advance(STALE);
    const body = { currentPassword: PASSWORD, newPassword: NEW_PASSWORD };
    expect((await browser.post('/auth/password', body)).statusCode).toBe(403);
  });
});

it('« fermer les autres sessions » : session courante seule survivante, compte rendu', async () => {
  const seeded = await t.seed('CLIENT');
  const others = [await t.signIn(seeded, '198.51.100.2'), await t.signIn(seeded, '198.51.100.3')];
  const browser = await t.signIn(seeded);
  const response = await browser.post('/sessions/revoke-others');
  expect(revokeOthersResponseSchema.parse(response.json())).toEqual({
    revoked: 2,
    csrfToken: browser.csrf,
  });
  for (const other of others) expect((await other.get('/session')).statusCode).toBe(401);
  expect((await browser.get('/session')).statusCode).toBe(200);
  expect(t.events.at(-1)).toMatchObject({
    type: 'SESSIONS_REVOKED_ALL',
    details: { reason: 'others', count: 2 },
  });
});

it('mot de passe actuel borné en octets après NFKC : 400, sans vérification ni essai compté', async () => {
  const seeded = await t.seed('CLIENT');
  const browser = await t.signIn(seeded);
  // U+FDFA : un caractère, 33 octets après NFKC.
  const oversized = '\u{FDFA}'.repeat(100);
  const change = { currentPassword: oversized, newPassword: NEW_PASSWORD };
  const verify = vi.spyOn(t.app.get<PasswordHasher>(PASSWORD_HASHER), 'verify');
  expect((await browser.post('/auth/reauth', { password: oversized })).statusCode).toBe(400);
  expect((await browser.post('/auth/password', change)).statusCode).toBe(400);
  expect(verify).not.toHaveBeenCalled();
  const [session] = await t.infra.store.list(seeded.account.id, 'CLIENT');
  expect(session?.failures).toBe(0);
});

describe('retrait du TOTP', () => {
  it('client : facteur et codes effacés, autres sessions fermées', async () => {
    const seeded = await t.seed('CLIENT', { factor: true });
    const other = await t.signIn(seeded, '198.51.100.2');
    const browser = await t.signIn(seeded);
    const response = await browser.post('/auth/mfa/disable', { currentCode: t.code(seeded) });
    expect(response.json()).toEqual({ csrfToken: browser.csrf });
    expect(seeded.account.factor).toBeNull();
    expect(seeded.account.recoveryCodes).toHaveLength(0);
    expect((await other.get('/session')).statusCode).toBe(401);
    expect(t.events.slice(-3)).toMatchObject([
      { type: 'MFA_SUCCEEDED', details: { context: 'disable' } },
      { type: 'MFA_RESET', details: { by: 'self', verified: null } },
      { type: 'SESSIONS_REVOKED_ALL', details: { reason: 'mfa' } },
    ]);
  });

  it('code faux : facteur, génération et sessions intacts', async () => {
    const seeded = await t.seed('CLIENT', { factor: true });
    const other = await t.signIn(seeded, '198.51.100.2');
    const browser = await t.signIn(seeded);
    const currentCode = wrongTotpCode(seeded.secret, t.infra.clock.now());
    expect((await browser.post('/auth/mfa/disable', { currentCode })).statusCode).toBe(401);
    expect(seeded.account.factor).not.toBeNull();
    expect(await generation(seeded)).toBe(0);
    for (const kept of [other, browser]) expect((await kept.get('/session')).statusCode).toBe(200);
  });

  it('introuvable pour l’admin', async () => {
    const seeded = await t.seed('ADMIN', { factor: true });
    const browser = await t.signIn(seeded);
    const response = await browser.post('/auth/mfa/disable', { currentCode: t.code(seeded) });
    expect(response.statusCode).toBe(404);
    expect(seeded.account.factor).not.toBeNull();
  });
});
