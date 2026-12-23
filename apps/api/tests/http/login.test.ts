// Connexion par mot de passe sur l'application réelle (ADR-0024, section 2) : étapes, cookies, accès
// croisé, non-énumération, une seule vérification Argon2id par chemin, courses de génération,
// limiteurs, blocages, ré-empreinte, réserve admin du journal.
import type { LightMyRequestResponse } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PasswordHasher } from '../../src/auth/password/password-hasher.js';
import type { Argon2Queue } from '../../src/auth/password/argon2-queue.js';
import { ARGON2_QUEUE, PASSWORD_HASHER } from '../../src/auth/password/password.module.js';
import { errorBody } from '../../src/http/error-bodies.js';
import type { Browser } from '../support/browser.js';
import { PASSWORD, WRONG_PASSWORD } from '../support/credentials.js';
import { AuthTestApp } from './auth-app.js';

const REFUSED = { ...errorBody(401), message: 'Identifiants incorrects' };
const MINUTE = 60_000;
let t: AuthTestApp;

beforeEach(async () => {
  t = await AuthTestApp.start();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await t.app.close();
});

/** Ce qu'un attaquant voit d'une réponse, sans les valeurs qui changent d'une requête à l'autre. */
function visible(response: LightMyRequestResponse): unknown {
  const headers = Object.entries(response.headers).filter(([name]) => name !== 'date');
  return { status: response.statusCode, body: response.json<unknown>(), headers };
}
const cookieNames = (browser: Browser): string[] => [...browser.cookies.keys()].sort();

describe('connexion réussie', () => {
  it('client sans TOTP : session complète, témoin d’appareil, cookie pré-session effacé', async () => {
    const seeded = await t.seed('CLIENT');
    const browser = t.browser('CLIENT');
    const response = await browser.login(seeded.account.email.toUpperCase(), PASSWORD);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ stage: 'AUTHENTICATED' });
    expect(cookieNames(browser)).toEqual(['__Host-amg_client_dev', '__Host-amg_client_sid']);
    expect((await browser.get('/session')).statusCode).toBe(200);
    expect(t.events).toMatchObject([
      {
        type: 'LOGIN_SUCCEEDED',
        userId: seeded.account.id,
        details: { via: 'password', secondFactor: 'none', knownDevice: false },
      },
    ]);
    expect(seeded.account.lastLoginAt).toBe(t.infra.clock.now());
    expect(response.body).not.toContain('argon2');
  });

  it('même appareil : `knownDevice`, témoin et session renouvelés', async () => {
    const seeded = await t.seed('CLIENT');
    const browser = await t.signIn(seeded);
    const before = new Map(browser.cookies);
    await browser.login(seeded.account.email, PASSWORD);
    for (const name of ['__Host-amg_client_dev', '__Host-amg_client_sid']) {
      expect(browser.cookies.get(name)).not.toBe(before.get(name));
    }
    expect(t.events.at(-1)).toMatchObject({ details: { knownDevice: true } });
    expect(await t.infra.store.list(seeded.account.id, 'CLIENT')).toHaveLength(1);
  });

  it.each([
    ['ADMIN', false, 'MFA_ENROLL', true],
    ['ADMIN', true, 'MFA_REQUIRED', false],
    ['CLIENT', true, 'MFA_REQUIRED', false],
  ] as const)(
    '%s (TOTP : %s) : étape %s, aucune route complète ouverte',
    async (role, factor, stage, codeRequired) => {
      const seeded = await t.seed(role, { factor });
      const browser = t.browser(role);
      expect((await browser.login(seeded.account.email, PASSWORD)).json()).toMatchObject({ stage });
      const status = await browser.get('/auth/status');
      expect(status.json()).toMatchObject({
        stage,
        csrfToken: browser.csrf,
        enrollmentCodeRequired: codeRequired,
      });
      expect((await browser.get('/session')).statusCode).toBe(401);
      expect(t.eventTypes).toEqual([]);
      expect([...browser.cookies.keys()].some((name) => name.endsWith('_dev'))).toBe(false);
    },
  );
});

