// Codes de sortie des commandes serveur (ADR-0024, section 8) et erreurs qui y mènent. Les messages
// sont des textes fixes destinés à l'exploitant : jamais une adresse, un lien ni un code.
export const EXIT = Object.freeze({
  done: 0,
  /** Autre erreur (base ou Redis injoignable, événement non écrit…). */
  failure: 1,
  /** Arguments ou saisies invalides, absence de terminal. */
  usage: 2,
  /** Refus métier : rien n'a été modifié. */
  refused: 3,
  /** Deux émissions simultanées pour le même compte : à relancer. */
  concurrent: 75,
});
export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

export class RefusedCommandError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RefusedCommandError';
  }
}

export class ConcurrentIssuanceError extends Error {
  constructor() {
    super('Émission concurrente pour ce compte : rien n’a été émis, réessayez.');
    this.name = 'ConcurrentIssuanceError';
  }
}

/** Messages fixes ; une erreur inattendue ne donne que son nom (son texte pourrait citer un hôte). */
export function outcomeOf(error: unknown): readonly [ExitCode, string] {
  if (error instanceof UsageError) return [EXIT.usage, error.message];
  if (error instanceof RefusedCommandError) return [EXIT.refused, `REFUS : ${error.message}`];
  if (error instanceof ConcurrentIssuanceError) return [EXIT.concurrent, error.message];
  return [EXIT.failure, `ÉCHEC : ${error instanceof Error ? error.name : 'erreur inconnue'}`];
}
