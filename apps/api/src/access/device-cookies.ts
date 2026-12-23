// Cookies du témoin d'appareil (ADR-0024, section 4) : un par hôte, mêmes attributs que le cookie de
// session (`__Host-`, Secure, HttpOnly, SameSite=Strict), 90 jours. Le témoin ne dispense d'aucun
// facteur et ne prolonge aucune session : il donne au titulaire, sur un navigateur où il s'est déjà
// connecté, des compteurs d'échecs propres. Strictement nécessaire à la sécurité (CONFORMITE.md).
import type { SessionAudience } from '@amg/shared-schemas';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { DEVICE_TTL_MS } from '../session/session.types.js';
import { SESSION_COOKIE_OPTIONS } from './session-cookies.js';

export const DEVICE_COOKIE_NAMES: Readonly<Record<SessionAudience, string>> = Object.freeze({
  ADMIN: '__Host-amg_admin_dev',
  CLIENT: '__Host-amg_client_dev',
});

export function setDeviceCookie(
  reply: FastifyReply,
  audience: SessionAudience,
  token: string,
): void {
  void reply.setCookie(DEVICE_COOKIE_NAMES[audience], token, {
    ...SESSION_COOKIE_OPTIONS,
    maxAge: DEVICE_TTL_MS / 1_000,
  });
}

/** Valeur brute du cookie, dont le format est vérifié par le magasin avant tout hachage. */
export function deviceCookie(request: FastifyRequest, audience: SessionAudience): string | null {
  return request.cookies[DEVICE_COOKIE_NAMES[audience]] ?? null;
}