describe('refus indiscernables', () => {
  it('inconnu, mauvais mot de passe, invité, désactivé, autre rôle : même réponse, une vérification Argon2id', async () => {
    const wrong = await t.seed('CLIENT');
    const invited = await t.seed('CLIENT', {}, { status: 'INVITED', passwordHash: null });
    const disabled = await t.seed('CLIENT', {}, { status: 'DISABLED' });
    const admin = await t.seed('ADMIN', { factor: true });
    const verify = vi.spyOn(t.app.get<PasswordHasher>(PASSWORD_HASHER), 'verify');
    const cases: [string, string, string][] = [
      ['inconnue@exemple.test', PASSWORD, 'unknown-account'],
      [wrong.account.email, WRONG_PASSWORD, 'wrong-password'],
      [invited.account.email, PASSWORD, 'no-password'],
      [disabled.account.email, PASSWORD, 'disabled'],
      [admin.account.email, PASSWORD, 'wrong-audience'],
    ];
    const seen: unknown[] = [];
    for (const [index, [email, password, reason]] of cases.entries()) {
      const browser = t.browser('CLIENT', `198.51.100.${String(index + 1)}`);
      const response = await browser.login(email, password);
      seen.push(visible(response));
      expect(cookieNames(browser)).toEqual(['__Host-amg_client_pre']);
      expect(verify).toHaveBeenCalledTimes(index + 1);
      expect(t.events).toHaveLength(index + 1);
      expect(t.events.at(-1)).toMatchObject({ type: 'LOGIN_FAILED', details: { reason } });
    }
    expect(seen[0]).toMatchObject({ status: 401, body: REFUSED });
    for (const other of seen) expect(other).toEqual(seen[0]);
  });

  it('un client est inconnu sur l’hôte de l’atelier, même avec le bon mot de passe', async () => {
    const client = await t.seed('CLIENT');
    const response = await t.browser('ADMIN').login(client.account.email, PASSWORD);
    expect(response.json()).toEqual(REFUSED);
  });

  it('le cookie d’une audience ne vaut rien sur l’autre hôte', async () => {
    const client = await t.signIn(await t.seed('CLIENT'));
    const admin = t.browser('ADMIN');
    admin.cookies.set('__Host-amg_admin_sid', client.cookies.get('__Host-amg_client_sid') ?? '');
    expect((await admin.get('/session')).statusCode).toBe(401);
    expect((await admin.get('/auth/status')).statusCode).toBe(401);
  });

  it('corps strict, borne en octets après NFKC, jeton pré-session exigé', async () => {
    const browser = t.browser('CLIENT');
    await browser.get('/auth/pre-session');
    const email = 'a@exemple.test';
    for (const body of [
      { email },
      { email, password: '' },
      { email, password: 'x'.repeat(257) },
      { email, password: PASSWORD, remember: true },
      { email: 'pas un email', password: PASSWORD },
      // U+FDFA : un caractère, 33 octets après NFKC.
      { email, password: '\u{FDFA}'.repeat(100) },
    ]) {
      expect((await browser.post('/auth/login', body)).statusCode).toBe(400);
    }
    expect(
      (await t.browser('CLIENT').post('/auth/login', { email, password: 'x' })).statusCode,
    ).toBe(403);
    expect(t.eventTypes).toEqual([]);
  });
});

describe('courses avec un changement de secret', () => {
  /** Changement de mot de passe complet : INCR₁, transaction, INCR₂ et révocation. */
  async function changePassword(userId: string): Promise<void> {
    await t.infra.store.bumpGeneration(userId, 'CLIENT');
    const account = t.infra.accounts.accounts.get(userId);
    if (account?.passwordHash != null) account.passwordHash = `${account.passwordHash}x`;
    await t.infra.store.revokeAll(userId, 'CLIENT');
  }

  it('entre la lecture du compte et celle de la génération : refusée à la relecture', async () => {
    const { account } = await t.seed('CLIENT');
    const read = t.infra.accounts.findByEmail.bind(t.infra.accounts);
    vi.spyOn(t.infra.accounts, 'findByEmail').mockImplementationOnce(async (email) => {
      const found = await read(email);
      await changePassword(account.id);
      return found;
    });
    expect((await t.browser('CLIENT').login(account.email, PASSWORD)).json()).toEqual(REFUSED);
    expect(await t.infra.store.list(account.id, 'CLIENT')).toEqual([]);
  });

  it('entre la relecture et la création : génération périmée, refusée', async () => {
    const { account } = await t.seed('CLIENT');
    const read = t.infra.accounts.findById.bind(t.infra.accounts);
    vi.spyOn(t.infra.accounts, 'findById').mockImplementationOnce(async (id) => {
      const found = await read(id);
      await changePassword(account.id);
      return found;
    });
    expect((await t.browser('CLIENT').login(account.email, PASSWORD)).json()).toEqual(REFUSED);
    expect(await t.infra.store.list(account.id, 'CLIENT')).toEqual([]);
    expect(t.events.at(-1)).toMatchObject({ details: { reason: 'wrong-password' } });
  });
});

