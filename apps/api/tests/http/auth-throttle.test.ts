// Réservation des tentatives et alerte de blocage sur l'application réelle (ADR-0024, section 4) :
// groupage IPv6, titulaire admis depuis son appareil malgré une IPv4 partagée bloquée, alerte décidée
// après la réponse, une fois par heure, erreurs absorbées, cookie du témoin.
import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import { Controller, HttpCode, Module, Post, Req, Res } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PreSession, Public } from '../../src/access/access.decorators.js';
import { deviceCookie, setDeviceCookie } from '../../src/access/device-cookies.js';
import { AppModule } from '../../src/app.module.js';
import { AuthThrottle } from '../../src/auth/throttle/auth-throttle.service.js';
import { AUTH_IPV6_PREFIX, ipKey, ipv6NetKey } from '../../src/http/rate-limit.js';
import {
  memoryInfrastructure,
  type MemoryInfrastructure,
} from '../support/memory-infrastructure.js';
import { loadTestConfig } from '../support/test-config.js';
import { createTestApp } from './app.js';
import { ADMIN_PRE_SESSION_COOKIE, ADMIN_SAME_ORIGIN } from './test-routes.module.js';

const USER = randomUUID();
const ACCOUNT = randomBytes(32).toString('hex');
let infra: MemoryInfrastructure;
let app: NestFastifyApplication;
/** Alertes déjà décidées au moment où le contrôleur rend sa réponse. */
let claimedBeforeResponse = false;

@Controller('admin/test-throttle')
@Public()
@PreSession()
class ThrottleTestController {
  constructor(private readonly throttle: AuthThrottle) {}

  /** Tentative ratée : réservation, puis alerte si elle entre dans un blocage. */
  @Post('attempt')
  @HttpCode(200)
  async attempt(@Req() request: FastifyRequest) {
    const witness = await infra.throttle.read(deviceCookie(request, 'ADMIN'), 'ADMIN');
    const reservation = await this.throttle.password(request, 'ADMIN', ACCOUNT, witness);
    if (reservation.status === 'locked') {
      return { status: 'locked', scope: reservation.scope };
    }
    if (reservation.locked.length > 0) this.throttle.alertLocked(request, 'ADMIN', USER);
    claimedBeforeResponse ||= claim.mock.calls.length > 0;
    return { status: 'admitted', scope: reservation.counters[0]?.scope };
  }

  @Post('device')
  @HttpCode(204)
  async device(@Res({ passthrough: true }) reply: FastifyReply): Promise<void> {
    const token = await infra.throttle.issue({ userId: USER, audience: 'ADMIN', generation: 0 });
    if (token !== null) setDeviceCookie(reply, 'ADMIN', token);
  }

  @Post('groups')
  @HttpCode(200)
  groups(@Req() request: FastifyRequest) {
    return { ip: ipKey(request, AUTH_IPV6_PREFIX), net: ipv6NetKey(request) };
  }
}

@Module({ imports: [AppModule], controllers: [ThrottleTestController] })
class ThrottleTestModule {}

let claim: ReturnType<typeof spyOnClaim>;
const spyOnClaim = () => vi.spyOn(infra.throttle, 'claimLockAlert');

beforeEach(async () => {
  infra = memoryInfrastructure();
  claim = spyOnClaim();
  claimedBeforeResponse = false;
  app = await createTestApp(ThrottleTestModule, loadTestConfig(), infra);
});

afterEach(async () => {
  await app.close();
});

const post = (path: string, options: { cookie?: string; remoteAddress?: string } = {}) =>
  app.inject({
    method: 'POST',
    url: `/api/admin/test-throttle/${path}`,
    remoteAddress: options.remoteAddress ?? '203.0.113.7',
    headers: {
      ...ADMIN_SAME_ORIGIN,
      ...(options.cookie === undefined
        ? {}
        : { cookie: `${ADMIN_PRE_SESSION_COOKIE}; ${options.cookie}` }),
    },
  });

/** Laisse passer le travail différé après la réponse. */
const settled = () => new Promise((resolve) => setImmediate(resolve));

describe('réservation des tentatives', () => {
  it('compte et IPv4 partagée bloqués : le titulaire est admis depuis son appareil', async () => {
    const issued = await post('device');
    const setCookie = String(issued.headers['set-cookie']);
    expect(setCookie).toMatch(/^__Host-amg_admin_dev=[A-Za-z0-9_-]{43}; /);
    for (const attribute of [
      'Max-Age=7776000',
      'Path=/',
      'HttpOnly',
      'Secure',
      'SameSite=Strict',
    ]) {
      expect(setCookie).toContain(attribute);
    }
    const cookie = setCookie.slice(0, setCookie.indexOf(';'));
    for (let i = 0; i < 5; i += 1) await post('attempt');
    expect((await post('attempt')).json()).toEqual({ status: 'locked', scope: 'account' });
    expect((await post('attempt', { cookie })).json()).toEqual({
      status: 'admitted',
      scope: 'device',
    });
  });

  it('un témoin d’une génération périmée ne contourne plus rien', async () => {
    const setCookie = String((await post('device')).headers['set-cookie']);
    const cookie = setCookie.slice(0, setCookie.indexOf(';'));
    for (let i = 0; i < 5; i += 1) await post('attempt');
    // Témoin supprimé entre sa lecture et la réservation : reprise sur les compteurs du compte.
    const read = infra.throttle.read.bind(infra.throttle);
    vi.spyOn(infra.throttle, 'read').mockImplementation(async (token, audience) => {
      const witness = await read(token, audience);
      if (witness !== null) await infra.throttle.drop(witness, audience);
      return witness;
    });
    expect((await post('attempt', { cookie })).json()).toEqual({
      status: 'locked',
      scope: 'account',
    });
  });

  it('groupe les IPv6 par /56 et par /48, garde l’IPv4 entière', async () => {
    const groups = async (remoteAddress: string): Promise<unknown> =>
      (await post('groups', { remoteAddress })).json();
    expect(await groups('2001:db8:1:2345::1')).toEqual({
      ip: '2001:db8:1:2300::',
      net: '2001:db8:1::',
    });
    expect(await groups('203.0.113.7')).toEqual({ ip: '203.0.113.7', net: null });
  });
});

describe('alerte de blocage', () => {
  it('décidée après la réponse, une fois par compte et par heure', async () => {
    for (let i = 0; i < 4; i += 1) await post('attempt');
    await settled();
    expect(claim).not.toHaveBeenCalled();
    await post('attempt');
    await settled();
    expect(claimedBeforeResponse).toBe(false);
    expect(claim).toHaveBeenCalledExactlyOnceWith(USER, 'ADMIN');
    await expect(claim.mock.results[0]?.value).resolves.toBe(true);
    infra.clock.advance(60_000);
    await post('attempt');
    await settled();
    expect(claim).toHaveBeenCalledTimes(2);
    await expect(claim.mock.results[1]?.value).resolves.toBe(false);
  });

  it('une erreur après la réponse est absorbée', async () => {
    claim.mockRejectedValue(new Error('Redis en panne'));
    for (let i = 0; i < 4; i += 1) await post('attempt');
    expect((await post('attempt')).statusCode).toBe(200);
    await settled();
    expect(claim).toHaveBeenCalledTimes(1);
    expect((await post('groups')).statusCode).toBe(200);
  });
});
