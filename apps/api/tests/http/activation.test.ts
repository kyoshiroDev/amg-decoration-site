// Service d'activation (ADR-0024, section 7) : échecs du jeton indiscernables, politique et code
// d'enrôlement jugés avant toute consommation, sessions précédentes fermées.
import { passwordRejectedResponseSchema } from '@amg/shared-schemas';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateActivationToken } from '../../src/auth/activation-tokens.js';
import { errorBody } from '../../src/http/error-bodies.js';
import type { Browser } from '../support/browser.js';
import { PASSWORD, WRONG_PASSWORD } from '../support/credentials.js';
import { AuthTestApp } from './auth-app.js';

const PATH = '/auth/activation';
const INVALID = { ...errorBody(400), message: "Lien d'activation invalide ou expiré" };
const WRONG_CODE = { ...errorBody(401), message: "Code d'enrôlement incorrect" };
const UNKNOWN_CODE = '0000-0000-0000-0000-0000-0000';
const INVITED = { status: 'INVITED', passwordHash: null } as const;
let t: AuthTestApp;

beforeEach(async () => {
  t = await AuthTestApp.start();
});
afterEach(async () => {
  await t.app.close();
});

/** Visiteur sur la page d'activation : cookie pré-session posé. */
async function visitor(audience: 'ADMIN' | 'CLIENT', address?: string): Promise<Browser> {
  const browser = t.browser(audience, address);
  await browser.get('/auth/pre-session');
  return browser;
}

describe('activation d’un client', () => {
  it('invitation : session complète, lien consommé, connexion ensuite possible', async () => {
    const seeded = await t.seed('CLIENT', {}, INVITED);
    const token = t.issueLink(seeded, 'INVITATION');
    const browser = await visitor('CLIENT');
    const inspected = await browser.post(`${PATH}/inspect`, { token });
    expect(inspected.json()).toEqual({ enrollmentCodeRequired: false, passwordMinLength: 12 });
    expect(seeded.account.link?.state).toBe('live');

    const response = await browser.post(PATH, { token, password: PASSWORD });
    expect(response.json()).toMatchObject({ stage: 'AUTHENTICATED' });
    expect((await browser.get('/session')).statusCode).toBe(200);
    expect([...browser.cookies.keys()].sort()).toEqual([
      '__Host-amg_client_dev',
      expect.stringMatching(/_sid$/),
    ]);
    expect(t.eventTypes).toEqual([
      'ACTIVATION_LINK_CONSUMED',
      'PASSWORD_CHANGED',
      'SESSIONS_REVOKED_ALL',
      'LOGIN_SUCCEEDED',
    ]);
    expect(t.events.at(-1)).toMatchObject({ details: { via: 'activation', secondFactor: 'none' } });
    const again = await (await visitor('CLIENT')).post(PATH, { token, password: PASSWORD });
    expect(again.json()).toEqual(INVALID);
    const login = await t.browser('CLIENT').login(seeded.account.email, PASSWORD);
    expect(login.json()).toMatchObject({ stage: 'AUTHENTICATED' });
  });

  it('nouveau mot de passe : sessions fermées, second facteur toujours demandé', async () => {
    const seeded = await t.seed('CLIENT', { factor: true });
    const other = await t.signIn(seeded, '198.51.100.2');
    const token = t.issueLink(seeded, 'PASSWORD_RESET');
    const browser = await visitor('CLIENT');
    const response = await browser.post(PATH, { token, password: WRONG_PASSWORD });
    expect(response.json()).toMatchObject({ stage: 'MFA_REQUIRED' });
    expect((await other.get('/session')).statusCode).toBe(401);
    const old = await t.browser('CLIENT').login(seeded.account.email, PASSWORD);
    expect(old.statusCode).toBe(401);
    const verified = await browser.post('/auth/mfa/verify', { code: t.code(seeded) });
    expect(verified.json()).toMatchObject({ stage: 'AUTHENTICATED' });
  });

  it('session présentée d’un autre compte : révoquée', async () => {
    const other = await t.seed('CLIENT');
    const browser = await t.signIn(other);
    const seeded = await t.seed('CLIENT', {}, INVITED);
    const token = t.issueLink(seeded, 'INVITATION');
    await browser.get('/auth/pre-session');
    expect((await browser.post(PATH, { token, password: PASSWORD })).statusCode).toBe(200);
    expect(await t.infra.store.list(other.account.id, 'CLIENT')).toHaveLength(0);
  });

  it('compte désactivé juste après la transaction : aucune session', async () => {
    const seeded = await t.seed('CLIENT', {}, INVITED);
    const token = t.issueLink(seeded, 'INVITATION');
    const { store, accounts } = t.infra;
    const activate = accounts.activate.bind(accounts);
    vi.spyOn(accounts, 'activate').mockImplementation(async (activation) => {
      const outcome = await activate(activation);
      await store.bumpGeneration(seeded.account.id, 'CLIENT');
      seeded.account.status = 'DISABLED';
      await store.revokeAll(seeded.account.id, 'CLIENT');
      return outcome;
    });
    const browser = await visitor('CLIENT');
    expect((await browser.post(PATH, { token, password: PASSWORD })).statusCode).toBe(401);
    expect(await store.list(seeded.account.id, 'CLIENT')).toHaveLength(0);
  });

  it('politique : 422 et ses motifs, lien intact', async () => {
    const seeded = await t.seed('CLIENT', {}, INVITED);
    const token = t.issueLink(seeded, 'INVITATION');
    const browser = await visitor('CLIENT');
    const response = await browser.post(PATH, { token, password: 'court' });
    expect(response.statusCode).toBe(422);
    expect(passwordRejectedResponseSchema.parse(response.json()).reasons).toContain('too_short');
    expect(seeded.account.link?.state).toBe('live');
    expect(await t.infra.store.generation(seeded.account.id, 'CLIENT')).toBe(0);
    expect((await browser.post(PATH, { token, password: PASSWORD })).statusCode).toBe(200);
  });
});

