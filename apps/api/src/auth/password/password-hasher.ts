// Empreintes Argon2id des mots de passe (ADR-0024, section 7) : `@node-rs/argon2` (binaire N-API
// précompilé), paramètres OWASP explicites : m = 19 456 Kio, t = 2, p = 1, sortie de 32 octets, sel
// de 16 octets tiré par la bibliothèque, Argon2id version 0x13 ; chaîne PHC (`$argon2id$`, contrainte
// CHECK de la base). Chaque calcul passe par une place de la file commune (argon2-queue.ts). Le mot
// de passe est normalisé NFKC ici, à l'enregistrement comme à la vérification.
//
// Temps constant de la connexion : un compte inconnu, d'un autre rôle, invité ou désactivé est
// vérifié contre une EMPREINTE FACTICE calculée au démarrage avec les paramètres courants : une
// vérification Argon2id sur tous les chemins.
import { randomBytes } from 'node:crypto';
import { hash, parseOptions, verify, type Options } from '@node-rs/argon2';
import { normalizePassword } from '@amg/shared-schemas';
import type { Argon2Slot } from './argon2-queue.js';

/**
 * Algorithme et version tels que la bibliothèque les lit dans une chaîne PHC de référence
 * (`$argon2id$v=19$…`, sel et empreinte nuls) : `Algorithm` et `Version` sont des `const enum`
 * ambiants, inaccessibles sous `isolatedModules`. Les valeurs explicites de l'ADR (Argon2id, 0x13)
 * viennent ainsi de la bibliothèque elle-même, typées par ses énumérations ; le test unitaire vérifie
 * le préfixe des empreintes produites.
 */
const REFERENCE_PHC = ['$argon2id', 'v=19', 'm=19456,t=2,p=1', 'A'.repeat(22), 'A'.repeat(43)].join(
  '$',
);
const REFERENCE = parseOptions(REFERENCE_PHC);

/** Paramètres courants (OWASP) : Argon2id v0x13, m = 19 456 Kio, t = 2, p = 1, 32 octets. */
export const ARGON2_OPTIONS = Object.freeze({
  algorithm: REFERENCE.algorithm,
  version: REFERENCE.version,
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
  outputLen: 32,
} satisfies Options);

/** Taille du sel tiré par la bibliothèque (une empreinte plus ancienne au sel plus court est refaite). */
const SALT_BYTES = 16;

/** Calculs Argon2id : `@node-rs/argon2` en production, double rapide dans les tests HTTP. */
export interface Argon2Backend {
  hash(password: string): Promise<string>;
  verify(phc: string, password: string): Promise<boolean>;
  needsRehash(phc: string): boolean;
}

export const nodeRsArgon2: Argon2Backend = {
  hash: (password) => hash(password, ARGON2_OPTIONS),
  verify: (phc, password) => verify(phc, password, ARGON2_OPTIONS),
  needsRehash: (phc) => {
    const parsed = parseOptions(phc);
    return (
      parsed.algorithm !== ARGON2_OPTIONS.algorithm ||
      parsed.version !== ARGON2_OPTIONS.version ||
      parsed.memoryCost !== ARGON2_OPTIONS.memoryCost ||
      parsed.timeCost !== ARGON2_OPTIONS.timeCost ||
      parsed.parallelism !== ARGON2_OPTIONS.parallelism ||
      parsed.outputLen !== ARGON2_OPTIONS.outputLen ||
      parsed.saltLen < SALT_BYTES
    );
  },
};

/** Empreinte factice pas encore calculée (`init` non appelé) : erreur de démarrage. */
export class PasswordHasherNotReadyError extends Error {
  constructor() {
    super('Empreinte factice Argon2id non calculée');
    this.name = 'PasswordHasherNotReadyError';
  }
}

export class PasswordHasher {
  readonly #backend: Argon2Backend;
  #dummy: string | null = null;

  constructor(backend: Argon2Backend = nodeRsArgon2) {
    this.#backend = backend;
  }

  /** Calcule l'empreinte factice (au démarrage, hors file : aucune requête n'est encore servie). */
  async init(): Promise<void> {
    this.#dummy ??= await this.#backend.hash(randomBytes(32).toString('base64url'));
  }

  /** Empreinte PHC d'un mot de passe (normalisé NFKC), dans la place `slot`. */
  hash(slot: Argon2Slot, password: string): Promise<string> {
    return slot.run(() => this.#backend.hash(normalizePassword(password)));
  }

  /**
   * Vérifie un mot de passe contre `phc`, ou contre l'empreinte factice si `phc` est `null` (compte
   * inconnu, d'un autre rôle, sans mot de passe ou désactivé) : une vérification dans tous les cas,
   * `false` pour l'empreinte factice.
   */
  async verify(slot: Argon2Slot, phc: string | null, password: string): Promise<boolean> {
    const dummy = this.#dummy;
    if (dummy === null) throw new PasswordHasherNotReadyError();
    const matched = await slot.run(() =>
      this.#backend.verify(phc ?? dummy, normalizePassword(password)),
    );
    return phc !== null && matched;
  }

  /** Paramètres périmés (ré-empreinte après une connexion réussie, sans révocation). */
  needsRehash(phc: string): boolean {
    return this.#backend.needsRehash(phc);
  }
}
