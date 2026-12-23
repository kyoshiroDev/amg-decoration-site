// Essais comptés dans la session (ADR-0024, sections 2, 3 et 6) : réservés avant la vérification,
// donc bornés même en rafale ; refus identiques ; essai non vérifié rendu.
import type { LightMyRequestResponse } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Argon2Queue } from '../../src/auth/password/argon2-queue.js';
import type { PasswordHasher } from '../../src/auth/password/password-hasher.js';
import { ARGON2_QUEUE, PASSWORD_HASHER } from '../../src/auth/password/password.module.js';
import { errorBody } from '../../src/http/error-bodies.js';
import type { Browser } from '../support/browser.js';
import { PASSWORD, WRONG_PASSWORD, wrongTotpCode } from '../support/credentials.js';
import { AuthTestApp, type SeededAccount } from './auth-app.js';

const refused = (message: string): object => ({ ...errorBody(401), message });
const REAUTH_REFUSED = refused('Ré-authentification refusée');
const CODE_REFUSED = refused('Code incorrect');
const WRONG_RECOVERY = '0000-0000-0000-0000-0000-0000';
let t: AuthTestApp;

beforeEach(async () => {
  t = await AuthTestApp.start();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await t.app.close();
});

const outcomes = (responses: readonly LightMyRequestResponse[]): unknown[] =>
  responses.map((response) => [response.statusCode, response.json<unknown>()]);
const wrongCode = (seeded: SeededAccount): string =>
  wrongTotpCode(seeded.secret, t.infra.clock.now());

/** Attend que `count` requêtes aient passé la garde de session : la rafale est vraiment simultanée. */
function guardsPassed(count: number): () => Promise<void> {
  const validate = vi.spyOn(t.infra.store, 'validate');
  return async () => {
    await vi.waitFor(() => {
      expect(validate).toHaveBeenCalledTimes(count);
    });
    await t.settled();
  };
}

/** Compteurs des codes, retenus jusque-là. */
function attemptsAfterGuards(count: number) {
  const passed = guardsPassed(count);
  const attempt = t.infra.throttle.attempt.bind(t.infra.throttle);
  return vi.spyOn(t.infra.throttle, 'attempt').mockImplementation(async (targets) => {
    await passed();
    return attempt(targets);
  });
}

describe('rafale de requêtes simultanées', () => {
  // Le bon mot de passe est le 5e essai : les échecs précédents ont déjà fermé la session.
  it.each([
    ['/auth/reauth', (password: string) => ({ password })],
    [
      '/auth/password',
      (currentPassword: string) => ({
        currentPassword,
        newPassword: 'encore une phrase bien longue 44',
      }),
    ],
  ])('%s : 5 vérifications au plus sur 18, corps identiques', async (path, body) => {
    const seeded = await t.seed('CLIENT');
    const browser = await t.signIn(seeded);
    const before = seeded.account.passwordHash;
    const hasher = t.app.get<PasswordHasher>(PASSWORD_HASHER);
    const [compute, passed] = [hasher.verify.bind(hasher), guardsPassed(18)];
    const verify = vi.spyOn(hasher, 'verify').mockImplementation(async (...args) => {
      await passed();
      return compute(...args);
    });
    const responses = await Promise.all(
      Array.from({ length: 18 }, (_, i) =>
        browser.post(path, body(i === 4 ? PASSWORD : WRONG_PASSWORD)),
      ),
    );
    expect(verify.mock.calls.length).toBeLessThanOrEqual(5);
    expect(outcomes(responses)).toEqual(Array<unknown>(18).fill([401, REAUTH_REFUSED]));
    expect(seeded.account.passwordHash).toBe(before);
    expect((await browser.get('/session')).statusCode).toBe(401);
    expect(t.eventTypes.filter((type) => type === 'SESSION_REVOKED')).toHaveLength(1);
  });

  // TOTP et codes de secours ont chacun leur compteur de compte : seule la session borne leur somme.
  const codes = (seeded: SeededAccount, i: number): object =>
    i % 2 === 0 ? { currentCode: wrongCode(seeded) } : { recoveryCode: WRONG_RECOVERY };

  it('preuve de l’ancien facteur : 5 comparaisons au plus sur 8', async () => {
    const seeded = await t.seed('CLIENT', { factor: true });
    const browser = await t.signIn(seeded);
    const attempt = attemptsAfterGuards(8);
    const responses = await Promise.all(
      Array.from({ length: 8 }, (_, i) => browser.post('/auth/recovery-codes', codes(seeded, i))),
    );
    expect(attempt.mock.calls.length).toBeLessThanOrEqual(5);
    expect(outcomes(responses)).toEqual(Array<unknown>(8).fill([401, CODE_REFUSED]));
    expect(await t.infra.store.list(seeded.account.id, 'CLIENT')).toEqual([]);
  });

  it('second facteur d’une connexion : 5 comparaisons au plus sur 8', async () => {
    const seeded = await t.seed('CLIENT', { factor: true });
    const browser = t.browser('CLIENT');
    await browser.login(seeded.account.email, PASSWORD);
    const attempt = attemptsAfterGuards(8);
    const responses = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        i % 2 === 0
          ? browser.post('/auth/mfa/verify', { code: wrongCode(seeded) })
          : browser.post('/auth/mfa/recovery', { code: WRONG_RECOVERY }),
      ),
    );
    expect(attempt.mock.calls.length).toBeLessThanOrEqual(5);
    expect(outcomes(responses)).toEqual(Array<unknown>(8).fill([401, CODE_REFUSED]));
    expect((await browser.get('/auth/status')).statusCode).toBe(401);
  });
});

