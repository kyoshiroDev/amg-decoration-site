// Jeton pré-session, étapes de route et ré-authentification récente (ADR-0024, sections 1, 5 et 6) sur
// l'application réelle, avec des routes de test aux mêmes décorateurs que la connexion, le second
// facteur et les opérations sensibles.
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Controller, Get, HttpCode, Module, Post } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { preSessionResponseSchema, reauthRequiredResponseSchema } from '@amg/shared-schemas';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AllowStages, PreSession, Public, RecentAuth } from '../../src/access/access.decorators.js';
import {
  PRE_SESSION_COOKIE_NAMES,
  derivePreSessionCsrfToken,
} from '../../src/access/pre-session.js';
import { AppModule } from '../../src/app.module.js';
import { errorBody } from '../../src/http/error-bodies.js';
import { SECURITY_HEADERS } from '../../src/http/security-headers.js';
import { deriveCsrfToken, generateSessionToken } from '../../src/session/session-token.js';
import type { SessionStage } from '../../src/session/session.types.js';
import {
  memoryInfrastructure,
  type MemoryInfrastructure,
} from '../support/memory-infrastructure.js';
import { createSessionIn } from '../support/session-store-contract.js';
import { loadTestConfig } from '../support/test-config.js';
import { createTestApp } from './app.js';
import { HOSTS, ORIGINS, PREFIXES, createSession, readHeaders, writeHeaders } from './support.js';

@Controller(['admin/test-stages', 'client/test-stages'])
class StagesTestController {
  @Post('login')
  @Public()
  @PreSession()
  @HttpCode(204)
  login(): void {
    // Route publique de connexion : seules les gardes sont éprouvées.
  }

  @Post('undeclared')
  @Public()
  @HttpCode(204)
  undeclared(): void {
    // Route publique sans `@PreSession()` : la garde CSRF doit la refuser.
  }

  @Post('mfa')
  @AllowStages('MFA_REQUIRED')
  @HttpCode(204)
  mfa(): void {
    // Second facteur : session en attente seulement.
  }

  @Post('enrollment')
  @AllowStages('MFA_ENROLL', 'AUTHENTICATED')
  @RecentAuth()
  @HttpCode(204)
  enrollment(): void {
    // Premier enrôlement (en attente) ou remplacement (session complète, récente).
  }

  @Post('sensitive')
  @RecentAuth()
  @HttpCode(204)
  sensitive(): void {
    // Opération sensible d'une session complète.
  }

  @Get('misdeclared')
  @Public()
  @RecentAuth()
  misdeclared(): { readonly served: true } {
    return { served: true };
  }
}

@Module({ imports: [AppModule], controllers: [StagesTestController] })
class StagesTestModule {}

let app: NestFastifyApplication;
let infra: MemoryInfrastructure;

beforeEach(async () => {
  infra = memoryInfrastructure();
  app = await createTestApp(StagesTestModule, loadTestConfig(), infra);
});

afterEach(async () => {
  await app.close();
});

