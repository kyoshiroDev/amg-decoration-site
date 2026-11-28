// Format du secret `TOTP_KEYS_FILE` (ADR-0024, section 3) : une ligne `1:<clé>[,2:<clé>…]`, chaque
// clé de 32 octets en base64url sans remplissage (43 caractères, forme canonique), versions entières
// de 1 à 255 (la version tient dans le premier octet d'un ticket d'enrôlement), uniques, 8 au plus.
// La plus haute est la clé courante (chiffrement) ; les autres ne servent qu'au déchiffrement
// (rotation). Fonctions pures : aucun message ne contient de clé.

/** Nombre maximal de versions de clé simultanées. */
export const MAX_TOTP_KEY_VERSIONS = 8;

/** Plus grande version admise : un octet dans le ticket d'enrôlement (`totp-cipher.ts`). */
export const MAX_TOTP_KEY_VERSION = 255;

/** Taille d'une clé maîtresse (AES-256 après dérivation HKDF). */
export const MASTER_KEY_BYTES = 32;

const KEY_TEXT = /^[A-Za-z0-9_-]{43}$/;
const ENTRY = /^([1-9][0-9]{0,2}):([^,]*)$/;

/** Clé de 32 octets en base64url canonique sans remplissage, ou `null`. */
export function decodeMasterKey(text: string): Buffer | null {
  if (!KEY_TEXT.test(text)) return null;
  const bytes = Buffer.from(text, 'base64url');
  // Forme canonique : les bits de remplissage du dernier caractère sont nuls (une seule écriture
  // possible par clé, aucune variante acceptée en silence).
  if (bytes.length !== MASTER_KEY_BYTES || bytes.toString('base64url') !== text) return null;
  return bytes;
}

export type ParsedTotpKeys =
  | {
      readonly ok: true;
      /** Version → clé maîtresse. */
      readonly keys: ReadonlyMap<number, Buffer>;
      readonly currentVersion: number;
    }
  | { readonly ok: false; readonly reason: string };

export function parseTotpKeys(raw: string): ParsedTotpKeys {
  const entries = raw.split(',');
  if (entries.length > MAX_TOTP_KEY_VERSIONS) {
    return { ok: false, reason: `${String(MAX_TOTP_KEY_VERSIONS)} versions de clé au plus` };
  }
  const keys = new Map<number, Buffer>();
  for (const entry of entries) {
    const match = ENTRY.exec(entry);
    if (match === null) {
      return { ok: false, reason: 'format attendu : 1:<clé>[,2:<clé>…], versions entières ≥ 1' };
    }
    const version = Number(match[1]);
    if (version > MAX_TOTP_KEY_VERSION) {
      return {
        ok: false,
        reason: `version de clé de 1 à ${String(MAX_TOTP_KEY_VERSION)} attendue`,
      };
    }
    if (keys.has(version)) return { ok: false, reason: 'version de clé en double' };
    const key = decodeMasterKey(match[2] ?? '');
    if (key === null) {
      return { ok: false, reason: 'clé de 32 octets en base64url sans remplissage attendue' };
    }
    keys.set(version, key);
  }
  return { ok: true, keys, currentVersion: Math.max(...keys.keys()) };
}

/** Validation de `RECOVERY_PEPPER_FILE` : une clé maîtresse au même format. */
export function recoveryPepperError(raw: string): string | null {
  return decodeMasterKey(raw) === null
    ? 'clé de 32 octets en base64url sans remplissage attendue'
    : null;
}
