// File Argon2id pleine (ADR-0024, sections 2 et 4) : 503 générique + `Retry-After: 5`, avant toute
// réservation de tentative et tout calcul ; la file répond de nouveau dès qu'une place est rendue.
import 'reflect-metadata';
import { Controller, HttpCode, Inject, Module, Post } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PreSession, Public } from '../../src/access/access.decorators.js';
import { AppModule } from '../../src/app.module.js';
import {
  ARGON2_CONCURRENCY,
  ARGON2_QUEUE_LENGTH,
  type Argon2Queue,
} from '../../src/auth/password/argon2-queue.js';
import { ARGON2_QUEUE } from '../../src/auth/password/password.module.js';
import { createTestApp } from './app.js';
import { ADMIN_SAME_ORIGIN } from './test-routes.module.js';

let reservedAttempts = 0;

@Controller('admin/test-argon2')
@Public()
@PreSession()
class QueueTestController {
  constructor(@Inject(ARGON2_QUEUE) private readonly queue: Argon2Queue) {}

  /** Même ordre que la connexion : place dans la file, puis réservation de la tentative. */
  @Post()
  @HttpCode(200)
  attempt(): { readonly ok: true } {
    const slot = this.queue.acquire();
    reservedAttempts += 1;
    slot.release();
    return { ok: true };
  }
}

@Module({ imports: [AppModule], controllers: [QueueTestController] })
class QueueTestModule {}

describe('file Argon2id pleine', () => {
  let app: NestFastifyApplication;

  beforeAll(async () => {
    app = await createTestApp(QueueTestModule);
  });

  afterAll(async () => {
    await app.close();
  });

  const post = () =>
    app.inject({ method: 'POST', url: '/api/admin/test-argon2', headers: ADMIN_SAME_ORIGIN });

  it('répond 503 + Retry-After sans réserver de tentative, puis admet dès qu’une place est rendue', async () => {
    const queue = app.get<Argon2Queue>(ARGON2_QUEUE);
    const slots = Array.from({ length: ARGON2_CONCURRENCY + ARGON2_QUEUE_LENGTH }, () =>
      queue.acquire(),
    );
    const refused = await post();
    expect(refused.statusCode).toBe(503);
    expect(refused.headers['retry-after']).toBe('5');
    expect(refused.json()).toEqual({
      statusCode: 503,
      error: 'Service Unavailable',
      message: 'Service momentanément indisponible',
    });
    expect(reservedAttempts).toBe(0);
    slots[0]?.release();
    expect((await post()).statusCode).toBe(200);
    expect(reservedAttempts).toBe(1);
  });
});
