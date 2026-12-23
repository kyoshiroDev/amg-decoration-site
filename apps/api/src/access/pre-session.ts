// Jeton pré-session (ADR-0024, section 5) : avant toute session, un cookie `__Host-` aléatoire de
// 256 bits dont le jeton CSRF des routes publiques (`@PreSession()`) est dérivé. Rien n'est stocké :
// le préfixe `__Host-` empêche un hôte voisin de poser ce cookie. Il est effacé à la création d'une
// session et n'en devient jamais le jeton (aucune fixation).
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { SessionAudience } from '@amg/shared-schemas';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { generateSessionToken, isSessionToken } from '../session/session-token.js';
import { SESSION_COOKIE_OPTIONS } from './session-cookies.js';

export const PRE_SESSION_COOKIE_NAMES: Readonly<Record<SessionAudience, string>> = Object.freeze({
  ADMIN: '__Host-amg_admin_pre',
  CLIENT: '__Host-amg_client_pre',
});

/** Étiquette de dérivation, distincte de celle des sessions : un jeton ne sert jamais aux deux. */
const PRE_SESSION_CSRF_LABEL = 'amg-csrf-pre-v1';

export function derivePreSessionCsrfToken(token: string): string {
  return createHmac('sha256', Buffer.from(token, 'base64url'))
    .update(PRE_SESSION_CSRF_LABEL)
    .digest('base64url');
}

/** Pose un cookie pré-session neuf et rend le jeton CSRF qui en dérive. */
export function issuePreSession(reply: FastifyReply, audience: SessionAudience): string {
  const token = generateSessionToken();
  void reply.setCookie(PRE_SESSION_COOKIE_NAMES[audience], token, { ...SESSION_COOKIE_OPTIONS });
  return derivePreSessionCsrfToken(token);
}

/** Efface le cookie pré-session (création d'une session). */
export function clearPreSessionCookie(reply: FastifyReply, audience: SessionAudience): void {
  void reply.clearCookie(PRE_SESSION_COOKIE_NAMES[audience], { ...SESSION_COOKIE_OPTIONS });
}

/** Jeton CSRF reçu = celui du cookie pré-session de l'hôte, comparé en temps constant. */
export function preSessionCsrfMatches(
  request: FastifyRequest,
  audience: SessionAudience,
  received: unknown,
): boolean {
  const token = request.cookies[PRE_SESSION_COOKIE_NAMES[audience]];
  if (!isSessionToken(token) || typeof received !== 'string') return false;
  const expected = Buffer.from(derivePreSessionCsrfToken(token), 'utf8');
  const actual = Buffer.from(received, 'utf8');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
