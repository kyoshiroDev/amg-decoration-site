// Schémas des routes d'authentification (ADR-0024), partagés par l'API et les formulaires Angular.
import { z } from 'zod';
import { csrfTokenSchema } from './session.js';

/** `GET …/auth/pre-session` : jeton CSRF des routes publiques de connexion et d'activation. */
export const preSessionResponseSchema = z.strictObject({ csrfToken: csrfTokenSchema });
export type PreSessionResponse = z.infer<typeof preSessionResponseSchema>;

/** 403 d'une route sensible sans authentification de moins de 5 minutes : corps fixe. */
export const reauthRequiredResponseSchema = z.strictObject({
  statusCode: z.literal(403),
  error: z.literal('Forbidden'),
  message: z.literal('Ré-authentification requise'),
  code: z.literal('REAUTH_REQUIRED'),
});
export type ReauthRequiredResponse = z.infer<typeof reauthRequiredResponseSchema>;
