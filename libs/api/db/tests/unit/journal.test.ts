// Écriture du journal, sans base : schémas de `details` bornés par type d'événement, un seul INSERT
// paramétré (aucune valeur interpolée dans le texte SQL), types et table qualifiés.
import { describe, expect, it } from 'vitest';
import {
  JOURNALED_EVENT_TYPES,
  securityEventSchema,
  writeSecurityEvent,
  type JournalWriter,
  type SecurityEventInput,
} from '../../src/journal.js';

const USER = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
const SESSION_ID = 'AAAAAAAAAAAAAAAAAAAAAA';

const base = { userId: USER, actorId: null, ip: '203.0.113.7', device: 'Firefox sur Linux' };

const SYNTHESIS = {
  limiter: 'journal-budget',
  suppressedType: 'LOGIN_FAILED',
  suppressed: 12,
  adminSuppressed: 0,
  hour: '2026-11-27T10:00:00.000Z',
} as const;

/** Double du client : retient le texte et les valeurs de chaque requête. */
function fakeWriter(): JournalWriter & {
  readonly calls: { readonly sql: string; readonly values: readonly unknown[] }[];
} {
  const calls: { sql: string; values: readonly unknown[] }[] = [];
  const executeRaw = (strings: TemplateStringsArray, ...values: unknown[]): Promise<number> => {
    calls.push({ sql: strings.join('$?'), values });
    return Promise.resolve(1);
  };
  return { calls, $executeRaw: executeRaw as JournalWriter['$executeRaw'] };
}

