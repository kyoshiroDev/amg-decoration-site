// Chiffrement des secrets TOTP et des tickets d'enrôlement (ADR-0024, section 3) : AES-256-GCM, IV de
// 96 bits aléatoire par chiffrement, étiquette de 128 bits, sous-clés HKDF distinctes par usage
// (`AuthKeys`).
//   Secret en base : AAD = user_id (16 octets) ‖ key_version (4 octets, gros-boutiste). Une ligne
//   recopiée sur un autre compte, ou sous une autre version, ne se déchiffre pas. Un échec est une
//   panne ou une altération, jamais une erreur de l'utilisateur : `TotpDecryptionError` (500).
//   Ticket d'enrôlement (jamais stocké) : version (1) ‖ IV (12) ‖ chiffré du secret (20) et de
//   l'échéance en millisecondes (8) ‖ étiquette (16) = 57 octets, 76 caractères base64url ; AAD =
//   "enroll" ‖ user_id ‖ identifiant public de la session. Le ticket vient du client : tout échec
//   est un refus (`null`), sans distinction du motif.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { AuthKeys } from './keys/auth-keys.js';
import { TOTP_SECRET_BYTES } from './totp.js';

const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12;
const TAG_BYTES = 16;
const EXPIRY_BYTES = 8;
const TICKET_VERSION_BYTES = 1;
const TICKET_BYTES = TICKET_VERSION_BYTES + IV_BYTES + TOTP_SECRET_BYTES + EXPIRY_BYTES + TAG_BYTES;

/** Durée de vie d'un ticket d'enrôlement. */
export const ENROLLMENT_TICKET_TTL_MS = 10 * 60_000;

const TICKET = /^[A-Za-z0-9_-]{76}$/;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Colonnes de `totp_factors` qui portent le secret chiffré. */
export interface EncryptedTotpSecret {
  readonly secretCiphertext: Uint8Array<ArrayBuffer>;
  readonly secretIv: Uint8Array<ArrayBuffer>;
  readonly secretAuthTag: Uint8Array<ArrayBuffer>;
  readonly keyVersion: number;
}

/** Secret illisible (clé retirée, étiquette ou AAD fausse) : 500 générique, aucun échec compté. */
export class TotpDecryptionError extends Error {
  constructor(options?: ErrorOptions) {
    super('Secret TOTP indéchiffrable', options);
    this.name = 'TotpDecryptionError';
  }
}

function uuidBytes(userId: string): Buffer {
  if (!UUID.test(userId)) throw new TypeError('Identifiant de compte invalide');
  return Buffer.from(userId.replaceAll('-', ''), 'hex');
}

function secretAad(userId: string, keyVersion: number): Buffer {
  const version = Buffer.alloc(4);
  version.writeUInt32BE(keyVersion);
  return Buffer.concat([uuidBytes(userId), version]);
}

function ticketAad(userId: string, sessionId: string): Buffer {
  return Buffer.concat([
    Buffer.from('enroll', 'ascii'),
    uuidBytes(userId),
    Buffer.from(sessionId, 'utf8'),
  ]);
}

interface Sealed {
  readonly iv: Buffer<ArrayBuffer>;
  readonly ciphertext: Buffer<ArrayBuffer>;
  readonly tag: Buffer<ArrayBuffer>;
}

function seal(key: Buffer, plaintext: Buffer, aad: Buffer): Sealed {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { iv, ciphertext, tag: Buffer.from(cipher.getAuthTag()) };
}

function unseal(
  key: Buffer,
  sealed: { iv: Uint8Array; ciphertext: Uint8Array; tag: Uint8Array },
  aad: Buffer,
): Buffer {
  const decipher = createDecipheriv(ALGORITHM, key, sealed.iv, { authTagLength: TAG_BYTES });
  decipher.setAAD(aad);
  decipher.setAuthTag(sealed.tag);
  return Buffer.concat([decipher.update(sealed.ciphertext), decipher.final()]);
}

