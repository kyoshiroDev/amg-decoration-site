// Second facteur d'une connexion en cours (ADR-0024, section 2) : code TOTP ou code de secours, puis
// promotion de la session en attente. État d'une session en attente (`auth/status`).
import { Inject, Injectable } from '@nestjs/common';
import type { AuthStatusResponse, AuthStepResponse } from '@amg/shared-schemas';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AuthenticatedAccess } from '../access/request-access.js';
import { ApiError, tooManyRequests } from '../http/api-error.js';
import { SESSION_STORE } from '../infrastructure/tokens.js';
import { deriveCsrfToken } from '../session/session-token.js';
import { idleExpiresAt, type SessionStore } from '../session/session.types.js';
import { AuthLimits } from './auth-limits.service.js';
import { AuthSessions } from './auth-sessions.service.js';
import { FactorVerifier, type SubmittedCode } from './factor-verifier.service.js';
import { SessionAttempts } from './session-attempts.service.js';

export const WRONG_CODE_MESSAGE = 'Code incorrect';
/** La promotion ouvre une session neuve, sans essai compté. */
const RULES = { refusal: WRONG_CODE_MESSAGE, onSuccess: 'left' } as const;

@Injectable()
export class MfaService {
  constructor(
    @Inject(SESSION_STORE) private readonly store: SessionStore,
    private readonly limits: AuthLimits,
    private readonly factors: FactorVerifier,
    private readonly sessions: AuthSessions,
    private readonly attempts: SessionAttempts,
  ) {}

  async verify(
    request: FastifyRequest,
    reply: FastifyReply,
    session: AuthenticatedAccess,
    submitted: SubmittedCode,
  ): Promise<AuthStepResponse> {
    const { audience, record, token } = session;
    await this.limits.check(request, audience, 'mfa');
    await this.attempts.guarded(request, reply, session, RULES, async () => {
      const check = await this.factors.check(request, session, submitted, 'login');
      if (check.status === 'locked') throw tooManyRequests(check.retryAfterMs);
      return check.status === 'verified' && this.factors.consume(request, session, check, 'login');
    });
    const promoted = await this.store.promote({
      token,
      audience,
      stage: 'MFA_REQUIRED',
      sessionGeneration: record.generation,
    });
    if (promoted === null) throw this.sessions.lost(reply, audience, WRONG_CODE_MESSAGE);
    return this.sessions.completed(request, reply, promoted, {
      via: 'password',
      secondFactor: submitted.method,
      knownDevice: record.knownDevice,
    });
  }

  status(session: AuthenticatedAccess): AuthStatusResponse {
    const { record, audience } = session;
    if (record.stage === 'AUTHENTICATED') throw new ApiError(401);
    return {
      stage: record.stage,
      csrfToken: deriveCsrfToken(session.token),
      expiresAt: new Date(idleExpiresAt(record)).toISOString(),
      enrollmentCodeRequired:
        audience === 'ADMIN' && record.stage === 'MFA_ENROLL' && !record.enrollmentAuthorized,
    };
  }
}