describe('securityEventSchema', () => {
  it.each<SecurityEventInput>([
    { type: 'LOGOUT', ...base, details: { audience: 'ADMIN' } },
    {
      type: 'LOGIN_SUCCEEDED',
      ...base,
      details: {
        audience: 'ADMIN',
        sessionId: SESSION_ID,
        via: 'password',
        secondFactor: 'totp',
        knownDevice: true,
      },
    },
    {
      type: 'MFA_SUCCEEDED',
      ...base,
      details: { audience: 'CLIENT', method: 'recovery', context: 'login' },
    },
    {
      type: 'MFA_FAILED',
      ...base,
      details: {
        audience: 'ADMIN',
        method: 'enrollment',
        context: 'activation',
        reason: 'invalid',
      },
    },
    {
      type: 'MFA_ENROLLED',
      ...base,
      details: { audience: 'ADMIN', replaced: false, context: 'activation' },
    },
    {
      type: 'MFA_RESET',
      ...base,
      details: { audience: 'CLIENT', by: 'self', verified: null },
    },
    {
      type: 'MFA_RESET',
      ...base,
      details: { audience: 'ADMIN', by: 'operator', verified: 'callback' },
    },
    {
      type: 'RECOVERY_CODES_REGENERATED',
      ...base,
      details: { audience: 'CLIENT', count: 10, reason: 'enrollment' },
    },
    {
      type: 'SESSIONS_REVOKED_ALL',
      ...base,
      details: { audience: 'CLIENT', reason: 'mfa', count: 2, keptSessionId: SESSION_ID },
    },
    {
      type: 'RECOVERY_CODE_USED',
      ...base,
      details: { audience: 'ADMIN', remaining: 9, context: 'login' },
    },
    {
      type: 'LOGIN_FAILED',
      ...base,
      userId: null,
      details: { audience: 'CLIENT', reason: 'unknown-account', knownDevice: false },
    },
    {
      type: 'ACCOUNT_LOCKED',
      ...base,
      details: {
        audience: 'ADMIN',
        factor: 'password',
        scope: 'account',
        attempts: 5,
        lockSeconds: 86_400,
      },
    },
    {
      type: 'RATE_LIMITED',
      ...base,
      details: { audience: 'CLIENT', limiter: 'login-ip' },
    },
    { type: 'RATE_LIMITED', ...base, details: SYNTHESIS },
    {
      type: 'SESSION_REVOKED',
      ...base,
      details: { audience: 'CLIENT', reason: 'limit', sessionId: SESSION_ID },
    },
    { type: 'ACCESS_DENIED', ...base, details: { audience: 'ADMIN', reason: 'audience' } },
    {
      type: 'CSRF_REJECTED',
      ...base,
      details: { audience: 'CLIENT', failed: ['token', 'origin'] },
    },
    { type: 'PASSWORD_CHANGED', ...base, details: { audience: 'CLIENT', via: 'activation' } },
    {
      type: 'ENROLLMENT_CODE_ISSUED',
      ...base,
      details: { audience: 'ADMIN', by: 'issue-enrollment-code', expiresInMinutes: 30 },
    },
    {
      type: 'ACTIVATION_LINK_ISSUED',
      ...base,
      details: { audience: 'ADMIN', purpose: 'MFA_RESET', by: 'reset-mfa', expiresInHours: 1 },
    },
    {
      type: 'ACTIVATION_LINK_CONSUMED',
      ...base,
      details: { audience: 'ADMIN', purpose: 'INVITATION', enrollmentCode: true },
    },
    { type: 'ACCESS_DENIED', ...base, details: { audience: 'CLIENT', reason: 'activation-token' } },
    {
      type: 'ACTIVATION_LINK_REVOKED',
      ...base,
      actorId: null,
      details: { audience: 'ADMIN', purpose: 'INVITATION', by: 'revoke-links' },
    },
    {
      type: 'ACTIVATION_LINK_REVOKED',
      ...base,
      details: { audience: 'CLIENT', purpose: 'MFA_RESET', by: 'enrollment-attempts' },
    },
  ])('accepte un événement $type conforme', (event) => {
    expect(securityEventSchema.safeParse(event).success).toBe(true);
  });

  it.each([
    [
      'une réinitialisation serveur sans vérification d’identité',
      {
        type: 'MFA_RESET',
        ...base,
        details: { audience: 'ADMIN', by: 'operator', verified: null },
      },
    ],
    ['un type sans schéma', { type: 'EMAIL_CHANGED', ...base, details: {} }],
    [
      'un champ inconnu dans details',
      { type: 'LOGOUT', ...base, details: { audience: 'ADMIN', email: 'a@b.c' } },
    ],
    [
      'un champ inconnu à la racine',
      { type: 'LOGOUT', ...base, token: 'x', details: { audience: 'ADMIN' } },
    ],
    [
      'une synthèse sans supprimé',
      { type: 'RATE_LIMITED', ...base, details: { ...SYNTHESIS, suppressed: 0 } },
    ],
    [
      'une synthèse au type inconnu',
      { type: 'RATE_LIMITED', ...base, details: { ...SYNTHESIS, suppressedType: 'AUTRE' } },
    ],
    ['un limiteur inconnu', { type: 'RATE_LIMITED', ...base, details: { limiter: 'autre' } }],
    [
      'une adresse dans un échec de connexion',
      {
        type: 'LOGIN_FAILED',
        ...base,
        details: {
          audience: 'ADMIN',
          reason: 'wrong-password',
          knownDevice: true,
          email: 'a@b.c',
        },
      },
    ],
    ['une audience inconnue', { type: 'LOGOUT', ...base, details: { audience: 'ROOT' } }],
    [
      'un identifiant de session mal formé',
      {
        type: 'SESSION_REVOKED',
        ...base,
        details: { audience: 'ADMIN', reason: 'self', sessionId: 'x' },
      },
    ],
    [
      'aucun contrôle CSRF manquant',
      { type: 'CSRF_REJECTED', ...base, details: { audience: 'ADMIN', failed: [] } },
    ],
    [
      'un contrôle CSRF inconnu',
      { type: 'CSRF_REJECTED', ...base, details: { audience: 'ADMIN', failed: ['cookie'] } },
    ],
    [
      'une IP invalide',
      { type: 'LOGOUT', ...base, ip: '999.0.0.1', details: { audience: 'ADMIN' } },
    ],
    [
      'une révocation de lien d’un usage inconnu',
      {
        type: 'ACTIVATION_LINK_REVOKED',
        ...base,
        details: { audience: 'ADMIN', purpose: 'LOGIN', by: 'revoke-links' },
      },
    ],
    [
      'une révocation de lien d’un auteur inconnu',
      {
        type: 'ACTIVATION_LINK_REVOKED',
        ...base,
        details: { audience: 'ADMIN', purpose: 'INVITATION', by: 'api' },
      },
    ],
    [
      'une révocation de lien qui cite le jeton',
      {
        type: 'ACTIVATION_LINK_REVOKED',
        ...base,
        details: { audience: 'ADMIN', purpose: 'INVITATION', by: 'revoke-links', token: 'x' },
      },
    ],
    [
      'un appareil trop long',
      { type: 'LOGOUT', ...base, device: 'x'.repeat(65), details: { audience: 'ADMIN' } },
    ],
    [
      'un compte qui n’est pas un UUID',
      { type: 'LOGOUT', ...base, userId: 'admin', details: { audience: 'ADMIN' } },
    ],
  ])('refuse %s', (_label, event) => {
    expect(securityEventSchema.safeParse(event).success).toBe(false);
  });

  it('ne sait écrire que des types de l’énumération de la base', () => {
    expect(JOURNALED_EVENT_TYPES).toEqual([
      'LOGIN_SUCCEEDED',
      'LOGIN_FAILED',
      'ACCOUNT_LOCKED',
      'MFA_SUCCEEDED',
      'MFA_FAILED',
      'MFA_ENROLLED',
      'MFA_RESET',
      'RECOVERY_CODES_REGENERATED',
      'RECOVERY_CODE_USED',
      'RATE_LIMITED',
      'LOGOUT',
      'SESSION_REVOKED',
      'PASSWORD_CHANGED',
      'SESSIONS_REVOKED_ALL',
      'ACCESS_DENIED',
      'CSRF_REJECTED',
      'ENROLLMENT_CODE_ISSUED',
      'ACTIVATION_LINK_ISSUED',
      'ACTIVATION_LINK_CONSUMED',
      'ACTIVATION_LINK_REVOKED',
    ]);
  });
});

describe('writeSecurityEvent', () => {
  it('écrit par un seul INSERT paramétré, table et types qualifiés', async () => {
    const writer = fakeWriter();
    await writeSecurityEvent(writer, { type: 'LOGOUT', ...base, details: { audience: 'ADMIN' } });
    expect(writer.calls).toHaveLength(1);
    const [call] = writer.calls;
    expect(call?.sql).toMatch(/^INSERT INTO public\.security_events /);
    expect(call?.sql).toContain('AS public.security_event_type');
    expect(call?.sql).not.toContain(USER);
    expect(call?.values).toEqual([
      'LOGOUT',
      USER,
      null,
      '203.0.113.7',
      'Firefox sur Linux',
      '{"audience":"ADMIN"}',
    ]);
  });

  it('n’écrit rien si l’événement est mal formé', async () => {
    const writer = fakeWriter();
    await expect(
      writeSecurityEvent(writer, {
        type: 'LOGOUT',
        ...base,
        details: { audience: 'ADMIN', extra: 1 },
      } as unknown as SecurityEventInput),
    ).rejects.toThrow();
    expect(writer.calls).toEqual([]);
  });
});