describe.each(['ADMIN', 'CLIENT'] as const)('hôte %s', (audience) => {
  const other = audience === 'ADMIN' ? 'CLIENT' : 'ADMIN';
  const base = `${PREFIXES[audience]}/test-stages`;

  const preSession = (headers: Record<string, string> = { 'sec-fetch-site': 'same-origin' }) =>
    app.inject({
      method: 'GET',
      url: `${PREFIXES[audience]}/auth/pre-session`,
      headers: { host: HOSTS[audience], ...headers },
    });

  const post = (path: string, headers: Record<string, string>) =>
    app.inject({ method: 'POST', url: `${base}/${path}`, headers });

  const sameOrigin = {
    host: HOSTS[audience],
    origin: ORIGINS[audience],
    'sec-fetch-site': 'same-origin',
  };

  const open = (stage: SessionStage) =>
    createSessionIn(infra.store, {
      userId: randomUUID(),
      audience,
      stage,
      device: null,
      network: null,
    });

  describe('jeton pré-session', () => {
    it('pose un cookie de session __Host- et rend le jeton qui en dérive', async () => {
      const response = await preSession();
      expect(response.statusCode).toBe(200);
      expect(response.headers).toMatchObject(SECURITY_HEADERS);
      const { csrfToken } = preSessionResponseSchema.parse(response.json());
      const setCookie = String(response.headers['set-cookie']);
      const [name, value = ''] = setCookie.slice(0, setCookie.indexOf(';')).split('=');
      expect(name).toBe(PRE_SESSION_COOKIE_NAMES[audience]);
      expect(value).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(csrfToken).toBe(derivePreSessionCsrfToken(value));
      expect(response.body).not.toContain(value);
      for (const attribute of ['Path=/', 'HttpOnly', 'Secure', 'SameSite=Strict']) {
        expect(setCookie).toContain(attribute);
      }
      expect(setCookie).not.toMatch(/Max-Age|Expires|Domain/i);
    });

    it.each([
      ['absent', {}],
      ['same-site', { 'sec-fetch-site': 'same-site' }],
      ['cross-site', { 'sec-fetch-site': 'cross-site' }],
      ['none', { 'sec-fetch-site': 'none' }],
    ])('refusé (403) si Sec-Fetch-Site est %s, sans cookie', async (_label, headers) => {
      const response = await preSession(headers);
      expect(response.statusCode).toBe(403);
      expect(response.json()).toEqual(errorBody(403));
      expect(response.headers['set-cookie']).toBeUndefined();
    });

    it('route publique : admise avec les trois contrôles', async () => {
      const token = generateSessionToken();
      const response = await post('login', {
        ...sameOrigin,
        cookie: `${PRE_SESSION_COOKIE_NAMES[audience]}=${token}`,
        'x-csrf-token': derivePreSessionCsrfToken(token),
      });
      expect(response.statusCode).toBe(204);
    });

    it('route publique : refusée sans jeton, avec celui d’un autre cookie, d’une session ou de l’autre hôte', async () => {
      const token = generateSessionToken();
      const cookie = `${PRE_SESSION_COOKIE_NAMES[audience]}=${token}`;
      const csrf = derivePreSessionCsrfToken(token);
      const refused: Record<string, string>[] = [
        { ...sameOrigin, cookie },
        { ...sameOrigin, 'x-csrf-token': csrf },
        {
          ...sameOrigin,
          cookie,
          'x-csrf-token': derivePreSessionCsrfToken(generateSessionToken()),
        },
        { ...sameOrigin, cookie, 'x-csrf-token': deriveCsrfToken(token) },
        { ...sameOrigin, cookie, 'x-csrf-token': token },
        {
          ...sameOrigin,
          cookie: `${PRE_SESSION_COOKIE_NAMES[other]}=${token}`,
          'x-csrf-token': csrf,
        },
        {
          ...sameOrigin,
          cookie: `${PRE_SESSION_COOKIE_NAMES[audience]}=court`,
          'x-csrf-token': derivePreSessionCsrfToken('court'),
        },
        { ...sameOrigin, cookie, 'x-csrf-token': csrf, origin: ORIGINS[other] },
        { ...sameOrigin, cookie, 'x-csrf-token': csrf, 'sec-fetch-site': 'same-site' },
      ];
      for (const headers of refused) {
        const response = await post('login', headers);
        expect(response.statusCode).toBe(403);
        expect(response.json()).toEqual(errorBody(403));
      }
    });

    it('le jeton d’une session ouverte ne vaut pas sur une route publique', async () => {
      const { token } = await createSession(infra, audience);
      expect((await post('login', writeHeaders(audience, token))).statusCode).toBe(403);
    });

    it('route publique d’écriture sans @PreSession() : toujours refusée', async () => {
      const token = generateSessionToken();
      const response = await post('undeclared', {
        ...sameOrigin,
        cookie: `${PRE_SESSION_COOKIE_NAMES[audience]}=${token}`,
        'x-csrf-token': derivePreSessionCsrfToken(token),
      });
      expect(response.statusCode).toBe(403);
    });
  });

  describe('étapes de route', () => {
    it.each(['MFA_REQUIRED', 'MFA_ENROLL'] as const)(
      'session %s sur une route complète : 401 générique, sans journal ni cookie',
      async (stage) => {
        const { token } = await open(stage);
        const response = await app.inject({
          method: 'GET',
          url: `${PREFIXES[audience]}/session`,
          headers: readHeaders(audience, token),
        });
        expect(response.statusCode).toBe(401);
        expect(response.json()).toEqual(errorBody(401));
        expect(response.headers['set-cookie']).toBeUndefined();
        expect(infra.journalEvents.events).toEqual([]);
        // La session en attente reste utilisable sur ses propres routes.
        expect((await infra.store.validate(token, audience)).status).toBe('valid');
      },
    );

    it('une route n’admet que les étapes qu’elle déclare', async () => {
      const [required, enroll, complete] = [
        await open('MFA_REQUIRED'),
        await open('MFA_ENROLL'),
        await open('AUTHENTICATED'),
      ];
      const status = async (path: string, token: string) =>
        (await post(path, writeHeaders(audience, token))).statusCode;
      expect(await status('mfa', required.token)).toBe(204);
      expect(await status('mfa', enroll.token)).toBe(401);
      expect(await status('mfa', complete.token)).toBe(401);
      expect(await status('enrollment', required.token)).toBe(401);
      expect(await status('enrollment', enroll.token)).toBe(204);
      expect(await status('enrollment', complete.token)).toBe(204);
    });

    it('une session en attente peut être abandonnée, sans événement de déconnexion', async () => {
      const { token } = await open('MFA_REQUIRED');
      const response = await app.inject({
        method: 'POST',
        url: `${PREFIXES[audience]}/session/logout`,
        headers: writeHeaders(audience, token),
      });
      expect(response.statusCode).toBe(204);
      expect(String(response.headers['set-cookie'])).toContain('Expires=Thu, 01 Jan 1970');
      expect(await infra.store.validate(token, audience)).toEqual({ status: 'absent' });
      expect(infra.journalEvents.events).toEqual([]);
    });
  });

  describe('ré-authentification récente', () => {
    it('admise jusqu’à 5 minutes, refusée à 5 minutes pile (403 REAUTH_REQUIRED)', async () => {
      const { token } = await open('AUTHENTICATED');
      infra.clock.advance(5 * 60_000 - 1);
      expect((await post('sensitive', writeHeaders(audience, token))).statusCode).toBe(204);
      infra.clock.advance(1);
      const refused = await post('sensitive', writeHeaders(audience, token));
      expect(refused.statusCode).toBe(403);
      expect(refused.headers).toMatchObject(SECURITY_HEADERS);
      expect(reauthRequiredResponseSchema.parse(refused.json())).toEqual({
        statusCode: 403,
        error: 'Forbidden',
        message: 'Ré-authentification requise',
        code: 'REAUTH_REQUIRED',
      });
      const rotated = await infra.store.rotate(token, audience, { reauthenticated: true });
      const headers = writeHeaders(audience, rotated?.token ?? '');
      expect((await post('sensitive', headers)).statusCode).toBe(204);
    });

    it('passe après la garde CSRF : sans jeton, le refus ne révèle rien', async () => {
      const { token } = await open('AUTHENTICATED');
      infra.clock.advance(10 * 60_000);
      const response = await post('sensitive', readHeaders(audience, token));
      expect(response.json()).toEqual(errorBody(403));
    });

    it('ne s’applique pas à une session en attente admise par la route', async () => {
      const { token } = await open('MFA_ENROLL');
      infra.clock.advance(6 * 60_000);
      expect((await post('enrollment', writeHeaders(audience, token))).statusCode).toBe(204);
    });

    it('route publique déclarée par erreur : refusée', async () => {
      const response = await app.inject({
        method: 'GET',
        url: `${base}/misdeclared`,
        headers: { host: HOSTS[audience] },
      });
      expect(response.statusCode).toBe(401);
    });

    it('la session courante rend l’échéance de la ré-authentification', async () => {
      const { token, record } = await open('AUTHENTICATED');
      const response = await app.inject({
        method: 'GET',
        url: `${PREFIXES[audience]}/session`,
        headers: readHeaders(audience, token),
      });
      expect(response.json()).toMatchObject({
        recentAuthUntil: new Date(record.authenticatedAt + 5 * 60_000).toISOString(),
      });
    });
  });
});