describe('activation de l’admin', () => {
  it('code d’enrôlement exigé, puis enrôlement sans le redemander', async () => {
    const seeded = await t.seed('ADMIN', {}, INVITED);
    const token = t.issueLink(seeded, 'INVITATION');
    const enrollmentCode = t.issueEnrollmentCode(seeded);
    const browser = await visitor('ADMIN');
    expect((await browser.post(`${PATH}/inspect`, { token })).json()).toEqual({
      enrollmentCodeRequired: true,
      passwordMinLength: 15,
    });
    const missing = await browser.post(PATH, { token, password: PASSWORD });
    expect(missing.json()).toMatchObject({ reasons: ['enrollment_code_required'] });
    const response = await browser.post(PATH, { token, password: PASSWORD, enrollmentCode });
    expect(response.json()).toMatchObject({ stage: 'MFA_ENROLL' });
    expect(seeded.account.enrollmentCode?.state).toBe('consumed');
    expect((await browser.get('/auth/status')).json()).toMatchObject({
      stage: 'MFA_ENROLL',
      enrollmentCodeRequired: false,
    });
  });

  it('codes faux : lien intact et sessions gardées, puis lien révoqué au 5e', async () => {
    const seeded = await t.seed('ADMIN', { factor: true });
    const other = await t.signIn(seeded, '198.51.100.2');
    const token = t.issueLink(seeded, 'MFA_RESET');
    const enrollmentCode = t.issueEnrollmentCode(seeded);
    const browser = await visitor('ADMIN');
    const body = { token, password: WRONG_PASSWORD };
    for (let i = 1; i <= 5; i += 1) {
      expect(seeded.account.link?.state).toBe('live');
      const response = await browser.post(PATH, { ...body, enrollmentCode: UNKNOWN_CODE });
      expect(response.json()).toEqual(WRONG_CODE);
    }
    expect(seeded.account.link?.state).toBe('revoked');
    expect((await other.get('/session')).statusCode).toBe(200);
    expect(t.events.slice(-2)).toMatchObject([
      { type: 'ACCOUNT_LOCKED', details: { factor: 'enrollment', scope: 'link', attempts: 5 } },
      { type: 'ACTIVATION_LINK_REVOKED', details: { by: 'enrollment-attempts' } },
    ]);
    const late = await browser.post(PATH, { ...body, enrollmentCode });
    expect(late.json()).toEqual(INVALID);
  });

  it('`MFA_RESET` : ancien facteur supprimé, nouvel enrôlement demandé', async () => {
    const seeded = await t.seed('ADMIN', { factor: true });
    const token = t.issueLink(seeded, 'MFA_RESET');
    const enrollmentCode = t.issueEnrollmentCode(seeded);
    const browser = await visitor('ADMIN');
    const response = await browser.post(PATH, {
      token,
      password: WRONG_PASSWORD,
      enrollmentCode,
    });
    expect(response.json()).toMatchObject({ stage: 'MFA_ENROLL' });
    expect(seeded.account.factor).toBeNull();
    expect(seeded.account.recoveryCodes).toHaveLength(0);
  });
});

describe('échecs du jeton', () => {
  it('inconnu, expiré, révoqué, consommé, autre audience, désactivé : même réponse', async () => {
    const responses: string[] = [];
    const attempt = async (token: string): Promise<void> => {
      const address = `198.51.100.${String(responses.length + 10)}`;
      const browser = await visitor('CLIENT', address);
      for (const response of [
        await browser.post(`${PATH}/inspect`, { token }),
        await browser.post(PATH, { token, password: PASSWORD }),
      ]) {
        const headers = Object.entries(response.headers).filter(([name]) => name !== 'date');
        responses.push(JSON.stringify([response.statusCode, response.json(), headers]));
      }
    };
    await attempt(generateActivationToken());
    for (const state of ['revoked', 'consumed'] as const) {
      const seeded = await t.seed('CLIENT', {}, INVITED);
      const token = t.issueLink(seeded, 'INVITATION');
      if (seeded.account.link !== null) seeded.account.link.state = state;
      await attempt(token);
    }
    await attempt(t.issueLink(await t.seed('ADMIN', {}, INVITED), 'INVITATION'));
    await attempt(
      t.issueLink(await t.seed('CLIENT', {}, { status: 'DISABLED' }), 'PASSWORD_RESET'),
    );
    const expired = t.issueLink(await t.seed('CLIENT', {}, INVITED), 'INVITATION');
    t.infra.clock.advance(3_600_000);
    await attempt(expired);
    expect(new Set(responses).size).toBe(1);
    expect(responses[0]).toContain(INVALID.message);
    expect(t.events.every(({ type }) => type === 'ACCESS_DENIED')).toBe(true);
    // Une ligne par IP et par 10 minutes, pas une par requête.
    expect(t.events).toHaveLength(6);
  });

  it('exige la pré-session ; 10 requêtes par 15 minutes et par IP', async () => {
    const token = generateActivationToken();
    expect((await t.browser('CLIENT').post(`${PATH}/inspect`, { token })).statusCode).toBe(403);
    const browser = await visitor('CLIENT');
    for (let i = 0; i < 10; i += 1) {
      expect((await browser.post(`${PATH}/inspect`, { token })).statusCode).toBe(400);
    }
    const limited = await browser.post(PATH, { token, password: PASSWORD });
    expect(limited.statusCode).toBe(429);
    expect(limited.headers['retry-after']).toBeDefined();
  });
});
