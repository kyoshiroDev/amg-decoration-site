// Fin d'un enrôlement (ADR-0024, sections 1 et 3), une fois le facteur en base : événements, puis
// session complète. Pendant une connexion, la session en attente est promue ; depuis une session
// complète, elle est renouvelée. Dans les deux cas, toutes les autres sessions sont fermées.
import { Inject, Injectable } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AuthenticatedAccess } from '../access/request-access.js';
import { SESSION_STORE } from '../infrastructure/tokens.js';
import type { SessionStore } from '../session/session.types.js';
import type { ConsumedProof } from './account/account-store.js';
import { AuthJournal } from './auth-journal.service.js';
import { AuthSessions } from './auth-sessions.service.js';
import { FactorVerifier, type VerifiedFactor } from './factor-verifier.service.js';
import { SecretChanges } from './secret-changes.service.js';

export interface CompletedEnrollment {
  /** `G1`. */
  readonly generation: number;
  /** Preuve de l'ancien facteur, consommée ; `null` : premier facteur. */
  readonly proof: readonly [VerifiedFactor, ConsumedProof] | null;
}

@Injectable()
export class EnrollmentCompletion {
  constructor(
    @Inject(SESSION_STORE) private readonly store: SessionStore,
    private readonly factors: FactorVerifier,
    private readonly sessions: AuthSessions,
    private readonly changes: SecretChanges,
    private readonly journal: AuthJournal,
  ) {}

  /** Rend le jeton CSRF de la nouvelle session. */
  async finish(
    request: FastifyRequest,
    reply: FastifyReply,
    session: AuthenticatedAccess,
    { generation, proof }: CompletedEnrollment,
  ): Promise<string> {
    const { audience, record } = session;
    const subject = { audience, userId: record.userId };
    if (proof !== null) await this.factors.succeeded(request, session, ...proof, 'enrollment');
    const pendingContext = record.enrollmentAuthorized ? 'activation' : 'login';
    await this.journal.record(request, subject, {
      type: 'MFA_ENROLLED',
      details: {
        audience,
        replaced: proof !== null,
        context: record.stage === 'AUTHENTICATED' ? 'settings' : pendingContext,
      },
    });
    await this.journal.record(request, subject, {
      type: 'RECOVERY_CODES_REGENERATED',
      details: { audience, count: 10, reason: 'enrollment' },
    });
    if (record.stage !== 'AUTHENTICATED') return this.#promote(request, reply, session, generation);
    const { csrfToken } = await this.changes.renewAlone(request, reply, session, {
      reason: 'mfa',
      secretChangeGeneration: generation,
    });
    return csrfToken;
  }

  async #promote(
    request: FastifyRequest,
    reply: FastifyReply,
    { audience, record, token }: AuthenticatedAccess,
    generation: number,
  ): Promise<string> {
    const promoted = await this.store.promote({
      token,
      audience,
      stage: 'MFA_ENROLL',
      sessionGeneration: record.generation,
      secretChangeGeneration: generation,
    });
    if (promoted === null) throw this.sessions.lost(reply, audience);
    const { publicId, userId } = promoted.record;
    const { revoked } = promoted;
    await this.changes.revokedAll(request, { audience, userId }, 'mfa', revoked, publicId);
    const { csrfToken } = await this.sessions.completed(request, reply, promoted, {
      via: record.enrollmentAuthorized ? 'activation' : 'password',
      secondFactor: 'enrollment',
      knownDevice: record.knownDevice,
    });
    return csrfToken;
  }
}
