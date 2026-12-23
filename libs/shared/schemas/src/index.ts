// Point d'entrée unique de @amg/shared-schemas (exports du package.json → dist/index.js).
export {
  preSessionResponseSchema,
  reauthRequiredResponseSchema,
  type PreSessionResponse,
  type ReauthRequiredResponse,
} from './auth.js';
export { EMAIL_MAX_LENGTH, emailSchema, uuidSchema } from './common.js';
export { healthResponseSchema, type HealthResponse } from './health.js';
export {
  PASSWORD_CONTEXT_WORDS,
  PASSWORD_FIELD_MAX_LENGTH,
  PASSWORD_INPUT_MAX_BYTES,
  PASSWORD_MAX_BYTES,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  PASSWORD_POLICY_REASONS,
  codePointLength,
  normalizePassword,
  passwordPolicyReasons,
  reduceToLetters,
  utf8Length,
  type PasswordAudience,
  type PasswordPolicyContext,
  type PasswordPolicyReason,
} from './password-policy.js';
export {
  MAX_SESSIONS,
  SESSION_AUDIENCES,
  adminSessionListResponseSchema,
  adminSessionSummarySchema,
  clientSessionListResponseSchema,
  clientSessionSummarySchema,
  csrfTokenSchema,
  currentSessionResponseSchema,
  errorResponseSchema,
  sessionAudienceSchema,
  sessionIdSchema,
  sessionParamsSchema,
  type AdminSessionListResponse,
  type AdminSessionSummary,
  type ClientSessionListResponse,
  type ClientSessionSummary,
  type CurrentSessionResponse,
  type ErrorResponse,
  type SessionAudience,
  type SessionParams,
} from './session.js';
