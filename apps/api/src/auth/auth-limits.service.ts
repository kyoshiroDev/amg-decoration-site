// Limiteurs à fenêtre fixe des routes d'authentification (ADR-0024, section 4) : toute requête est
// comptée, sans dépendre de l'existence du compte. Dépassement : 429 + `Retry-After`, `RATE_LIMITED`
// une fois par clé et par 10 minutes. Compteur indisponible : 503.
import { Injectable, type OnModuleInit } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { FastifyRequest } from 'fastify';
import { tooManyRequests } from '../http/api-error.js';
import {
  AUTH_IPV6_PREFIX,
  AUTH_RATE_LIMITS,
  createKeyedLimiter,
  ipKey,
  ipv6NetKey,
  type KeyedLimiter,
} from '../http/rate-limit.js';
import { SessionStoreUnavailableError, type SessionAudience } from '../session/session.types.js';
import { AuthJournal, type Subject } from './auth-journal.service.js';

type LimiterName = keyof typeof AUTH_RATE_LIMITS;
type FastifyServer = ReturnType<
  ReturnType<NestFastifyApplication['getHttpAdapter']>['getInstance']
>;

/** Limiteurs de chaque famille de routes. */
const FAMILIES = Object.freeze({
  login: { ip: 'loginIp', net: 'loginNet' },
  mfa: { ip: 'mfaIp', net: null },
  activation: { ip: 'activationIp', net: 'activationNet' },
} as const);
export type LimitedFamily = keyof typeof FAMILIES;

@Injectable()
export class AuthLimits implements OnModuleInit {
  readonly #limiters = new Map<LimiterName, KeyedLimiter>();

  constructor(
    private readonly adapterHost: HttpAdapterHost,
    private readonly journal: AuthJournal,
  ) {}

  /** Après l'enregistrement de @fastify/rate-limit (createApp), avant la première requête. */
  onModuleInit(): void {
    const fastify = this.adapterHost.httpAdapter.getInstance<FastifyServer>();
    for (const name of Object.keys(AUTH_RATE_LIMITS) as LimiterName[]) {
      this.#limiters.set(name, createKeyedLimiter(fastify, AUTH_RATE_LIMITS[name]));
    }
  }

  /** Compte la requête ; lève 429 au-delà de la limite de l'IP (/32, /56) ou du réseau (/48). */
  async check(
    request: FastifyRequest,
    audience: SessionAudience,
    family: LimitedFamily,
  ): Promise<void> {
    const { ip, net } = FAMILIES[family];
    await this.#count(request, audience, ip, ipKey(request, AUTH_IPV6_PREFIX));
    const netKey = net === null ? null : ipv6NetKey(request);
    if (net !== null && netKey !== null) await this.#count(request, audience, net, netKey);
  }

  /**
   * Connexion réussie (après le bon mot de passe) : 30 par heure et par compte, comptées à part
   * depuis un appareil connu (témoin retenu).
   */
  async checkSuccess(
    request: FastifyRequest,
    subject: Subject,
    knownDevice: boolean,
  ): Promise<void> {
    const { audience, userId } = subject;
    const key = `${audience}:${userId}`;
    const limiter = knownDevice ? 'loginSuccessDevice' : 'loginSuccess';
    const retryAfterMs = await this.#consume(request, limiter, key);
    if (retryAfterMs === null) return;
    await this.journal.recordOnce(`${limiter}:${key}`, request, subject, {
      type: 'RATE_LIMITED',
      details: { audience, limiter: 'login-success' },
    });
    throw tooManyRequests(retryAfterMs);
  }

  async #count(
    request: FastifyRequest,
    audience: SessionAudience,
    name: Exclude<LimiterName, 'loginSuccess' | 'loginSuccessDevice'>,
    key: string,
  ): Promise<void> {
    const retryAfterMs = await this.#consume(request, name, key);
    if (retryAfterMs === null) return;
    const limiter = AUTH_RATE_LIMITS[name].name;
    await this.journal.recordAnonymousOnce(`${limiter}:${key}`, request, null, false, {
      type: 'RATE_LIMITED',
      details: { audience, limiter },
    });
    throw tooManyRequests(retryAfterMs);
  }

  /** `null` : admise ; sinon, attente en millisecondes. */
  async #consume(request: FastifyRequest, name: LimiterName, key: string): Promise<number | null> {
    const limiter = this.#limiters.get(name);
    if (limiter === undefined) throw new SessionStoreUnavailableError();
    let result: Awaited<ReturnType<KeyedLimiter>>;
    try {
      result = await limiter(request, key);
    } catch (error: unknown) {
      throw new SessionStoreUnavailableError({ cause: error });
    }
    return result.status === 'allowed' ? null : result.retryAfterSeconds * 1_000;
  }
}
