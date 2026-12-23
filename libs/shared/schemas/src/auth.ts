// Schémas des routes d'authentification (ADR-0024), partagés par l'API et les formulaires Angular.
// Corps stricts (champ inconnu refusé), formats et bornes explicites. Les règles du mot de passe
// choisi sont dans password-policy.ts (422 et motifs) ; ici, seule la borne du champ reçu.
import { z } from 'zod';
import { emailSchema } from './common.js';
import {
  PASSWORD_FIELD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  PASSWORD_POLICY_REASONS,
} from './password-policy.js';
import { MAX_SESSIONS, csrfTokenSchema } from './session.js';

/** Étapes d'une session : second facteur attendu, à enrôler, ou authentification complète. */
export const AUTH_STAGES = ['MFA_REQUIRED', 'MFA_ENROLL', 'AUTHENTICATED'] as const;
export const authStageSchema = z.enum(AUTH_STAGES);
export type AuthStage = z.infer<typeof authStageSchema>;

/** Codes de secours remis d'un coup. */
export const RECOVERY_CODE_COUNT = 10;
/** Saisie d'un code de secours ou d'enrôlement, espaces et tirets compris, avant normalisation. */
export const CROCKFORD_INPUT_MAX_LENGTH = 36;

const isoDate = z.iso.datetime({ offset: false });

/** Mot de passe reçu : borne du champ seulement (la politique et les octets sont dans l'API). */
const passwordField = z.string().min(1).max(PASSWORD_FIELD_MAX_LENGTH);

/** Code TOTP : 6 chiffres ASCII. */
export const totpCodeSchema = z.string().regex(/^[0-9]{6}$/);

/**
 * Forme canonique d'un code en base32 de Crockford : espaces et tirets retirés, majuscules, `O` lu
 * `0`, `I` et `L` lus `1`.
 */
export function normalizeCrockfordCode(input: string): string {
  return input.replace(/[\s-]/g, '').toUpperCase().replace(/O/g, '0').replace(/[IL]/g, '1');
}

/** Code de secours ou d'enrôlement (120 bits, 24 caractères), normalisé par le schéma. */
export const crockfordCodeSchema = z
  .string()
  .max(CROCKFORD_INPUT_MAX_LENGTH)
  .transform(normalizeCrockfordCode)
  .pipe(z.string().regex(/^[0-9A-HJKMNP-TV-Z]{24}$/));

/** Code de secours tel qu'affiché : six groupes de quatre. */
const displayedCrockfordCode = z
  .string()
  .regex(/^[0-9A-HJKMNP-TV-Z]{4}(?:-[0-9A-HJKMNP-TV-Z]{4}){5}$/);

/** Ticket d'enrôlement chiffré : 57 octets en base64url. */
export const enrollmentTicketSchema = z.string().regex(/^[A-Za-z0-9_-]{76}$/);

/** Jeton d'un lien d'activation : 256 bits en base64url. */
export const activationTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

/** Preuve du facteur en place dans la requête même (ASVS 7.5.3) : code TOTP ou code de secours. */
const factorProof = {
  currentCode: totpCodeSchema.optional(),
  recoveryCode: crockfordCodeSchema.optional(),
};

function given(...values: readonly unknown[]): number {
  return values.filter((value) => value !== undefined).length;
}

// Corps des requêtes ------------------------------------------------------------------------------

/** `POST …/auth/login`. */
export const loginRequestSchema = z.strictObject({ email: emailSchema, password: passwordField });
export type LoginRequest = z.infer<typeof loginRequestSchema>;

/** `POST …/auth/mfa/verify`. */
export const mfaVerifyRequestSchema = z.strictObject({ code: totpCodeSchema });
export type MfaVerifyRequest = z.infer<typeof mfaVerifyRequestSchema>;

/** `POST …/auth/mfa/recovery`. */
export const mfaRecoveryRequestSchema = z.strictObject({ code: crockfordCodeSchema });
export type MfaRecoveryRequest = z.infer<typeof mfaRecoveryRequestSchema>;

