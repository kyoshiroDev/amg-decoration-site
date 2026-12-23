// Jetons des liens d'activation (ADR-0023, ADR-0024 section 7) : 256 bits aléatoires, en clair
// seulement dans le lien (fragment, jamais envoyé au serveur par le navigateur) ; la base ne garde que
// le SHA-256 des octets.
import { createHash, randomBytes } from 'node:crypto';

export function generateActivationToken(): string {
  return randomBytes(32).toString('base64url');
}

export function activationTokenHash(token: string): Buffer<ArrayBuffer> {
  const digest = createHash('sha256').update(Buffer.from(token, 'base64url')).digest();
  return Buffer.from(digest);
}
