// Limitation de débit (ADR-0023, « Hôtes, gardes et limitation de débit ») : @fastify/rate-limit
// officiel, compteurs dans Redis (espace `amg:<env>:rl:`). Limite globale par IP appliquée par un
// crochet `onRequest` racine : elle vaut aussi pour les 404 (pas d'oracle entre une route qui existe
// et une route inconnue). Aucun en-tête `X-RateLimit-*` ; 429 générique avec `Retry-After`.
// Compteur indisponible (Redis en panne) : 503, jamais de passage sans limite.
//
// Routes d'authentification (ADR-0024, section 4) : `createKeyedLimiter` et les limiteurs de
// `AUTH_RATE_LIMITS`, IPv6 groupées par /56 (allocation résidentielle) et par /48 (entreprise). Ils ne
// dépendent jamais de l'existence du compte.
import { isIPv6 } from 'node:net';
import rateLimit, { normalizeIP } from '@fastify/rate-limit';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Redis } from 'ioredis';
import { clientIp } from './client-info.js';
import { errorBody } from './error-bodies.js';

/** Limite globale : 300 requêtes par minute et par IP (IPv6 regroupées par /64). */
export const GLOBAL_RATE_LIMIT = Object.freeze({ max: 300, timeWindowMs: 60_000 });

/** Routes exemptées : la sonde de santé (locale, sans donnée, ne doit pas dépendre de Redis). */
export const RATE_LIMIT_EXEMPT_ROUTES: readonly string[] = ['/api/health'];

const IPV6_SUBNET = 64;

/** Groupage IPv6 des limiteurs et compteurs d'authentification. */
export const AUTH_IPV6_PREFIX = 56;
export const AUTH_IPV6_NET_PREFIX = 48;

const AUTH_WINDOW_MS = 15 * 60_000;

/** Limiteurs à fenêtre fixe des routes d'authentification (toute requête comptée). */
export const AUTH_RATE_LIMITS = Object.freeze({
  loginIp: { name: 'login-ip', max: 30, timeWindowMs: AUTH_WINDOW_MS },
  loginNet: { name: 'login-net', max: 120, timeWindowMs: AUTH_WINDOW_MS },
  mfaIp: { name: 'mfa-ip', max: 30, timeWindowMs: AUTH_WINDOW_MS },
  activationIp: { name: 'activation-ip', max: 10, timeWindowMs: AUTH_WINDOW_MS },
  activationNet: { name: 'activation-net', max: 40, timeWindowMs: AUTH_WINDOW_MS },
  /** Connexions réussies d'un compte (clé : audience et compte, après le bon mot de passe). */
  loginSuccess: { name: 'login-ok', max: 30, timeWindowMs: 60 * 60_000 },
  /**
   * Mêmes connexions depuis un appareil au témoin valide : compteur distinct, sinon qui a le mot de
   * passe sans le second facteur priverait le titulaire de connexion.
   */
  loginSuccessDevice: { name: 'login-ok-dev', max: 30, timeWindowMs: 60 * 60_000 },
} as const) satisfies Readonly<Record<string, KeyedLimiterSpec>>;

/** Aucun en-tête de compteur, ni avant ni après la limite (sauf `Retry-After` sur le 429). */
const NO_HEADERS = {
  'x-ratelimit-limit': false,
  'x-ratelimit-remaining': false,
  'x-ratelimit-reset': false,
} as const;

export interface RateLimitSetup {
  /** Client Redis ; `null` : mémoire du processus (tests seulement, refusé ailleurs par createApp). */
  readonly redis: Redis | null;
  /** Préfixe des clés de l'environnement (`amg:<env>:`). */
  readonly keyPrefix: string;
}

/** Clé d'IP : IP retenue par le proxy de confiance, IPv6 regroupées par préfixe (/64 par défaut). */
export function ipKey(request: FastifyRequest, ipv6Prefix = IPV6_SUBNET): string {
  const ip = clientIp(request);
  return ip === null ? 'ip-inconnue' : normalizeIP(ip, ipv6Prefix);
}

/** Clé de réseau /48 d'une adresse IPv6 ; `null` pour une IPv4 (limiteurs `*-net`). */
export function ipv6NetKey(request: FastifyRequest): string | null {
  const ip = clientIp(request);
  return ip !== null && isIPv6(ip) ? normalizeIP(ip, AUTH_IPV6_NET_PREFIX) : null;
}

function sendLimited(reply: FastifyReply, retryAfterSeconds: number): FastifyReply {
  return reply
    .code(429)
    .header('retry-after', String(Math.max(1, retryAfterSeconds)))
    .send(errorBody(429));
}

function sendUnavailable(reply: FastifyReply): FastifyReply {
  return reply.code(503).send(errorBody(503));
}

export async function registerRateLimit(
  fastify: FastifyInstance,
  setup: RateLimitSetup,
): Promise<void> {
  await fastify.register(rateLimit, {
    global: false,
    ...(setup.redis === null ? {} : { redis: setup.redis }),
    nameSpace: `${setup.keyPrefix}rl:`,
    skipOnError: false,
    ipv6Subnet: IPV6_SUBNET,
    addHeaders: { ...NO_HEADERS, 'retry-after': false },
    addHeadersOnExceeding: NO_HEADERS,
  });
  const limiter = fastify.createRateLimit({
    max: GLOBAL_RATE_LIMIT.max,
    timeWindow: GLOBAL_RATE_LIMIT.timeWindowMs,
    keyGenerator: (request) => `global:${ipKey(request)}`,
  });
  fastify.addHook('onRequest', async (request, reply) => {
    const route = request.routeOptions.url;
    if (route !== undefined && RATE_LIMIT_EXEMPT_ROUTES.includes(route)) return;
    let result: Awaited<ReturnType<typeof limiter>>;
    try {
      result = await limiter(request);
    } catch {
      return sendUnavailable(reply);
    }
    if (!result.isAllowed && result.isExceeded) return sendLimited(reply, result.ttlInSeconds);
    return undefined;
  });
}

export interface KeyedLimiterSpec {
  /** Nom du limiteur, préfixe de ses clés (`login`, `activation`…). */
  readonly name: string;
  readonly max: number;
  readonly timeWindowMs: number;
}

export type KeyedLimiterResult =
  | { readonly status: 'allowed' }
  | { readonly status: 'limited'; readonly retryAfterSeconds: number };

/** Erreur levée si le compteur est indisponible (à traduire en 503). */
export type KeyedLimiter = (request: FastifyRequest, key: string) => Promise<KeyedLimiterResult>;

/** Limiteur à clé fournie par l'appelant (après lecture du corps), sur le même magasin. */
export function createKeyedLimiter(fastify: FastifyInstance, spec: KeyedLimiterSpec): KeyedLimiter {
  const keys = new WeakMap<FastifyRequest, string>();
  const limiter = fastify.createRateLimit({
    max: spec.max,
    timeWindow: spec.timeWindowMs,
    keyGenerator: (request) => `${spec.name}:${keys.get(request) ?? 'sans-cle'}`,
  });
  return async (request, key) => {
    keys.set(request, key);
    const result = await limiter(request);
    if (result.isAllowed || !result.isExceeded) return { status: 'allowed' };
    return { status: 'limited', retryAfterSeconds: Math.max(1, result.ttlInSeconds) };
  };
}