/** `POST …/auth/mfa/enrollment/confirm` : au plus une preuve de l'ancien facteur. */
export const enrollmentConfirmRequestSchema = z
  .strictObject({
    ticket: enrollmentTicketSchema,
    code: totpCodeSchema,
    enrollmentCode: crockfordCodeSchema.optional(),
    ...factorProof,
  })
  .refine((body) => given(body.currentCode, body.recoveryCode) <= 1);
export type EnrollmentConfirmRequest = z.infer<typeof enrollmentConfirmRequestSchema>;

/** Retrait du TOTP (client) et régénération des codes de secours : exactement une preuve. */
export const factorProofRequestSchema = z
  .strictObject(factorProof)
  .refine((body) => given(body.currentCode, body.recoveryCode) === 1);
export type FactorProofRequest = z.infer<typeof factorProofRequestSchema>;

/** `POST …/auth/reauth` : un seul des deux codes (son absence ne se juge que selon le compte). */
export const reauthRequestSchema = z
  .strictObject({
    password: passwordField,
    totpCode: totpCodeSchema.optional(),
    recoveryCode: crockfordCodeSchema.optional(),
  })
  .refine((body) => given(body.totpCode, body.recoveryCode) <= 1);
export type ReauthRequest = z.infer<typeof reauthRequestSchema>;

/** `POST …/auth/password`. */
export const passwordChangeRequestSchema = z.strictObject({
  currentPassword: passwordField,
  newPassword: passwordField,
});
export type PasswordChangeRequest = z.infer<typeof passwordChangeRequestSchema>;

/** `POST …/auth/activation/inspect`. */
export const activationInspectRequestSchema = z.strictObject({ token: activationTokenSchema });
export type ActivationInspectRequest = z.infer<typeof activationInspectRequestSchema>;

/** `POST …/auth/activation`. */
export const activationRequestSchema = z.strictObject({
  token: activationTokenSchema,
  password: passwordField,
  enrollmentCode: crockfordCodeSchema.optional(),
});
export type ActivationRequest = z.infer<typeof activationRequestSchema>;

// Réponses ----------------------------------------------------------------------------------------

/** `GET …/auth/pre-session` : jeton CSRF des routes publiques de connexion et d'activation. */
export const preSessionResponseSchema = z.strictObject({ csrfToken: csrfTokenSchema });
export type PreSessionResponse = z.infer<typeof preSessionResponseSchema>;

/** Connexion, second facteur, activation : étape suivante et jeton CSRF de la nouvelle session. */
export const authStepResponseSchema = z.strictObject({
  stage: authStageSchema,
  csrfToken: csrfTokenSchema,
});
export type AuthStepResponse = z.infer<typeof authStepResponseSchema>;

/** `GET …/auth/status` : session en attente seulement. */
export const authStatusResponseSchema = z.strictObject({
  stage: authStageSchema.exclude(['AUTHENTICATED']),
  csrfToken: csrfTokenSchema,
  expiresAt: isoDate,
  enrollmentCodeRequired: z.boolean(),
});
export type AuthStatusResponse = z.infer<typeof authStatusResponseSchema>;

/** `POST …/auth/mfa/enrollment` : secret montré à l'enrôlement seulement, jamais relu ensuite. */
export const enrollmentStartResponseSchema = z.strictObject({
  otpauthUri: z.string().startsWith('otpauth://totp/').max(1024),
  /** Base32 groupé par 4 caractères, pour la saisie manuelle. */
  secret: z.string().regex(/^[A-Z2-7]{4}(?: [A-Z2-7]{4}){7}$/),
  ticket: enrollmentTicketSchema,
  expiresAt: isoDate,
});
export type EnrollmentStartResponse = z.infer<typeof enrollmentStartResponseSchema>;