/** Chiffre un secret sous la clé courante, pour ce compte. */
export function encryptTotpSecret(
  keys: AuthKeys,
  userId: string,
  secret: Buffer,
): EncryptedTotpSecret {
  if (secret.length !== TOTP_SECRET_BYTES) throw new TypeError('Secret TOTP de longueur invalide');
  const key = keys.currentTotpKey;
  const sealed = seal(key.secretKey, secret, secretAad(userId, key.version));
  return {
    secretCiphertext: sealed.ciphertext,
    secretIv: sealed.iv,
    secretAuthTag: sealed.tag,
    keyVersion: key.version,
  };
}

/** Déchiffre le secret d'un facteur, ou lève `TotpDecryptionError`. */
export function decryptTotpSecret(
  keys: AuthKeys,
  userId: string,
  factor: EncryptedTotpSecret,
): Buffer {
  const key = keys.totpKey(factor.keyVersion);
  if (key === undefined) throw new TotpDecryptionError();
  let secret: Buffer;
  try {
    secret = unseal(
      key.secretKey,
      { iv: factor.secretIv, ciphertext: factor.secretCiphertext, tag: factor.secretAuthTag },
      secretAad(userId, factor.keyVersion),
    );
  } catch (error: unknown) {
    throw new TotpDecryptionError({ cause: error });
  }
  if (secret.length !== TOTP_SECRET_BYTES) throw new TotpDecryptionError();
  return secret;
}

export interface EnrollmentTicket {
  readonly ticket: string;
  /** Échéance en millisecondes depuis l'époque. */
  readonly expiresAt: number;
}

/** Ticket d'enrôlement de ce secret, pour ce compte et cette session seulement. */
export function sealEnrollmentTicket(
  keys: AuthKeys,
  userId: string,
  sessionId: string,
  secret: Buffer,
  nowMs: number,
): EnrollmentTicket {
  if (secret.length !== TOTP_SECRET_BYTES) throw new TypeError('Secret TOTP de longueur invalide');
  const key = keys.currentTotpKey;
  const expiresAt = Math.trunc(nowMs) + ENROLLMENT_TICKET_TTL_MS;
  const expiry = Buffer.alloc(EXPIRY_BYTES);
  expiry.writeBigUInt64BE(BigInt(expiresAt));
  const sealed = seal(key.ticketKey, Buffer.concat([secret, expiry]), ticketAad(userId, sessionId));
  const ticket = Buffer.concat([
    Buffer.from([key.version]),
    sealed.iv,
    sealed.ciphertext,
    sealed.tag,
  ]).toString('base64url');
  return { ticket, expiresAt };
}

/** Secret du ticket, ou `null` : mal formé, altéré, expiré, d'un autre compte ou d'une autre session. */
export function openEnrollmentTicket(
  keys: AuthKeys,
  userId: string,
  sessionId: string,
  ticket: string,
  nowMs: number,
): Buffer | null {
  if (!TICKET.test(ticket)) return null;
  const bytes = Buffer.from(ticket, 'base64url');
  if (bytes.length !== TICKET_BYTES) return null;
  const key = keys.totpKey(bytes.readUInt8(0));
  if (key === undefined) return null;
  const ivEnd = TICKET_VERSION_BYTES + IV_BYTES;
  const tagStart = TICKET_BYTES - TAG_BYTES;
  let plaintext: Buffer;
  try {
    plaintext = unseal(
      key.ticketKey,
      {
        iv: bytes.subarray(TICKET_VERSION_BYTES, ivEnd),
        ciphertext: bytes.subarray(ivEnd, tagStart),
        tag: bytes.subarray(tagStart),
      },
      ticketAad(userId, sessionId),
    );
  } catch {
    return null;
  }
  if (nowMs >= Number(plaintext.readBigUInt64BE(TOTP_SECRET_BYTES))) return null;
  return plaintext.subarray(0, TOTP_SECRET_BYTES);
}
