// Second facteur d'une connexion (ADR-0024, sections 2 et 3) : promotion, anti-rejeu, codes de
// secours, compteurs distincts, session en attente supprimée au 5e échec, panne de déchiffrement.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { errorBody } from '../../src/http/error-bodies.js';
import type { Browser } from '../support/browser.js';
import { PASSWORD, wrongTotpCode } from '../support/credentials.js';
import { AuthTestApp, type SeededAccount } from './auth-app.js';

const REFUSED = { ...errorBody(401), message: 'Code incorrect' };
let t: AuthTestApp;

beforeEach(async () => {
  t = await AuthTestApp.start();
});
afterEach(async () => {
  await t.app.close();
});

async function pending(seeded: SeededAccount, remoteAddress?: string): Promise<Browser> {
  const browser = t.browser(seeded.account.role, remoteAddress);
  const step = await browser.login(seeded.account.email, PASSWORD);
  expect(step.json()).toMatchObject({ stage: 'MFA_REQUIRED' });
  return browser;
}
const wrong = (seeded: SeededAccount): string => wrongTotpCode(seeded.secret, t.infra.clock.now());

describe.each(['ADMIN', 'CLIENT'] as const)('second facteur : %s', (role) => {
  it('code TOTP : session complète sous un nouveau jeton, témoin, événements', async () => {
    const seeded = await t.seed(role, { factor: true });
    const browser = await pending(seeded);
    const before = new Map(browser.cookies);
    const response = await browser.post('/auth/mfa/verify', { code: t.code(seeded) });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ stage: 'AUTHENTICATED', csrfToken: browser.csrf });
    const [name = '', token] = [...before][0] ?? [];
    expect(browser.cookies.get(name)).not.toBe(token);
    expect(browser.cookies.size).toBe(2);
    expect((await browser.get('/session')).statusCode).toBe(200);
    expect(t.eventTypes).toEqual(['MFA_SUCCEEDED', 'LOGIN_SUCCEEDED']);
    expect(t.events[1]).toMatchObject({ details: { audience: role, secondFactor: 'totp' } });
    // L'ancien jeton (session en attente) ne vaut plus rien.
    browser.cookies.set(name, token ?? '');
    expect((await browser.get('/auth/status')).statusCode).toBe(401);
  });

  it('code de secours : consommé une fois, saisie tolérante', async () => {
    const seeded = await t.seed(role, { factor: true });
    const [code = ''] = seeded.codes;
    const first = await pending(seeded);
    const typed = code.toLowerCase().replaceAll('-', ' ');
    expect((await first.post('/auth/mfa/recovery', { code: typed })).statusCode).toBe(200);
    expect(t.events).toMatchObject([
      { type: 'MFA_SUCCEEDED', details: { method: 'recovery' } },
      { type: 'RECOVERY_CODE_USED', details: { remaining: 2, context: 'login' } },
      { type: 'LOGIN_SUCCEEDED', details: { secondFactor: 'recovery' } },
    ]);
    const second = await pending(seeded);
    expect((await second.post('/auth/mfa/recovery', { code })).json()).toEqual(REFUSED);
  });
});

