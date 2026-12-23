// Preuve du facteur en place exigée dans la requête même (ADR-0024, section 3 ; ASVS 7.5.3) :
// remplacement ou retrait du TOTP, régénération des codes de secours. Vérifiée sans rien consommer :
// un code faux laisse la génération et toutes les autres sessions intactes.
import { Injectable } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AuthenticatedAccess } from '../access/request-access.js';
import { ApiError, tooManyRequests } from '../http/api-error.js';
import { AuthSessions } from './auth-sessions.service.js';
import {
  FactorVerifier,
  type FactorContext,
  type SubmittedCode,
  type VerifiedFactor,
} from './factor-verifier.service.js';
import { WRONG_CODE_MESSAGE } from './mfa.service.js';

export interface SubmittedProof {
  readonly currentCode?: string | undefined;
  readonly recoveryCode?: string | undefined;
}

function submittedCode({ currentCode, recoveryCode }: SubmittedProof): SubmittedCode {
  if (currentCode !== undefined) return { method: 'totp', code: currentCode };
  if (recoveryCode !== undefined) return { method: 'recovery', code: recoveryCode };
  throw new ApiError(400);
}

@Injectable()
export class FactorProofs {
  constructor(
    private readonly factors: FactorVerifier,
    private readonly sessions: AuthSessions,
  ) {}

  /** Preuve vérifiée ; sinon 400 (absente), 429 (compteur bloqué) ou 401 (échec compté). */
  async require(
    request: FastifyRequest,
    reply: FastifyReply,
    session: AuthenticatedAccess,
    submitted: SubmittedProof,
    context: FactorContext,
  ): Promise<VerifiedFactor> {
    const check = await this.factors.check(request, session, submittedCode(submitted), context);
    if (check.status === 'verified') return check;
    if (check.status === 'locked') throw tooManyRequests(check.retryAfterMs);
    await this.sessions.countFailure(request, reply, session);
    throw new ApiError(401, { message: WRONG_CODE_MESSAGE });
  }
}
