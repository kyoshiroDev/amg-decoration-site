// Travail différé (ADR-0024, sections 4 et 9) sur de vraies connexions : exécuté une seule fois quand
// la réponse part OU quand le client coupe avant, que la tâche soit enregistrée avant ou après la
// coupure. Un attaquant qui raccroche ne doit pas effacer ses traces.
import { once } from 'node:events';
import { connect, type AddressInfo, type Socket } from 'node:net';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PasswordHasher } from '../../src/auth/password/password-hasher.js';
import { PASSWORD_HASHER } from '../../src/auth/password/password.module.js';
import { afterResponse, registerAfterResponse } from '../../src/http/after-response.js';
import { WRONG_PASSWORD } from '../support/credentials.js';
import { AuthTestApp } from './auth-app.js';
import { HOSTS, ORIGINS } from './support.js';

type Server = FastifyInstance['server'];

/** Ouvre une connexion ; `closed` : coupure vue par le serveur. */
async function dial(server: Server): Promise<{ client: Socket; closed: Promise<unknown> }> {
  const accepted = once(server, 'connection') as Promise<[Socket]>;
  const { port } = server.address() as AddressInfo;
  const client = connect(port, '127.0.0.1');
  // La coupure est voulue : aucune erreur de socket ne doit faire échouer le test.
  client.on('error', () => undefined);
  const [socket] = await accepted;
  return { client, closed: once(socket, 'close') };
}

describe('travail différé', () => {
  let fastify: FastifyInstance;
  const task = vi.fn(() => Promise.resolve());
  let cut: () => Promise<unknown>;

  beforeEach(async () => {
    task.mockClear();
    fastify = Fastify();
    registerAfterResponse(fastify);
    fastify.get('/avant', async (request) => {
      afterResponse(request, 'essai', task);
      await cut();
      return {};
    });
    fastify.get('/apres', async (request) => {
      await cut();
      afterResponse(request, 'essai', task);
      expect(task).not.toHaveBeenCalled();
      return {};
    });
    fastify.get('/normal', (request) => {
      afterResponse(request, 'essai', task);
      afterResponse(request, 'panne', () => Promise.reject(new Error('panne')));
      afterResponse(request, 'essai', task);
      expect(task).not.toHaveBeenCalled();
      return {};
    });
    await fastify.listen({ port: 0, host: '127.0.0.1' });
  });
  afterEach(async () => {
    await fastify.close();
  });

  it.each(['/avant', '/apres'])('client qui coupe, %s : une seule fois', async (path) => {
    const { client, closed } = await dial(fastify.server);
    cut = () => {
      client.destroy();
      return closed;
    };
    client.write(`GET ${path} HTTP/1.1\r\nHost: exemple.test\r\n\r\n`);
    await vi.waitFor(() => {
      expect(task).toHaveBeenCalled();
    });
    await fastify.close();
    expect(task).toHaveBeenCalledOnce();
  });

  it('réponse envoyée puis connexion fermée : chaque tâche une fois, panne absorbée', async () => {
    const { client, closed } = await dial(fastify.server);
    client.write('GET /normal HTTP/1.1\r\nHost: exemple.test\r\nConnection: close\r\n\r\n');
    client.resume();
    await closed;
    await vi.waitFor(() => {
      expect(task).toHaveBeenCalledTimes(2);
    });
    await fastify.close();
    expect(task).toHaveBeenCalledTimes(2);
  });
});

describe('connexion ratée de l’admin, client qui coupe pendant Argon2id', () => {
  let t: AuthTestApp;
  beforeEach(async () => {
    t = await AuthTestApp.start();
    await t.app.listen(0, '127.0.0.1');
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await t.app.close();
  });

  it('échec et blocage écrits sur la réserve, clé d’alerte posée, une seule fois', async () => {
    const { account } = await t.seed('ADMIN', { factor: true });
    const claim = vi.spyOn(t.infra.throttle, 'claimLockAlert');
    const browser = t.browser('ADMIN');
    for (let i = 0; i < 4; i += 1) await browser.login(account.email, WRONG_PASSWORD);
    // Plafonds de la minute épuisés : seule la réserve de l'admin, différée, peut encore écrire.
    const windows = { minute: Math.floor(t.infra.clock.now() / 60_000), hour: 0, day: 0 };
    for (const type of ['LOGIN_FAILED', 'ACCOUNT_LOCKED'] as const) {
      for (let i = 0; i < 60; i += 1) {
        await t.infra.journalBudget.admit(type, { path: 'anonymous' }, windows);
      }
    }
    await t.settled();
    const before = t.events.length;
    expect(claim).not.toHaveBeenCalled();

    await browser.get('/auth/pre-session');
    const { client, closed } = await dial(t.app.getHttpServer());
    const hasher = t.app.get<PasswordHasher>(PASSWORD_HASHER);
    const verify = hasher.verify.bind(hasher);
    vi.spyOn(hasher, 'verify').mockImplementationOnce(async (...args) => {
      client.destroy();
      await closed;
      return verify(...args);
    });
    const body = JSON.stringify({ email: account.email, password: WRONG_PASSWORD });
    const headers = [
      'POST /api/admin/auth/login HTTP/1.1',
      `Host: ${HOSTS.ADMIN}`,
      `Origin: ${ORIGINS.ADMIN}`,
      'Sec-Fetch-Site: same-origin',
      `X-CSRF-Token: ${browser.csrf}`,
      `Cookie: ${[...browser.cookies].map(([name, value]) => `${name}=${value}`).join('; ')}`,
      'Content-Type: application/json',
      `Content-Length: ${String(Buffer.byteLength(body))}`,
    ];
    client.write(`${headers.join('\r\n')}\r\n\r\n${body}`);

    await vi.waitFor(() => {
      expect(claim).toHaveBeenCalled();
    });
    await t.settled();
    const written = t.events.slice(before);
    expect(written.map(({ type, userId }) => [type, userId])).toEqual([
      ['LOGIN_FAILED', account.id],
      ['ACCOUNT_LOCKED', account.id],
    ]);
    expect(claim).toHaveBeenCalledExactlyOnceWith(account.id, 'ADMIN');
    await expect(claim.mock.results[0]?.value).resolves.toBe(true);
  });
});
