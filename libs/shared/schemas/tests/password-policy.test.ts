// Politique de mot de passe partagée (ADR-0024, section 7) : chaque motif de refus, NFKC, longueur en
// points de code et en octets APRÈS normalisation, identité réduite des deux côtés.
import { describe, expect, it } from 'vitest';
import {
  PASSWORD_MAX_BYTES,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  codePointLength,
  normalizePassword,
  passwordPolicyReasons,
  reduceToLetters,
  type PasswordPolicyContext,
} from '../src/password-policy.js';

const CLIENT: PasswordPolicyContext = {
  audience: 'CLIENT',
  email: 'jeanne.martin@exemple.test',
  displayName: 'Jeanne Martin',
};
const ADMIN: PasswordPolicyContext = { ...CLIENT, audience: 'ADMIN' };
const GOOD = 'lampe verte du salon';

describe('passwordPolicyReasons', () => {
  it('accepte une phrase de passe sans règle de composition, espaces compris', () => {
    expect(passwordPolicyReasons(GOOD, CLIENT)).toEqual([]);
    expect(passwordPolicyReasons('tout en minuscules', CLIENT)).toEqual([]);
  });

  it('exige 12 points de code pour un client et 15 pour l’admin', () => {
    expect(PASSWORD_MIN_LENGTH).toEqual({ ADMIN: 15, CLIENT: 12 });
    expect(passwordPolicyReasons('a'.repeat(11) + 'b', CLIENT)).toEqual([]);
    expect(passwordPolicyReasons('abcdefghijk', CLIENT)).toEqual(['too_short']);
    expect(passwordPolicyReasons('abcdefghijklmn', ADMIN)).toEqual(['too_short']);
    expect(passwordPolicyReasons('abcdefghijklmno', ADMIN)).toEqual([]);
  });

  it('compte les points de code après NFKC, pas les unités UTF-16', () => {
    // 12 émojis hors du plan de base : 24 unités UTF-16, 12 points de code.
    const emojis = '🏠'.repeat(12);
    expect(emojis.length).toBe(24);
    expect(codePointLength(emojis)).toBe(12);
    expect(passwordPolicyReasons(emojis, CLIENT)).toEqual([]);
    expect(passwordPolicyReasons('🏠'.repeat(11), CLIENT)).toEqual(['too_short']);
  });

  it('normalise en NFKC : formes composée et décomposée, ligatures et pleine chasse', () => {
    expect(normalizePassword('é')).toBe('é');
    expect(normalizePassword('ﬁ')).toBe('fi');
    expect(normalizePassword('ＡＢＣ')).toBe('ABC');
    // Ligature : 6 points de code saisis, 12 après NFKC.
    expect(passwordPolicyReasons('ﬁﬁﬁﬁﬁﬁ', CLIENT)).toEqual([]);
  });

  it('borne à 128 points de code et à 512 octets UTF-8 mesurés après NFKC', () => {
    expect(passwordPolicyReasons('a'.repeat(PASSWORD_MAX_LENGTH), CLIENT)).toEqual([]);
    expect(passwordPolicyReasons('a'.repeat(PASSWORD_MAX_LENGTH + 1), CLIENT)).toEqual([
      'too_long',
    ]);
    // 128 caractères de 4 octets = 512 octets : admis ; un de plus en octets, refusé.
    expect(passwordPolicyReasons('🏠'.repeat(128), CLIENT)).toEqual([]);
    expect(PASSWORD_MAX_BYTES).toBe(512);
    // « ﷺ » (U+FDFA, 3 octets) se développe en NFKC en 18 caractères arabes (33 octets) : 16 fois
    // la ligature = 16 points de code saisis, 288 après NFKC (trop longs) et 528 octets.
    expect(passwordPolicyReasons('ﷺ'.repeat(16), CLIENT)).toEqual(['too_long']);
  });

  it('refuse les caractères de contrôle C0 et C1, admet les autres caractères imprimables', () => {
    expect(passwordPolicyReasons(`${GOOD}\u0000`, CLIENT)).toEqual(['control_characters']);
    expect(passwordPolicyReasons(`${GOOD}\t`, CLIENT)).toEqual(['control_characters']);
    expect(passwordPolicyReasons(`${GOOD}\u0085`, CLIENT)).toEqual(['control_characters']);
    expect(passwordPolicyReasons(`${GOOD} ¤ € ° §`, CLIENT)).toEqual([]);
  });

  it('refuse un mot de passe de la liste, comparé en minuscules après NFKC', () => {
    const seen: string[] = [];
    const isCommon = (value: string): boolean => {
      seen.push(value);
      return value === 'motdepasse1234';
    };
    expect(passwordPolicyReasons('MotDePasse1234', { ...CLIENT, isCommon })).toEqual(['common']);
    expect(passwordPolicyReasons('ＭｏｔＤｅＰａｓｓｅ１２３４', { ...CLIENT, isCommon })).toEqual([
      'common',
    ]);
    expect(seen).toEqual(['motdepasse1234', 'motdepasse1234']);
  });

  it.each([
    ['la partie locale de l’email', 'Jeanne.Martin-2026!'],
    ['le nom affiché, accents retirés', 'Jéanne Mârtin 1234'],
    ['un mot du contexte', 'AMG-Décoration-123'],
    ['un autre mot du contexte', 'espace client 2026'],
  ])('refuse %s (les deux côtés réduits aux lettres)', (_label, password) => {
    expect(passwordPolicyReasons(password, CLIENT)).toContain('identity');
  });

  it('n’assimile pas à l’identité un mot de passe sans lettre', () => {
    expect(
      passwordPolicyReasons('123456789012', { ...CLIENT, email: '2026@exemple.test' }),
    ).toEqual([]);
  });

  it('réduit aux seules lettres en minuscules, diacritiques retirés', () => {
    expect(reduceToLetters('Jéanne-Marie 2026 !')).toBe('jeannemarie');
    expect(reduceToLetters('ＡＭＧ')).toBe('amg');
  });

  it('refuse au changement un mot de passe égal à l’actuel (après NFKC)', () => {
    expect(passwordPolicyReasons(GOOD, { ...CLIENT, currentPassword: GOOD })).toEqual([
      'unchanged',
    ]);
    expect(
      passwordPolicyReasons('café crème du matin', {
        ...CLIENT,
        currentPassword: 'café crème du matin',
      }),
    ).toEqual(['unchanged']);
  });

  it('rend tous les motifs, dans l’ordre fixe', () => {
    expect(
      passwordPolicyReasons('amg\u0000', {
        ...CLIENT,
        currentPassword: 'amg\u0000',
        isCommon: () => true,
      }),
    ).toEqual(['too_short', 'control_characters', 'common', 'identity', 'unchanged']);
  });
});
