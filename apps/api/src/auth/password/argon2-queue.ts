// File Argon2id commune (ADR-0024, section 4) : au plus 2 calculs simultanés et 16 en attente, pour
// toutes les vérifications et tous les calculs d'empreinte (connexion, ré-authentification,
// changement de mot de passe, activation, empreinte factice). Une place est acquise AVANT la
// réservation d'une tentative (`ATTEMPT`) : file pleine → 503 + `Retry-After: 5`, aucune tentative
// réservée, réponse identique pour tous les comptes. La place est rendue dès la fin de la requête,
// y compris sur erreur et sur le 429 d'`ATTEMPT` (aucun calcul n'a lieu).
//
// Mémoire : 2 calculs × 19 Mio, dans le budget du conteneur (EXPLOITATION.md §10).

/** Calculs simultanés au plus. */
export const ARGON2_CONCURRENCY = 2;
/** Places en attente au plus (en plus des calculs en cours). */
export const ARGON2_QUEUE_LENGTH = 16;
/** `Retry-After` d'une file pleine, en secondes. */
export const ARGON2_RETRY_AFTER_SECONDS = 5;

/** Place dans la file : un ou plusieurs calculs successifs, puis `release()` (idempotent). */
export interface Argon2Slot {
  /** Exécute un calcul dès qu'un des 2 créneaux de calcul est libre. */
  run<T>(task: () => Promise<T>): Promise<T>;
  /** Rend la place ; tout `run` ultérieur est refusé. */
  release(): void;
}

/** Place rendue avant un calcul : erreur de programmation, jamais une réponse au client. */
export class Argon2SlotReleasedError extends Error {
  constructor() {
    super('Place de la file Argon2id déjà rendue');
    this.name = 'Argon2SlotReleasedError';
  }
}

/** File pleine : 503 + `Retry-After` (filtre global), même réponse pour tous les comptes. */
export class Argon2QueueFullError extends Error {
  readonly retryAfterSeconds = ARGON2_RETRY_AFTER_SECONDS;

  constructor() {
    super('File Argon2id pleine');
    this.name = 'Argon2QueueFullError';
  }
}

export class Argon2Queue {
  readonly #concurrency: number;
  readonly #capacity: number;
  #held = 0;
  #running = 0;
  readonly #waiting: (() => void)[] = [];

  constructor(concurrency = ARGON2_CONCURRENCY, queueLength = ARGON2_QUEUE_LENGTH) {
    this.#concurrency = concurrency;
    this.#capacity = concurrency + queueLength;
  }

  /** Places tenues (calculs en cours et en attente). */
  get held(): number {
    return this.#held;
  }

  /** Place dans la file, ou `null` si elle est pleine (→ 503, rien d'autre n'est fait). */
  tryAcquire(): Argon2Slot | null {
    if (this.#held >= this.#capacity) return null;
    this.#held += 1;
    let released = false;
    return {
      run: async <T>(task: () => Promise<T>): Promise<T> => {
        if (released) throw new Argon2SlotReleasedError();
        await this.#startComputation();
        try {
          return await task();
        } finally {
          this.#endComputation();
        }
      },
      release: () => {
        if (released) return;
        released = true;
        this.#held -= 1;
      },
    };
  }

  /** Place dans la file ; lève `Argon2QueueFullError` si elle est pleine. */
  acquire(): Argon2Slot {
    const slot = this.tryAcquire();
    if (slot === null) throw new Argon2QueueFullError();
    return slot;
  }

  #startComputation(): Promise<void> {
    if (this.#running < this.#concurrency) {
      this.#running += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.#waiting.push(resolve);
    });
  }

  #endComputation(): void {
    const next = this.#waiting.shift();
    // Le créneau passe directement au suivant (le compte des calculs en cours ne bouge pas).
    if (next === undefined) this.#running -= 1;
    else next();
  }
}