describe('refus', () => {
  it('même code présenté deux fois, puis simultanément : une seule session', async () => {
    const seeded = await t.seed('CLIENT', { factor: true });
    const code = t.code(seeded);
    const browsers = [await pending(seeded), await pending(seeded, '198.51.100.2')] as const;
    const results = await Promise.all(
      browsers.map((browser) => browser.post('/auth/mfa/verify', { code })),
    );
    expect(results.map(({ statusCode }) => statusCode).sort()).toEqual([200, 401]);
    const third = await pending(seeded, '198.51.100.3');
    expect((await third.post('/auth/mfa/verify', { code })).json()).toEqual(REFUSED);
    expect(t.events.at(-1)).toMatchObject({ type: 'MFA_FAILED', details: { reason: 'replay' } });
    expect(await t.infra.store.list(seeded.account.id, 'CLIENT')).toHaveLength(1);
  });

  it('5 codes faux : session en attente supprimée, cookie effacé, compte bloqué', async () => {
    const seeded = await t.seed('CLIENT', { factor: true });
    const claim = vi.spyOn(t.infra.throttle, 'claimLockAlert');
    const browser = await pending(seeded);
    for (let i = 0; i < 5; i += 1) {
      expect((await browser.post('/auth/mfa/verify', { code: wrong(seeded) })).json()).toEqual(
        REFUSED,
      );
    }
    expect([...browser.cookies.keys()].some((name) => name.endsWith('_sid'))).toBe(false);
    expect(t.events.at(-1)).toMatchObject({
      type: 'ACCOUNT_LOCKED',
      details: { factor: 'totp', scope: 'account', attempts: 5, lockSeconds: 900 },
    });
    await t.settled();
    expect(claim).toHaveBeenCalledOnce();

    // Le blocage du TOTP n'empêche pas un code de secours.
    const next = await pending(seeded);
    const limited = await next.post('/auth/mfa/verify', { code: t.code(seeded) });
    expect(limited.statusCode).toBe(429);
    expect(limited.headers['retry-after']).toBe('900');
    expect(t.events.at(-1)).toMatchObject({ type: 'MFA_FAILED', details: { reason: 'locked' } });
    const [code] = seeded.codes;
    expect((await next.post('/auth/mfa/recovery', { code })).statusCode).toBe(200);
  });

  it('compte désactivé entre-temps : code refusé, rien de consommé', async () => {
    const seeded = await t.seed('CLIENT', { factor: true });
    const browser = await pending(seeded);
    seeded.account.status = 'DISABLED';
    expect((await browser.post('/auth/mfa/verify', { code: t.code(seeded) })).statusCode).toBe(401);
    const [code] = seeded.codes;
    expect((await browser.post('/auth/mfa/recovery', { code })).statusCode).toBe(401);
    expect(seeded.account.factor?.lastUsedStep).toBeNull();
    expect(seeded.account.recoveryCodes.every(({ consumed }) => !consumed)).toBe(true);
  });

  it('secret indéchiffrable : 500 générique, aucune tentative comptée', async () => {
    const seeded = await t.seed('CLIENT', { factor: true });
    const other = await t.seed('CLIENT', { factor: true });
    const browser = await pending(seeded);
    seeded.account.factor = other.account.factor;
    const attempt = vi.spyOn(t.infra.throttle, 'attempt');
    const response = await browser.post('/auth/mfa/verify', { code: t.code(seeded) });
    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual(errorBody(500));
    expect(attempt).not.toHaveBeenCalled();
    expect(t.eventTypes).toEqual([]);
  });

  it('réservé à une session `MFA_REQUIRED`, corps strict', async () => {
    const complete = await t.signIn(await t.seed('CLIENT'));
    expect((await complete.post('/auth/mfa/verify', { code: '123456' })).statusCode).toBe(401);
    expect((await complete.get('/auth/status')).statusCode).toBe(401);
    const enrolling = t.browser('ADMIN');
    await enrolling.login((await t.seed('ADMIN')).account.email, PASSWORD);
    expect((await enrolling.post('/auth/mfa/verify', { code: '123456' })).statusCode).toBe(401);
    const browser = await pending(await t.seed('CLIENT', { factor: true }));
    for (const body of [
      {},
      { code: '12345' },
      { code: '１２３４５６' },
      { code: '123456', x: 1 },
    ]) {
      expect((await browser.post('/auth/mfa/verify', body)).statusCode).toBe(400);
    }
    browser.csrf = 'A'.repeat(43);
    expect((await browser.post('/auth/mfa/verify', { code: '123456' })).statusCode).toBe(403);
  });

  it('session en attente : 5 minutes d’inactivité', async () => {
    const seeded = await t.seed('CLIENT', { factor: true });
    const browser = await pending(seeded);
    t.infra.clock.advance(5 * 60_000);
    expect((await browser.post('/auth/mfa/verify', { code: t.code(seeded) })).statusCode).toBe(401);
  });

  it('30 vérifications par IP et par 15 minutes', async () => {
    const seeded = await t.seed('CLIENT', { factor: true });
    const browser = await pending(seeded);
    vi.spyOn(t.infra.store, 'reserveAttempt').mockResolvedValue('reserved');
    const cookies = new Map(browser.cookies);
    let last = 0;
    for (let i = 0; i < 31; i += 1) {
      for (const [name, value] of cookies) browser.cookies.set(name, value);
      last = (await browser.post('/auth/mfa/verify', { code: wrong(seeded) })).statusCode;
    }
    expect(last).toBe(429);
    expect(t.events.at(-1)).toMatchObject({ details: { limiter: 'mfa-ip' } });
  });
});
