// Essais comptés dans la session (ADR-0024, sections 2, 3 et 6) : mot de passe actuel, second facteur
// et preuve de l'ancien facteur. L'essai est réservé AVANT la vérification, d'un seul script : une
// rafale de requêtes simultanées n'obtient jamais plus de 5 vérifications. Tous les refus d'une même
// opération ont le même corps, y compris quand la saisie est juste mais la session déjà perdue.
import { Inject, Injectable } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AuthenticatedAccess } from '../access/request-access.js';
import { clearSessionCookie } from '../access/session-cookies.js';
import { ApiError } from '../http/api-error.js';
import { SESSION_STORE } from '../infrastructure/tokens.js';
import type { SessionStore } from '../session/session.types.js';
import { AuthJournal } from './auth-journal.service.js';
import { AuthSessions } from './auth-sessions.service.js';

export interface AttemptRules {
  /** Message fixe de tout refus (401). */
  readonly refusal: string;
  /**
   * Saisie juste : essais remis à zéro, essai rendu (les échecs précédents restent comptés), ou
   * rien, quand la rotation ou la promotion qui suit remet elle-même le compteur à zéro.
   */
  readonly onSuccess: 'succeeded' | 'released' | 'left';
}

@Injectable()
export class SessionAttempts {
  constructor(
    @Inject(SESSION_STORE) private readonly store: SessionStore,
    private readonly sessions: AuthSessions,
    private readonly journal: AuthJournal,
  ) {}

  /**
   * Résultat de `verify` ; `false` : échec, resté compté, qui ferme la session au 5e. Une erreur de
   * `verify` (panne, compteur bloqué) rend l'essai : elle ne ferme jamais la session.
   */
  async guarded<T>(
    request: FastifyRequest,
    reply: FastifyReply,
    session: AuthenticatedAccess,
    { refusal, onSuccess }: AttemptRules,
    verify: () => Promise<T | false>,
  ): Promise<T> {
    const { audience, token } = session;
    const reserved = await this.store.reserveAttempt(token, audience);
    if (reserved === 'absent') throw this.sessions.lost(reply, audience, refusal);
    // Cookie laissé en place : un des essais en cours peut encore être le bon.
    if (reserved === 'exhausted') throw new ApiError(401, { message: refusal });
    let result: T | false;
    try {
      result = await verify();
    } catch (error: unknown) {
      await this.#release(session);
      throw error;
    }
    if (result === false) {
      await this.#failed(request, reply, session);
      throw new ApiError(401, { message: refusal });
    }
    if (onSuccess === 'left') return result;
    const settled = await this.store.settleAttempt(token, audience, onSuccess);
    if (settled === 'absent') throw this.sessions.lost(reply, audience, refusal);
    return result;
  }

  async #release({ audience, token }: AuthenticatedAccess): Promise<void> {
    try {
      await this.store.settleAttempt(token, audience, 'released');
    } catch {
      // Magasin en panne : l'essai reste réservé ; c'est l'erreur d'origine qui est rendue.
    }
  }

  /** Événement pour une session complète seulement : une session en attente n'a jamais été ouverte. */
  async #failed(
    request: FastifyRequest,
    reply: FastifyReply,
    { audience, record, token }: AuthenticatedAccess,
  ): Promise<void> {
    const settled = await this.store.settleAttempt(token, audience, 'failed');
    if (settled !== 'kept') clearSessionCookie(reply, audience);
    if (settled !== 'revoked' || record.stage !== 'AUTHENTICATED') return;
    await this.journal.record(
      request,
      { audience, userId: record.userId },
      {
        type: 'SESSION_REVOKED',
        details: { audience, reason: 'reauth-failures', sessionId: record.publicId },
      },
    );
  }
}