const recoveryCodes = z.array(displayedCrockfordCode).length(RECOVERY_CODE_COUNT);

/** `POST …/auth/mfa/enrollment/confirm` : codes de secours montrés une seule fois. */
export const enrollmentConfirmResponseSchema = z.strictObject({
  stage: z.literal('AUTHENTICATED'),
  csrfToken: csrfTokenSchema,
  recoveryCodes,
});
export type EnrollmentConfirmResponse = z.infer<typeof enrollmentConfirmResponseSchema>;

/** `POST …/auth/recovery-codes` : codes montrés une seule fois. */
export const recoveryCodesResponseSchema = z.strictObject({
  csrfToken: csrfTokenSchema,
  recoveryCodes,
});
export type RecoveryCodesResponse = z.infer<typeof recoveryCodesResponseSchema>;

/** `POST …/auth/reauth`. */
export const reauthResponseSchema = z.strictObject({
  csrfToken: csrfTokenSchema,
  recentAuthUntil: isoDate,
});
export type ReauthResponse = z.infer<typeof reauthResponseSchema>;

/** Mot de passe changé, TOTP retiré : jeton CSRF de la session renouvelée. */
export const rotatedSessionResponseSchema = z.strictObject({ csrfToken: csrfTokenSchema });
export type RotatedSessionResponse = z.infer<typeof rotatedSessionResponseSchema>;

/** Sessions fermées au plus par `revoke-others` : les autres sessions complètes et en attente. */
const MAX_REVOKED_SESSIONS = MAX_SESSIONS.CLIENT + 3;

/** `POST …/sessions/revoke-others`. */
export const revokeOthersResponseSchema = z.strictObject({
  revoked: z.number().int().min(0).max(MAX_REVOKED_SESSIONS),
  csrfToken: csrfTokenSchema,
});
export type RevokeOthersResponse = z.infer<typeof revokeOthersResponseSchema>;

/** `POST …/auth/activation/inspect` : de quoi afficher le bon formulaire. */
export const activationInspectResponseSchema = z.strictObject({
  enrollmentCodeRequired: z.boolean(),
  passwordMinLength: z.union([
    z.literal(PASSWORD_MIN_LENGTH.CLIENT),
    z.literal(PASSWORD_MIN_LENGTH.ADMIN),
  ]),
});
export type ActivationInspectResponse = z.infer<typeof activationInspectResponseSchema>;

// Erreurs à `code` --------------------------------------------------------------------------------

/** 403 d'une route sensible sans authentification de moins de 5 minutes : corps fixe. */
export const reauthRequiredResponseSchema = z.strictObject({
  statusCode: z.literal(403),
  error: z.literal('Forbidden'),
  message: z.literal('Ré-authentification requise'),
  code: z.literal('REAUTH_REQUIRED'),
});
export type ReauthRequiredResponse = z.infer<typeof reauthRequiredResponseSchema>;

/** Motifs du 422 : politique du mot de passe, ou code d'enrôlement absent à l'activation. */
export const PASSWORD_REJECTION_REASONS = [
  ...PASSWORD_POLICY_REASONS,
  'enrollment_code_required',
] as const;
export type PasswordRejectionReason = (typeof PASSWORD_REJECTION_REASONS)[number];

/** 422 du mot de passe choisi : motifs sans répétition, jamais le mot de passe. */
export const passwordRejectedResponseSchema = z.strictObject({
  statusCode: z.literal(422),
  error: z.literal('Unprocessable Entity'),
  message: z.literal('Mot de passe refusé'),
  code: z.literal('PASSWORD_POLICY'),
  reasons: z
    .array(z.enum(PASSWORD_REJECTION_REASONS))
    .min(1)
    .max(PASSWORD_REJECTION_REASONS.length)
    .refine((reasons) => new Set(reasons).size === reasons.length),
});
export type PasswordRejectedResponse = z.infer<typeof passwordRejectedResponseSchema>;
