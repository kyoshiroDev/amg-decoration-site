// Événements des commandes serveur (ADR-0024, sections 8 et 9) : hors budget (volume borné par la
// saisie manuelle), sans IP ni appareil, `actorId` nul. Un échec d'écriture ne cache jamais le
// résultat à l'exploitant : il est signalé et la commande sort en erreur.
import { writeSecurityEvent, type JournalWriter } from '@amg/api-db';
import type { AuthEvent } from '../auth/auth-journal.service.js';

export class OperatorJournal {
  #failed = 0;

  constructor(private readonly writer: JournalWriter) {}

  /** Événements qui n'ont pas pu être écrits. */
  get failed(): number {
    return this.#failed;
  }

  async record(userId: string, event: AuthEvent): Promise<void> {
    try {
      const context = { userId, actorId: null, ip: null, device: null };
      await writeSecurityEvent(this.writer, { ...event, ...context });
    } catch {
      this.#failed += 1;
    }
  }
}
