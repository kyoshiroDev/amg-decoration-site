// Suite des opérations qui changent un secret et gardent la session courante (ADR-0024, section 1) :
// `INCR₁` avant la transaction, puis toutes les autres sessions révoquées et la courante réécrite sous
// une génération neuve. Un échec après `INCR₁` déconnecte le compte : c'est voulu.
import { Inject, Injectable } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { deviceCookie, setDeviceCookie } from '../access/device-cookies.js';
import type { AuthenticatedAccess } from '../access/request-access.js';
import { clearSessionCookie, setSessionCookie } from '../access/session-cookies.js';
import { ApiError } from '../http/api-error.js';
import { SESSION_STORE } from '../infrastructure/tokens.js';
import { deriveCsrfToken } from '../session/session-token.js';
import type { SessionAudience, SessionStore } from '../session/session.types.js';
import { AuthJournal, type AuthEvent, type Subject } from './auth-journal.service.js';
import { AuthSessions } from './auth-sessions.service.js';

export type RevocationReason = Extract<
  AuthEvent,
  { type: 'SESSIONS_REVOKED_ALL' }
>['details']['reason'];

export interface Renewal {
  readonly reason: RevocationReason;
  /** `G1` rendue par `begin` ; absente pour « fermer les autres sessions » (aucun secret changé). */
  readonly secretChangeGeneration?: number;
}

@Injectable()
export class SecretChanges {
  constructor(
    @Inject(SESSION_STORE) private readonly store: SessionStore,
    private readonly sessions: AuthSessions,
    private readonly journal: AuthJournal,
  ) {}

  /** `INCR₁` ; 401 (`refusal`) si une autre révocation a eu lieu (rien n'est modifié). */
  async begin(
    reply: FastifyReply,
    session: AuthenticatedAccess,
    refusal?: string,
  ): Promise<number> {
    const generation = await this.store.beginSecretChange(session.record);
    if (generation === null) throw this.sessions.lost(reply, session.audience, refusal);
    return generation;
  }

  /** Course perdue après `INCR₁` : toutes les sessions du compte sont déjà invalides. */
  aborted(reply: FastifyReply, audience: SessionAudience): ApiError {
    clearSessionCookie(reply, audience);
    return new ApiError(409);
  }

  /** Autres sessions révoquées, session courante renouvelée, témoin de l'appareil réémis. */
  async renewAlone(
    request: FastifyRequest,
    reply: FastifyReply,
    { audience, record, token }: AuthenticatedAccess,
    { reason, ...generations }: Renewal,
  ): Promise<{ readonly csrfToken: string; readonly revoked: number }> {
    const renewed = await this.store.revokeOthersAndRotate({
      token,
      audience,
      sessionGeneration: record.generation,
      ...generations,
      deviceToken: deviceCookie(request, audience),
    });
    if (renewed === null) throw this.sessions.lost(reply, audience);
    setSessionCookie(reply, audience, renewed.token);
    if (renewed.deviceToken !== null) setDeviceCookie(reply, audience, renewed.deviceToken);
    const subject = { audience, userId: record.userId };
    await this.revokedAll(request, subject, reason, renewed.revoked, renewed.record.publicId);
    return { csrfToken: deriveCsrfToken(renewed.token), revoked: renewed.revoked };
  }

  async revokedAll(
    request: FastifyRequest,
    subject: Subject,
    reason: RevocationReason,
    count: number,
    keptSessionId: string | null,
  ): Promise<void> {
    await this.journal.record(request, subject, {
      type: 'SESSIONS_REVOKED_ALL',
      details: { audience: subject.audience, reason, count: Math.min(count, 20), keptSessionId },
    });
  }
}
