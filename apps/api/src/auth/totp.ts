// TOTP (ADR-0024, section 3) : RFC 6238 sur HMAC-SHA-1 de `node:crypto`, 6 chiffres, pas de 30 s,
// origine Unix, réglages que toutes les applications d'authentification acceptent. Fonctions pures ;
// l'heure est donnée par l'appelant. L'anti-rejeu est en base (`last_used_step`), jamais ici.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/** Secret de 160 bits (recommandation de la RFC 4226). */
export const TOTP_SECRET_BYTES = 20;
export const TOTP_DIGITS = 6;
export const TOTP_PERIOD_SECONDS = 30;
/** Pas admis de part et d'autre du pas courant : dérive d'horloge et délai de saisie. */
export const TOTP_WINDOW = 1;

const TOTP_CODE = /^[0-9]{6}$/;
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** Émetteur affiché par l'application d'authentification. */
export const TOTP_ISSUERS = Object.freeze({ ADMIN: 'AMG Atelier', CLIENT: 'AMG Espace client' });

export function generateTotpSecret(): Buffer {
  return randomBytes(TOTP_SECRET_BYTES);
}

/** Base32 de la RFC 4648, sans remplissage. */
export function base32Encode(bytes: Uint8Array): string {
  let output = '';
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      output += BASE32_ALPHABET.charAt((buffer >>> bits) & 31);
    }
    buffer &= (1 << bits) - 1;
  }
  if (bits > 0) output += BASE32_ALPHABET.charAt((buffer << (5 - bits)) & 31);
  return output;
}

/**
 * Code HOTP (RFC 4226) : compteur sur 8 octets gros-boutistes, troncature dynamique, zéros à gauche.
 * `digits` ne sert qu'aux vecteurs de la RFC 6238 (8 chiffres).
 */
export function hotp(secret: Uint8Array, counter: number, digits = TOTP_DIGITS): string {
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac('sha1', secret).update(message).digest();
  const offset = digest.readUInt8(digest.length - 1) & 0x0f;
  const truncated = digest.readUInt32BE(offset) & 0x7fffffff;
  return String(truncated % 10 ** digits).padStart(digits, '0');
}

/** Pas de temps T = ⌊maintenant / 30 s⌋. */
export function totpStep(nowMs: number): number {
  return Math.floor(nowMs / (TOTP_PERIOD_SECONDS * 1_000));
}

/** Comparaison des codes candidats : `timingSafeEqual`, observée par le test unitaire. */
export type CodeComparator = (candidate: Buffer, received: Buffer) => boolean;

/**
 * Pas du code reçu, ou `null` s'il est faux. Les trois codes (T − 1, T, T + 1) sont calculés et TOUS
 * comparés en temps constant, sans sortie anticipée ; le pas rendu est le plus grand qui concorde.
 */
export function matchTotp(
  secret: Uint8Array,
  code: string,
  nowMs: number,
  equal: CodeComparator = timingSafeEqual,
): number | null {
  if (!TOTP_CODE.test(code)) return null;
  const received = Buffer.from(code, 'ascii');
  const current = totpStep(nowMs);
  let matched: number | null = null;
  for (let step = current - TOTP_WINDOW; step <= current + TOTP_WINDOW; step += 1) {
    if (step < 0) continue;
    if (equal(Buffer.from(hotp(secret, step), 'ascii'), received)) matched = step;
  }
  return matched;
}

/** Encodage en pourcentage strict (RFC 3986) : espace en `%20`, jamais `+`. */
function percentEncode(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/**
 * URI `otpauth://` de l'enrôlement, dessinée en QR par l'application, localement. Contient le
 * secret : jamais journalisée ni stockée.
 */
export function otpauthUri(
  audience: keyof typeof TOTP_ISSUERS,
  email: string,
  secret: Uint8Array,
): string {
  const issuer = percentEncode(TOTP_ISSUERS[audience]);
  const parameters = [
    `secret=${base32Encode(secret)}`,
    `issuer=${issuer}`,
    'algorithm=SHA1',
    `digits=${String(TOTP_DIGITS)}`,
    `period=${String(TOTP_PERIOD_SECONDS)}`,
  ];
  return `otpauth://totp/${issuer}:${percentEncode(email)}?${parameters.join('&')}`;
}

/** Secret pour la saisie manuelle : base32 groupé par 4 caractères. */
export function formatTotpSecret(secret: Uint8Array): string {
  return base32Encode(secret).replace(/.{4}(?=.)/g, '$& ');
}
