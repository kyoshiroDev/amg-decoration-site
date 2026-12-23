// Synthèse horaire du budget du journal (ADR-0024, section 9) : pour chaque heure écoulée et chaque
// type qui a des événements supprimés, un seul `RATE_LIMITED` (`journal-budget`) dit combien. Réservé
// par `SET … NX` : pendant une bascule, une seule réplique l'écrit. Hors des compteurs des types.
import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { JOURNAL_SUPPRESSED_MAX } from '@amg/api-db';
import { CLOCK, JOURNAL_BUDGET, ONCE_STORE } from '../infrastructure/tokens.js';
import type { Clock, OnceStore } from '../session/session.types.js';
import {
  journalHourIso,
  journalWindows,
  type JournalBudgetStore,
  type SuppressedCount,
} from './journal-budget.js';
import { SecurityJournal } from './security-journal.service.js';

export const JOURNAL_SYNTHESIS_INTERVAL_MS = 60_000;
/** Marge après la fin de l'heure : une décision en cours compte encore dans son heure. */
const HOUR_GRACE_MS = 60_000;
/** Heures écoulées reprises (les supprimés expirent 3 h après le premier). */
const LOOKBACK_HOURS = 2;
/** Au-delà de la durée de vie des supprimés : une heure n'est jamais écrite deux fois. */
const CLAIM_TTL_MS = 6 * 60 * 60_000;

const logger = new Logger('JournalSynthesis');

@Injectable()
export class JournalSynthesis implements OnApplicationBootstrap, OnApplicationShutdown {
  #timer: NodeJS.Timeout | undefined;
  #running = false;

  constructor(
    @Inject(JOURNAL_BUDGET) private readonly budget: JournalBudgetStore,
    @Inject(ONCE_STORE) private readonly once: OnceStore,
    @Inject(CLOCK) private readonly now: Clock,
    private readonly journal: SecurityJournal,
  ) {}

  onApplicationBootstrap(): void {
    this.#timer = setInterval(() => {
      void this.run();
    }, JOURNAL_SYNTHESIS_INTERVAL_MS);
    // Ne retient pas le processus à l'arrêt.
    this.#timer.unref();
  }

  onApplicationShutdown(): void {
    clearInterval(this.#timer);
  }

  /** Un passage ; toute erreur est absorbée et reprise au suivant. */
  async run(): Promise<void> {
    if (this.#running) return;
    this.#running = true;
    try {
      const current = journalWindows(this.now() - HOUR_GRACE_MS).hour;
      for (let hour = current - LOOKBACK_HOURS; hour < current; hour += 1) {
        for (const count of await this.budget.suppressed(hour)) await this.#write(hour, count);
      }
    } catch (error: unknown) {
      logger.warn({
        message: 'Synthèse du journal de sécurité impossible',
        error: error instanceof Error ? error.name : 'inconnue',
      });
    } finally {
      this.#running = false;
    }
  }

  async #write(hour: number, count: SuppressedCount): Promise<void> {
    const key = `journal-budget:${count.type}:${String(hour)}`;
    if (!(await this.once.claim(key, CLAIM_TTL_MS))) return;
    const outcome = await this.journal.record(
      {
        type: 'RATE_LIMITED',
        userId: null,
        actorId: null,
        ip: null,
        device: null,
        details: {
          limiter: 'journal-budget',
          suppressedType: count.type,
          suppressed: Math.min(count.suppressed, JOURNAL_SUPPRESSED_MAX),
          adminSuppressed: Math.min(count.adminSuppressed, JOURNAL_SUPPRESSED_MAX),
          hour: journalHourIso(hour),
        },
      },
      { path: 'server' },
    );
    if (outcome === 'failed') await this.once.release(key);
  }
}