describe('limites', () => {
  it('5 échecs : blocage, alerte après la réponse, 429 et Retry-After sans vérification', async () => {
    const { account } = await t.seed('CLIENT');
    const claim = vi.spyOn(t.infra.throttle, 'claimLockAlert');
    const browser = t.browser('CLIENT');
    for (let i = 0; i < 5; i += 1) await browser.login(account.email, WRONG_PASSWORD);
    await t.settled();
    expect(claim).toHaveBeenCalledOnce();
    expect(t.events.at(-1)).toMatchObject({
      type: 'ACCOUNT_LOCKED',
      details: { factor: 'password', scope: 'account', attempts: 5, lockSeconds: 60 },
    });
    const verify = vi.spyOn(t.app.get<PasswordHasher>(PASSWORD_HASHER), 'verify');
    for (let i = 0; i < 2; i += 1) {
      const limited = await browser.login(account.email, PASSWORD);
      expect(limited.statusCode).toBe(429);
      expect(limited.json()).toEqual(errorBody(429));
      expect(limited.headers['retry-after']).toBe('60');
    }
    expect(verify).not.toHaveBeenCalled();
    expect(t.events.filter((event) => 'reason' in event.details)).toHaveLength(6);
    t.infra.clock.advance(MINUTE);
    expect((await browser.login(account.email, PASSWORD)).statusCode).toBe(200);
  });

  it('une adresse inconnue se bloque de la même façon, sans alerte', async () => {
    const claim = vi.spyOn(t.infra.throttle, 'claimLockAlert');
    const browser = t.browser('CLIENT');
    for (let i = 0; i < 5; i += 1) await browser.login('inconnue@exemple.test', PASSWORD);
    expect((await browser.login('inconnue@exemple.test', PASSWORD)).statusCode).toBe(429);
    await t.settled();
    expect(claim).not.toHaveBeenCalled();
  });

  it('le titulaire passe depuis son appareil quand le compte est bloqué', async () => {
    const seeded = await t.seed('CLIENT');
    const owner = await t.signIn(seeded);
    const attacker = t.browser('CLIENT', '198.51.100.9');
    for (let i = 0; i < 5; i += 1) await attacker.login(seeded.account.email, WRONG_PASSWORD);
    expect((await attacker.login(seeded.account.email, PASSWORD)).statusCode).toBe(429);
    expect((await owner.login(seeded.account.email, PASSWORD)).statusCode).toBe(200);
  });

  it('un témoin d’un autre compte est supprimé et ignoré', async () => {
    const browser = await t.signIn(await t.seed('CLIENT'));
    const other = await t.seed('CLIENT');
    expect(t.infra.store.devices.size).toBe(1);
    await browser.login(other.account.email, WRONG_PASSWORD);
    expect(t.infra.store.devices.size).toBe(0);
    expect(t.events.at(-1)).toMatchObject({ details: { knownDevice: false } });
  });

  it('30 requêtes par IP et par 15 minutes, IPv6 groupées par /56', async () => {
    for (let i = 0; i < 30; i += 1) {
      const browser = t.browser('CLIENT', `2001:db8:1:20${String(i).padStart(2, '0')}::1`);
      expect((await browser.login(`a${String(i)}@exemple.test`, PASSWORD)).statusCode).toBe(401);
    }
    const limited = await t.browser('CLIENT', '2001:db8:1:20ff::1').login('b@exemple.test', 'x');
    expect(limited.statusCode).toBe(429);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    await t.browser('CLIENT', '2001:db8:1:20ff::1').login('b@exemple.test', 'x');
    expect(t.events.filter(({ type }) => type === 'RATE_LIMITED')).toMatchObject([
      { userId: null, details: { limiter: 'login-ip', audience: 'CLIENT' } },
    ]);
  });

  it('file Argon2id pleine : 503 et Retry-After, aucune tentative comptée', async () => {
    const { account } = await t.seed('CLIENT');
    const queue = t.app.get<Argon2Queue>(ARGON2_QUEUE);
    const slots = [];
    for (let slot = queue.tryAcquire(); slot !== null; slot = queue.tryAcquire()) slots.push(slot);
    const attempt = vi.spyOn(t.infra.throttle, 'attempt');
    const full = await t.browser('CLIENT').login(account.email, PASSWORD);
    expect(full.statusCode).toBe(503);
    expect(full.headers['retry-after']).toBe('5');
    expect(attempt).not.toHaveBeenCalled();
    for (const slot of slots) slot.release();
    expect((await t.browser('CLIENT').login(account.email, PASSWORD)).statusCode).toBe(200);
    expect(queue.held).toBe(0);
  });

  it('30 connexions réussies par heure et par compte, puis 429 sans session', async () => {
    const { account } = await t.seed('CLIENT');
    for (let i = 0; i < 30; i += 1) {
      const response = await t
        .browser('CLIENT', `198.51.100.${String(i)}`)
        .login(account.email, PASSWORD);
      expect(response.statusCode).toBe(200);
    }
    const create = vi.spyOn(t.infra.store, 'create');
    const limited = await t.browser('CLIENT', '198.51.100.99').login(account.email, PASSWORD);
    expect(limited.statusCode).toBe(429);
    expect(create).not.toHaveBeenCalled();
    expect(t.events.at(-1)).toMatchObject({ details: { limiter: 'login-success' } });
    const count = (type: string): number => t.eventTypes.filter((other) => other === type).length;
    expect(count('LOGIN_SUCCEEDED')).toBe(10);
    expect(count('SESSION_REVOKED')).toBe(10);
  });
});

