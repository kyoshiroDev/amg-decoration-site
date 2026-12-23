// Changement de mot de passe et fermeture des sessions sur PostgreSQL et Redis réels (ADR-0024,
// sections 1, 2 et 6) : courses entre sessions du même compte.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PasswordHasher } from '../../src/auth/password/password-hasher.js';
import { PASSWORD_HASHER } from '../../src/auth/password/password.module.js';
import type { Browser } from '../support/browser.js';
import { PASSWORD, WRONG_PASSWORD } from '../support/credentials.js';
import { RealApp, type RealAccount } from '../support/real-app.js';

let t: RealApp;

beforeAll(async () => {
  t = await RealApp.start();
});
afterAll(async () => {
  await t.close();
});

const change = (newPassword: string): object => ({ currentPassword: PASSWORD, newPassword });

async function signedIn(account: RealAccount, count: number): Promise<Browser[]> {
  const browsers = Array.from({ length: count }, () => t.browser('CLIENT'));
  for (const browser of browsers) {
    expect((await browser.login(account.email, PASSWORD)).statusCode).toBe(200);
  }
  return browsers;
}

async function alive(browsers: readonly Browser[]): Promise<number> {
  const responses = await Promise.all(browsers.map((browser) => browser.get('/session')));
  return responses.filter(({ statusCode }) => statusCode === 200).length;
}

describe('courses', () => {
  it('deux changements de mot de passe simultanés : une session au plus survit', async () => {
    const account = await t.seed('CLIENT');
    const browsers = await signedIn(account, 3);
    const results = await Promise.all([
      browsers[0]?.post('/auth/password', change(WRONG_PASSWORD)),
      browsers[1]?.post('/auth/password', change('une troisième phrase de passe 44')),
    ]);
    const succeeded = results.filter((response) => response?.statusCode === 200);
    expect(succeeded.length).toBeLessThanOrEqual(1);
    expect(await alive(browsers)).toBe(succeeded.length);
  });

  it('changement et connexion avec l’ancien mot de passe : aucune session ancienne ne reste', async () => {
    const account = await t.seed('CLIENT');
    const [holder] = await signedIn(account, 1);
    const attacker = t.browser('CLIENT');
    await attacker.get('/auth/pre-session');
    const [changed] = await Promise.all([
      holder?.post('/auth/password', change(WRONG_PASSWORD)),
      attacker.post('/auth/login', { email: account.email, password: PASSWORD }),
    ]);
    expect(changed?.statusCode).toBe(200);
    expect(await alive([attacker])).toBe(0);
  });

  it('changement et « fermer les autres sessions » d’une autre session : une seule survit au plus', async () => {
    const account = await t.seed('CLIENT');
    const browsers = await signedIn(account, 2);
    await Promise.all([
      browsers[0]?.post('/auth/password', change(WRONG_PASSWORD)),
      browsers[1]?.post('/sessions/revoke-others'),
    ]);
    expect(await alive(browsers)).toBeLessThanOrEqual(1);
    expect((await t.sessions.list(account.id, 'CLIENT')).length).toBeLessThanOrEqual(1);
  });
});

it('18 ré-authentifications simultanées : 5 vérifications au plus, session fermée une fois', async () => {
  const account = await t.seed('CLIENT');
  const browser = t.browser('CLIENT');
  await browser.login(account.email, PASSWORD);
  const verify = vi.spyOn(t.app.get<PasswordHasher>(PASSWORD_HASHER), 'verify');
  const responses = await Promise.all(
    Array.from({ length: 18 }, () => browser.post('/auth/reauth', { password: WRONG_PASSWORD })),
  );
  expect(verify.mock.calls.length).toBeLessThanOrEqual(5);
  verify.mockRestore();
  expect(responses.map(({ statusCode }) => statusCode)).toEqual(Array<number>(18).fill(401));
  expect(await t.sessions.list(account.id, 'CLIENT')).toEqual([]);
  const types = (await t.events(account.id)).map(({ type }) => type);
  expect(types.filter((type) => type === 'SESSION_REVOKED')).toHaveLength(1);
});
