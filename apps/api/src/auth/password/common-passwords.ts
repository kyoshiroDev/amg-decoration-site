// Liste hors ligne des mots de passe compromis (ADR-0024, section 7) : l'API ne parle jamais à
// Internet (pas d'API HIBP). `apps/api/assets/common-passwords.txt` est extraite de SecLists
// (`Passwords/Common-Credentials/xato-net-10-million-passwords-1000000.txt`, licence MIT), réduite
// aux entrées d'au moins 12 points de code après NFKC, en minuscules, dédoublonnée et triée. Elle est
// chargée au démarrage dans un `Set` après contrôle de son empreinte : fichier absent ou altéré,
// refus de démarrer.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

/** Empreinte SHA-256 du fichier livré (à changer avec lui, dans le même commit). */
export const COMMON_PASSWORDS_SHA256 =
  'e1e5d002f1b7144d4826ff33ac03fa25ce5e1bb214ffde9c82da2245190716fb';

/** Emplacement du fichier : `apps/api/assets/`, à la même profondeur depuis `src/` et `dist/`. */
export const COMMON_PASSWORDS_URL = new URL(
  '../../../assets/common-passwords.txt',
  import.meta.url,
);

/** Fichier absent, illisible ou d'une autre empreinte : l'API ne démarre pas. */
export class CommonPasswordsError extends Error {
  constructor(reason: string, options?: ErrorOptions) {
    super(`Liste des mots de passe compromis : ${reason}`, options);
    this.name = 'CommonPasswordsError';
  }
}

/** Lit et vérifie la liste ; `read` est injecté par les tests. */
export function loadCommonPasswords(
  read: () => Buffer = () => readFileSync(COMMON_PASSWORDS_URL),
  expectedSha256: string = COMMON_PASSWORDS_SHA256,
): ReadonlySet<string> {
  let content: Buffer;
  try {
    content = read();
  } catch (error: unknown) {
    throw new CommonPasswordsError('fichier illisible', { cause: error });
  }
  const digest = createHash('sha256').update(content).digest('hex');
  if (digest !== expectedSha256) throw new CommonPasswordsError('empreinte inattendue');
  const entries = content.toString('utf8').split('\n');
  if (entries.at(-1) === '') entries.pop();
  return new Set(entries);
}
