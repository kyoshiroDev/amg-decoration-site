import { describe, expect, it } from 'vitest';
import {
  RECOVERY_CODE_COUNT,
  activationInspectRequestSchema,
  activationInspectResponseSchema,
  activationRequestSchema,
  authStatusResponseSchema,
  authStepResponseSchema,
  crockfordCodeSchema,
  enrollmentConfirmRequestSchema,
  enrollmentConfirmResponseSchema,
  enrollmentStartResponseSchema,
  factorProofRequestSchema,
  loginRequestSchema,
  mfaRecoveryRequestSchema,
  mfaVerifyRequestSchema,
  passwordChangeRequestSchema,
  passwordRejectedResponseSchema,
  preSessionResponseSchema,
  reauthRequestSchema,
  reauthRequiredResponseSchema,
  reauthResponseSchema,
  recoveryCodesResponseSchema,
  revokeOthersResponseSchema,
  rotatedSessionResponseSchema,
} from '../src/auth.js';

const CODE = '0123456789ABCDEFGHJKMNPQ';
const DISPLAYED = '0123-4567-89AB-CDEF-GHJK-MNPQ';
const CSRF = 'c'.repeat(43);
const TOKEN = 't'.repeat(43);
const TICKET = 'k'.repeat(76);
const DATE = '2026-11-27T10:00:00.000Z';
const LOGIN = { email: 'claire@exemple.fr', password: 'x' };
const CONFIRM = { ticket: TICKET, code: '000123' };

describe('codes', () => {
  it('normalise un code de secours ou d’enrôlement', () => {
    for (const input of [
      CODE,
      DISPLAYED,
      DISPLAYED.toLowerCase(),
      ` ${DISPLAYED} `,
      'O123 4567 89AB CDEF GHJK MNPQ',
      'oi23-4567-89ab-cdef-ghjk-mnpq',
      'OL23-4567-89AB-CDEF-GHJK-MNPQ',
    ]) {
      expect(crockfordCodeSchema.parse(input)).toBe(CODE);
    }
  });

  it.each([
    '',
    CODE.slice(1),
    `${CODE}0`,
    `U${CODE.slice(1)}`,
    `${CODE.slice(1)}_`,
    `${CODE.slice(1)}é`,
    // Longueur bornée avant normalisation.
    `${CODE}${' '.repeat(13)}`,
    '-'.repeat(100_000),
  ])('refuse un code mal formé', (input) => {
    expect(crockfordCodeSchema.safeParse(input).success).toBe(false);
  });

  it('admet 36 caractères de saisie', () => {
    expect(crockfordCodeSchema.safeParse(`${CODE}${' '.repeat(12)}`).success).toBe(true);
  });

  it('un code TOTP a exactement 6 chiffres ASCII, zéros à gauche gardés', () => {
    expect(mfaVerifyRequestSchema.parse({ code: '000123' })).toEqual({ code: '000123' });
    for (const code of [
      '',
      '12345',
      '1234567',
      '12345a',
      ' 123456',
      '123456\n',
      '١٢٣٤٥٦',
      123456,
    ]) {
      expect(mfaVerifyRequestSchema.safeParse({ code }).success).toBe(false);
    }
  });
});

describe('corps des requêtes', () => {
  it.each([
    ['login', loginRequestSchema, LOGIN],
    ['mfa/verify', mfaVerifyRequestSchema, { code: '123456' }],
    ['mfa/recovery', mfaRecoveryRequestSchema, { code: CODE }],
    ['enrollment/confirm', enrollmentConfirmRequestSchema, CONFIRM],
    ['preuve du facteur', factorProofRequestSchema, { currentCode: '123456' }],
    ['reauth', reauthRequestSchema, { password: 'x' }],
    ['password', passwordChangeRequestSchema, { currentPassword: 'x', newPassword: 'y' }],
    ['activation/inspect', activationInspectRequestSchema, { token: TOKEN }],
    ['activation', activationRequestSchema, { token: TOKEN, password: 'x' }],
  ])('%s : corps conforme admis, champ inconnu ou manquant refusé', (_route, schema, body) => {
    expect(schema.safeParse(body).success).toBe(true);
    expect(schema.safeParse({ ...body, extra: true }).success).toBe(false);
    expect(schema.safeParse({}).success).toBe(false);
    expect(schema.safeParse(null).success).toBe(false);
  });

  it('connexion : email normalisé, mot de passe intact et borné à 256 caractères', () => {
    expect(loginRequestSchema.parse({ email: ' Claire@Exemple.FR ', password: ' É ' })).toEqual({
      email: 'claire@exemple.fr',
      password: ' É ',
    });
    const size = (length: number) =>
      loginRequestSchema.safeParse({ ...LOGIN, password: 'x'.repeat(length) }).success;
    expect([0, 1, 256, 257].map(size)).toEqual([false, true, true, false]);
  });

  it('ticket : 76 caractères base64url exactement', () => {
    for (const ticket of ['k'.repeat(75), 'k'.repeat(77), `${'k'.repeat(75)}=`]) {
      expect(enrollmentConfirmRequestSchema.safeParse({ ...CONFIRM, ticket }).success).toBe(false);
    }
  });

  it('jeton d’activation : 43 caractères base64url exactement', () => {
    for (const token of ['t'.repeat(42), 't'.repeat(44), `${'t'.repeat(42)}+`]) {
      expect(activationInspectRequestSchema.safeParse({ token }).success).toBe(false);
    }
  });

  it('jamais deux preuves du facteur ; exactement une pour le retrait et la régénération', () => {
    const both = { currentCode: '123456', recoveryCode: CODE };
    expect(factorProofRequestSchema.safeParse(both).success).toBe(false);
    expect(factorProofRequestSchema.safeParse({ recoveryCode: DISPLAYED }).data).toEqual({
      recoveryCode: CODE,
    });
    expect(enrollmentConfirmRequestSchema.safeParse({ ...CONFIRM, ...both }).success).toBe(false);
    const reauth = { password: 'x', totpCode: '123456' };
    expect(reauthRequestSchema.safeParse(reauth).success).toBe(true);
    expect(reauthRequestSchema.safeParse({ ...reauth, recoveryCode: CODE }).success).toBe(false);
  });
});

