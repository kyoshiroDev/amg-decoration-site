// Réserve du journal propre à l'admin, sur l'application réelle (ADR-0024, section 9) : plafonds
// globaux épuisés par des adresses inconnues, un échec qui vise l'admin est encore écrit, après la
// réponse ; une erreur de cette écriture différée est absorbée.
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Body, Controller, HttpCode, Module, Post, Req } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { FastifyRequest } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { PreSession, Public } from '../../src/access/access.decorators.js';
import { AppModule } from '../../src/app.module.js';
import { SecurityJournal } from '../../src/journal/security-journal.service.js';
import {
  memoryInfrastructure,
  type MemoryInfrastructure,
} from '../support/memory-infrastructure.js';
import { loadTestConfig } from '../support/test-config.js';
import { createTestApp } from './app.js';
import { ADMIN_SAME_ORIGIN } from './test-routes.module.js';

const ADMIN_ID = randomUUID();
const bodySchema = z.strictObject({
  target: z.enum(['admin', 'unknown']),
  locked: z.enum(['password', 'totp']).optional(),
});

@Controller('admin/test-journal')
@Public()
@PreSession()
class JournalTestController {
  constructor(private readonly journal: SecurityJournal) {}

  @Post('fail')
  @HttpCode(200)
  async fail(
    @Req() request: FastifyRequest,
    @Body({ schema: bodySchema }) body: z.output<typeof bodySchema>,
  ) {
    const admin = body.target === 'admin';
    const common = { userId: admin ? ADMIN_ID : null, actorId: null, ip: null, device: null };
    const outcome = await this.journal.recordAnonymous(
      request,
      body.locked === undefined
        ? {
            type: 'LOGIN_FAILED',
            ...common,
            details: { audience: 'ADMIN', reason: 'wrong-password', knownDevice: false },
          }
        : {
            type: 'ACCOUNT_LOCKED',
            ...common,
            details: {
              audience: 'ADMIN',
              factor: body.locked,
              scope: 'account',
              attempts: 5,
              lockSeconds: 60,
            },
          },
      admin,
    );
    return { outcome };
  }
}

@Module({ imports: [AppModule], controllers: [JournalTestController] })
class JournalTestModule {}

let app: NestFastifyApplication;
let infra: MemoryInfrastructure;

beforeEach(async () => {
  infra = memoryInfrastructure();
  app = await createTestApp(JournalTestModule, loadTestConfig(), infra);
});

afterEach(async () => {
  await app.close();
});

const fail = (body: z.input<typeof bodySchema>) =>
  app.inject({
    method: 'POST',
    url: '/api/admin/test-journal/fail',
    headers: ADMIN_SAME_ORIGIN,
    payload: body,
  });
const settled = () => new Promise((resolve) => setImmediate(resolve));
const aboutAdmin = () => infra.journalEvents.events.filter(({ userId }) => userId === ADMIN_ID);

/** Épuise le plafond de la minute avec des adresses inconnues. */
async function flood(locked?: 'password' | 'totp'): Promise<void> {
  for (let i = 0; i < 60; i += 1) {
    await fail({ target: 'unknown', ...(locked === undefined ? {} : { locked }) });
  }
}

describe('réserve admin du chemin non authentifié', () => {
  it('même réponse et même décision pour l’admin et une adresse inconnue, puis écriture différée', async () => {
    await flood();
    const unknown = await fail({ target: 'unknown' });
    const admin = await fail({ target: 'admin' });
    expect(unknown.json()).toEqual({ outcome: 'suppressed' });
    expect(admin.json()).toEqual(unknown.json());
    await settled();
    expect(aboutAdmin()).toHaveLength(1);
  });

  it('couvre le blocage du mot de passe, pas celui d’un code (chemin authentifié)', async () => {
    await flood('password');
    await flood('totp');
    await fail({ target: 'admin', locked: 'password' });
    await fail({ target: 'admin', locked: 'totp' });
    await settled();
    expect(aboutAdmin()).toMatchObject([
      { type: 'ACCOUNT_LOCKED', details: { factor: 'password' } },
    ]);
  });

  it('écrit une seule fois un événement admis par les plafonds globaux', async () => {
    await fail({ target: 'admin' });
    await settled();
    expect(aboutAdmin()).toHaveLength(1);
  });

  it('une panne après la réponse est absorbée', async () => {
    await flood();
    vi.spyOn(infra.journalBudget, 'admitAdminReserve').mockRejectedValue(
      new Error('Redis en panne'),
    );
    expect((await fail({ target: 'admin' })).statusCode).toBe(200);
    await settled();
    expect(aboutAdmin()).toEqual([]);
    expect((await fail({ target: 'unknown' })).statusCode).toBe(200);
  });
});
