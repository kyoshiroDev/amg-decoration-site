// Journal de sécurité de l'API (ADR-0023, « Journal de sécurité : rôle et pool dédiés ») : chaque
// événement est écrit sur le pool du journal par un INSERT seul (writeSecurityEvent), dans la limite
// du budget de sa source (journal-budget.ts, ADR-0024 section 9). Un échec est consigné au journal
// applicatif (type d'événement, nom et code de l'erreur, sans donnée personnelle) et n'empêche jamais
// l'opération qu'il décrit (révocation, réponse).
import { Inject, Injectable, Logger } from '@nestjs/common';
import { writeSecurityEvent, type JournalWriter, type SecurityEventInput } from '@amg/api-db';
import { afterResponse } from '../http/after-response.js';
import { CLOCK, JOURNAL_BUDGET, JOURNAL_WRITER, ONCE_STORE } from '../infrastructure/tokens.js';
import type { Clock, OnceStore } from '../session/session.types.js';
import { journalWindows, type JournalBudgetStore, type JournalSource } from './journal-budget.js';

/** Un événement répétitif (refus d'accès, CSRF) au plus par session et par fenêtre. */
export const REPEATED_EVENT_WINDOW_MS = 10 * 60_000;

/**
 * Budget injoignable : lignes écrites au plus par jour et par processus. L'API refuse alors déjà
 * l'essentiel (sessions et compteurs indisponibles : 503) ; ce repli garde la trace du reste, borné.
 */
export const JOURNAL_FALLBACK_DAILY_LIMIT = 100;

/** `suppressed` : budget épuisé ; `failed` : écriture impossible, consignée au journal applicatif. */
export type JournalOutcome = 'written' | 'suppressed' | 'failed';

const logger = new Logger('SecurityJournal');

function errorCode(error: unknown): string | undefined {
  if (error instanceof Error && 'code' in error && typeof error.code === 'string') {
    return error.code;
  }
  return undefined;
}

/** Événements anonymes couverts par la réserve de l'admin : force brute sur son mot de passe. */
function hasAdminReserve(event: SecurityEventInput): boolean {
  return (
    event.type === 'LOGIN_FAILED' ||
    (event.type === 'ACCOUNT_LOCKED' && event.details.factor === 'password')
  );
}

@Injectable()
export class SecurityJournal {
  #fallback = { day: -1, count: 0 };

  constructor(
    @Inject(JOURNAL_WRITER) private readonly writer: JournalWriter,
    @Inject(ONCE_STORE) private readonly once: OnceStore,
    @Inject(JOURNAL_BUDGET) private readonly budget: JournalBudgetStore,
    @Inject(CLOCK) private readonly now: Clock,
  ) {}

  /** Écrit l'événement si le budget de sa source l'admet. */
  async record(event: SecurityEventInput, source: JournalSource): Promise<JournalOutcome> {
    if (!(await this.#admitted(event, source))) return 'suppressed';
    return this.#write(event);
  }

  /**
   * Événement d'un chemin non authentifié (connexion). La décision synchrone ne dépend que des
   * plafonds globaux, jamais du compte visé. Supprimé alors qu'il visait l'admin (`targetsAdmin`), il
   * est repris après l'envoi de la réponse sur la réserve propre à l'admin.
   */
  async recordAnonymous(
    request: object,
    event: SecurityEventInput,
    targetsAdmin: boolean,
  ): Promise<JournalOutcome> {
    const windows = journalWindows(this.now());
    const outcome = await this.record(event, { path: 'anonymous' });
    if (outcome === 'suppressed' && targetsAdmin && hasAdminReserve(event)) {
      afterResponse(request, 'réserve admin du journal', async () => {
        if (await this.budget.admitAdminReserve(event.type, windows)) await this.#write(event);
      });
    }
    return outcome;
  }

  /**
   * Écrit l'événement si aucun de même clé ne l'a été dans la fenêtre (anti-inondation). Si
   * l'écriture échoue, la clé est libérée : le refus suivant retentera d'écrire l'événement.
   */
  recordOnce(key: string, event: SecurityEventInput, source: JournalSource): Promise<void> {
    return this.#once(key, event.type, () => this.record(event, source));
  }

  /**
   * `recordOnce` d'un chemin non authentifié, avec la réserve de l'admin. La clé ne doit rien révéler
   * de l'existence du compte (même décision pour une adresse inconnue).
   */
  recordAnonymousOnce(
    key: string,
    request: object,
    event: SecurityEventInput,
    targetsAdmin: boolean,
  ): Promise<void> {
    return this.#once(key, event.type, () => this.recordAnonymous(request, event, targetsAdmin));
  }

  async #once(
    key: string,
    type: SecurityEventInput['type'],
    write: () => Promise<JournalOutcome>,
  ): Promise<void> {
    const onceKey = `${type}:${key}`;
    let first: boolean;
    try {
      first = await this.once.claim(onceKey, REPEATED_EVENT_WINDOW_MS);
    } catch {
      logger.warn({ message: 'Journal de sécurité : anti-répétition indisponible', type });
      return;
    }
    if (!first || (await write()) !== 'failed') return;
    try {
      await this.once.release(onceKey);
    } catch {
      logger.warn({ message: 'Journal de sécurité : clé d’anti-répétition non libérée', type });
    }
  }

  async #admitted(event: SecurityEventInput, source: JournalSource): Promise<boolean> {
    if (source.path === 'server') return true;
    const windows = journalWindows(this.now());
    try {
      return await this.budget.admit(event.type, source, windows);
    } catch (error: unknown) {
      if (this.#fallback.day !== windows.day) this.#fallback = { day: windows.day, count: 0 };
      this.#fallback.count += 1;
      const admitted = this.#fallback.count <= JOURNAL_FALLBACK_DAILY_LIMIT;
      // Une ligne par événement écrit, une dernière à l'épuisement : le journal applicatif reste borné.
      if (this.#fallback.count <= JOURNAL_FALLBACK_DAILY_LIMIT + 1) {
        logger.warn({
          message: 'Journal de sécurité : budget indisponible',
          type: event.type,
          written: admitted,
          error: error instanceof Error ? error.name : 'inconnue',
          code: errorCode(error),
        });
      }
      return admitted;
    }
  }

  async #write(event: SecurityEventInput): Promise<JournalOutcome> {
    try {
      await writeSecurityEvent(this.writer, event);
      return 'written';
    } catch (error: unknown) {
      logger.error({
        message: 'Journal de sécurité : écriture impossible',
        type: event.type,
        error: error instanceof Error ? error.name : 'inconnue',
        code: errorCode(error),
      });
      return 'failed';
    }
  }
}