describe('30 connexions réussies par heure sans second facteur', () => {
  it('épuisées par un tiers qui a le mot de passe : le titulaire passe depuis son appareil', async () => {
    const seeded = await t.seed('CLIENT', { factor: true });
    const { email } = seeded.account;
    const owner = await t.signIn(seeded);
    const attempt = (i: number) =>
      t.browser('CLIENT', `198.51.100.${String(i)}`).login(email, PASSWORD);
    for (let i = 0; i < 30; i += 1) await attempt(i);
    expect((await attempt(30)).statusCode).toBe(429);
    // Le compteur des appareils connus est distinct, et borné lui aussi.
    for (let i = 0; i < 30; i += 1) {
      owner.remoteAddress = `198.51.100.${String(100 + i)}`;
      expect((await owner.login(email, PASSWORD)).statusCode).toBe(200);
    }
    owner.remoteAddress = '198.51.100.200';
    expect((await owner.login(email, PASSWORD)).statusCode).toBe(429);
  });
});

describe('ré-empreinte', () => {
  it('paramètres périmés : empreinte refaite ; une connexion concurrente échoue puis réussit', async () => {
    const { account } = await t.seed('CLIENT');
    const old = account.passwordHash;
    const hasher = t.app.get<PasswordHasher>(PASSWORD_HASHER);
    vi.spyOn(hasher, 'needsRehash').mockImplementation((phc) => phc === old);
    // La seconde connexion relit le compte après la ré-empreinte de la première.
    const read = t.infra.accounts.findById.bind(t.infra.accounts);
    const browsers = [t.browser('CLIENT'), t.browser('CLIENT', '198.51.100.2')] as const;
    vi.spyOn(t.infra.accounts, 'findById').mockImplementationOnce(async (id) => {
      expect((await browsers[1].login(account.email, PASSWORD)).statusCode).toBe(200);
      return read(id);
    });
    expect((await browsers[0].login(account.email, PASSWORD)).json()).toEqual(REFUSED);
    expect(account.passwordHash).not.toBe(old);
    expect((await browsers[0].login(account.email, PASSWORD)).statusCode).toBe(200);
  });
});

describe('réserve admin du journal', () => {
  it('plafonds globaux épuisés par des inconnus : le blocage de l’admin est encore écrit', async () => {
    const { account } = await t.seed('ADMIN', { factor: true });
    const windows = { minute: Math.floor(t.infra.clock.now() / MINUTE), hour: 0, day: 0 };
    for (const type of ['LOGIN_FAILED', 'ACCOUNT_LOCKED'] as const) {
      for (let i = 0; i < 60; i += 1) {
        await t.infra.journalBudget.admit(type, { path: 'anonymous' }, windows);
      }
    }
    for (let i = 0; i < 5; i += 1) {
      await t.browser('ADMIN').login('inconnue@exemple.test', PASSWORD);
      await t.browser('ADMIN').login(account.email, WRONG_PASSWORD);
    }
    await t.settled();
    expect(t.events.map(({ type, userId }) => [type, userId])).toEqual([
      ...Array<unknown>(5).fill(['LOGIN_FAILED', account.id]),
      ['ACCOUNT_LOCKED', account.id],
    ]);
  });
});