describe('session perdue pendant la vérification : même refus que pour une saisie fausse', () => {
  it('ré-authentification et mot de passe justes', async () => {
    const seeded = await t.seed('CLIENT');
    const body = { currentPassword: PASSWORD, newPassword: 'encore une phrase bien longue 44' };
    const hasher = t.app.get<PasswordHasher>(PASSWORD_HASHER);
    const verify = hasher.verify.bind(hasher);
    for (const [path, payload] of [
      ['/auth/reauth', { password: PASSWORD }],
      ['/auth/password', body],
    ] as const) {
      const browser: Browser = await t.signIn(seeded);
      vi.spyOn(hasher, 'verify').mockImplementationOnce(async (...args) => {
        const matched = await verify(...args);
        for (const { publicId } of await t.infra.store.list(seeded.account.id, 'CLIENT')) {
          await t.infra.store.revokeByPublicId(seeded.account.id, 'CLIENT', publicId);
        }
        return matched;
      });
      expect(outcomes([await browser.post(path, payload)])).toEqual([[401, REAUTH_REFUSED]]);
    }
    expect(t.eventTypes).not.toContain('PASSWORD_CHANGED');
  });

  it('code de connexion et preuve justes', async () => {
    const seeded = await t.seed('CLIENT', { factor: true });
    const browser = await t.signIn(seeded);
    vi.spyOn(t.infra.store, 'rotate').mockResolvedValueOnce(null);
    const proof = { currentCode: t.code(seeded) };
    expect(outcomes([await browser.post('/auth/recovery-codes', proof)])).toEqual([
      [401, CODE_REFUSED],
    ]);
    await browser.login(seeded.account.email, PASSWORD);
    vi.spyOn(t.infra.store, 'promote').mockResolvedValueOnce(null);
    const code = t.code(seeded);
    expect(outcomes([await browser.post('/auth/mfa/verify', { code })])).toEqual([
      [401, CODE_REFUSED],
    ]);
  });
});

describe('essai non vérifié après 4 échecs : la session du titulaire reste ouverte', () => {
  async function fourFailures(factor: boolean): Promise<[SeededAccount, Browser]> {
    const seeded = await t.seed('CLIENT', { factor });
    const browser = await t.signIn(seeded);
    for (let i = 0; i < 4; i += 1) {
      const response = await browser.post('/auth/reauth', { password: WRONG_PASSWORD });
      expect(response.json()).toEqual(REAUTH_REFUSED);
    }
    return [seeded, browser];
  }

  it('file Argon2id pleine : 503, rien de réservé', async () => {
    const [, browser] = await fourFailures(false);
    const queue = t.app.get<Argon2Queue>(ARGON2_QUEUE);
    const slots = [];
    for (let slot = queue.tryAcquire(); slot !== null; slot = queue.tryAcquire()) slots.push(slot);
    const newPassword = 'encore une phrase bien longue 44';
    for (const [path, body] of [
      ['/auth/reauth', { password: PASSWORD }],
      ['/auth/password', { currentPassword: PASSWORD, newPassword }],
    ] as const) {
      expect((await browser.post(path, body)).statusCode).toBe(503);
    }
    for (const slot of slots) slot.release();
    expect((await browser.post('/auth/reauth', { password: PASSWORD })).statusCode).toBe(200);
    expect(queue.held).toBe(0);
  });

  it('panne pendant la vérification : essai rendu', async () => {
    const [seeded, browser] = await fourFailures(true);
    vi.spyOn(t.infra.accounts, 'confirmedFactor').mockRejectedValueOnce(new Error('panne'));
    const body = { password: PASSWORD, totpCode: t.code(seeded) };
    expect((await browser.post('/auth/reauth', body)).statusCode).toBe(500);
    expect((await browser.post('/auth/reauth', body)).statusCode).toBe(200);
  });

  it('changement de mot de passe réussi : essais remis à zéro', async () => {
    const [seeded, browser] = await fourFailures(false);
    const newPassword = 'encore une phrase bien longue 44';
    const change = { currentPassword: PASSWORD, newPassword };
    expect((await browser.post('/auth/password', change)).statusCode).toBe(200);
    const [session] = await t.infra.store.list(seeded.account.id, 'CLIENT');
    expect(session?.failures).toBe(0);
  });
});
