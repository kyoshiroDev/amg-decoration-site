// Politique de mot de passe (ADR-0024, section 7 ; ASVS 5.0 §6.2, NIST SP 800-63B rév. 4), partagée
// par l'API et les formulaires Angular. Fonctions pures. La liste hors ligne des mots de passe
// compromis vit dans l'API (prédicat `isCommon` fourni par l'appelant) ; tout le reste est ici.
//   - normalisation NFKC (même forme à l'enregistrement et à la vérification) ;
//   - longueur en points de code APRÈS normalisation : 12 au moins (client), 15 (admin), 128 au
//     plus, et 512 octets UTF-8 au plus (borne du coût d'Argon2) ;
//   - tout caractère imprimable admis, espaces compris ; caractères de contrôle (C0, C1) refusés ;
//     aucune règle de composition, aucune expiration ;
//   - refusé s'il figure dans la liste (en minuscules), s'il se réduit à l'identité du compte ou à
//     un mot du contexte, ou, au changement, s'il égale l'actuel.

/** Audience du compte : la longueur minimale en dépend. */
export type PasswordAudience = 'ADMIN' | 'CLIENT';

/** Longueur minimale en points de code après NFKC. */
export const PASSWORD_MIN_LENGTH: Readonly<Record<PasswordAudience, number>> = Object.freeze({
  ADMIN: 15,
  CLIENT: 12,
});
export const PASSWORD_MAX_LENGTH = 128;
/** Octets UTF-8 au plus après NFKC (certains caractères se développent en plusieurs). */
export const PASSWORD_MAX_BYTES = 512;
/**
 * Borne de la saisie à la connexion et à la ré-authentification, après NFKC : au-delà, 400
 * indépendant du compte (un mot de passe enregistré n'en approche jamais).
 */
export const PASSWORD_INPUT_MAX_BYTES = 1024;
/** Borne du champ reçu avant toute normalisation (schémas Zod des routes). */
export const PASSWORD_FIELD_MAX_LENGTH = 256;

/** Mots du contexte refusés comme mot de passe (réduits aux lettres en minuscules). */
export const PASSWORD_CONTEXT_WORDS: readonly string[] = Object.freeze([
  'amg',
  'amgdecoration',
  'amgdecorationdinterieur',
  'decoration',
  'atelier',
  'espaceclient',
]);

export const PASSWORD_POLICY_REASONS = [
  'too_short',
  'too_long',
  'control_characters',
  'common',
  'identity',
  'unchanged',
] as const;
export type PasswordPolicyReason = (typeof PASSWORD_POLICY_REASONS)[number];

/** Caractères de contrôle C0, DEL et C1 (catégorie Unicode Cc : U+0000–U+001F, U+007F–U+009F). */
const CONTROL_CHARACTERS = /\p{Cc}/u;
const COMBINING_MARKS = /\p{M}/gu;
const NOT_A_LETTER = /[^\p{L}]/gu;

/** Forme enregistrée et vérifiée d'un mot de passe : NFKC, sans troncature ni changement de casse. */
export function normalizePassword(password: string): string {
  return password.normalize('NFKC');
}

/** Longueur en points de code (et non en unités UTF-16). */
export function codePointLength(value: string): number {
  return Array.from(value).length;
}

/** Octets UTF-8. */
export function utf8Length(value: string): number {
  return new TextEncoder().encode(value).length;
}

/** Réduction aux seules lettres en minuscules, après NFKC et retrait des diacritiques. */
export function reduceToLetters(value: string): string {
  return value
    .normalize('NFKC')
    .normalize('NFD')
    .replace(COMBINING_MARKS, '')
    .toLowerCase()
    .replace(NOT_A_LETTER, '');
}

export interface PasswordPolicyContext {
  readonly audience: PasswordAudience;
  /** Adresse du compte (seule la partie locale compte). */
  readonly email: string;
  readonly displayName: string;
  /** Mot de passe actuel (changement de mot de passe), déjà vérifié par l'appelant. */
  readonly currentPassword?: string;
  /** Présence dans la liste hors ligne, comparée en minuscules (fournie par l'API). */
  readonly isCommon?: (lowercased: string) => boolean;
}

/** Motifs de refus, dans l'ordre de `PASSWORD_POLICY_REASONS` ; tableau vide : accepté. */
export function passwordPolicyReasons(
  password: string,
  context: PasswordPolicyContext,
): PasswordPolicyReason[] {
  const normalized = normalizePassword(password);
  const reasons = new Set<PasswordPolicyReason>();
  const length = codePointLength(normalized);
  if (length < PASSWORD_MIN_LENGTH[context.audience]) reasons.add('too_short');
  if (length > PASSWORD_MAX_LENGTH || utf8Length(normalized) > PASSWORD_MAX_BYTES) {
    reasons.add('too_long');
  }
  if (CONTROL_CHARACTERS.test(normalized)) reasons.add('control_characters');
  if (context.isCommon?.(normalized.toLowerCase()) === true) reasons.add('common');
  const reduced = reduceToLetters(normalized);
  if (reduced !== '') {
    const at = context.email.lastIndexOf('@');
    const localPart = at > 0 ? context.email.slice(0, at) : context.email;
    const identities = [localPart, context.displayName, ...PASSWORD_CONTEXT_WORDS]
      .map(reduceToLetters)
      .filter((identity) => identity !== '');
    if (identities.includes(reduced)) reasons.add('identity');
  }
  if (
    context.currentPassword !== undefined &&
    normalizePassword(context.currentPassword) === normalized
  ) {
    reasons.add('unchanged');
  }
  return PASSWORD_POLICY_REASONS.filter((reason) => reasons.has(reason));
}