describe('réponses', () => {
  const codes = Array.from({ length: RECOVERY_CODE_COUNT }, () => DISPLAYED);
  const secret = Array.from({ length: 8 }, () => 'ABCD').join(' ');

  it.each([
    ['pre-session', preSessionResponseSchema, { csrfToken: CSRF }],
    ['étape', authStepResponseSchema, { stage: 'MFA_REQUIRED', csrfToken: CSRF }],
    [
      'status',
      authStatusResponseSchema,
      { stage: 'MFA_ENROLL', csrfToken: CSRF, expiresAt: DATE, enrollmentCodeRequired: true },
    ],
    [
      'enrollment',
      enrollmentStartResponseSchema,
      { otpauthUri: 'otpauth://totp/AMG', secret, ticket: TICKET, expiresAt: DATE },
    ],
    [
      'confirm',
      enrollmentConfirmResponseSchema,
      { stage: 'AUTHENTICATED', csrfToken: CSRF, recoveryCodes: codes },
    ],
    ['recovery-codes', recoveryCodesResponseSchema, { csrfToken: CSRF, recoveryCodes: codes }],
    ['reauth', reauthResponseSchema, { csrfToken: CSRF, recentAuthUntil: DATE }],
    ['rotation', rotatedSessionResponseSchema, { csrfToken: CSRF }],
    ['revoke-others', revokeOthersResponseSchema, { revoked: 0, csrfToken: CSRF }],
    [
      'inspect',
      activationInspectResponseSchema,
      { enrollmentCodeRequired: false, passwordMinLength: 12 },
    ],
  ])('%s : conforme admise, champ en trop refusé', (_route, schema, body) => {
    expect(schema.safeParse(body).success).toBe(true);
    expect(schema.safeParse({ ...body, userId: 'x' }).success).toBe(false);
  });

  it('le statut ne décrit jamais une session complète', () => {
    const status = { csrfToken: CSRF, expiresAt: DATE, enrollmentCodeRequired: false };
    expect(authStatusResponseSchema.safeParse({ ...status, stage: 'AUTHENTICATED' }).success).toBe(
      false,
    );
  });

  it('dix codes de secours, ni plus ni moins', () => {
    const body = { csrfToken: CSRF, recoveryCodes: codes.slice(1) };
    expect(recoveryCodesResponseSchema.safeParse(body).success).toBe(false);
  });
});

describe('erreurs à code', () => {
  it('ré-authentification requise : corps fixe', () => {
    const body = {
      statusCode: 403,
      error: 'Forbidden',
      message: 'Ré-authentification requise',
      code: 'REAUTH_REQUIRED',
    };
    expect(reauthRequiredResponseSchema.safeParse(body).success).toBe(true);
    expect(reauthRequiredResponseSchema.safeParse({ ...body, statusCode: 401 }).success).toBe(
      false,
    );
  });

  it('mot de passe refusé : motifs connus, au moins un, sans répétition', () => {
    const accepts = (reasons: readonly string[]) =>
      passwordRejectedResponseSchema.safeParse({
        statusCode: 422,
        error: 'Unprocessable Entity',
        message: 'Mot de passe refusé',
        code: 'PASSWORD_POLICY',
        reasons,
      }).success;
    expect(accepts(['too_short', 'common'])).toBe(true);
    expect(accepts(['enrollment_code_required'])).toBe(true);
    expect(accepts([])).toBe(false);
    expect(accepts(['common', 'common'])).toBe(false);
    expect(accepts(['inconnu'])).toBe(false);
  });
});
