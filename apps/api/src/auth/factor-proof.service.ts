// Preuve du facteur en place exigée dans la requête même (ADR-0024, section 3 ; ASVS 7.5.3) :
// remplacement ou retrait du TOTP, régénération des codes de secours. Vérifiée sans rien consommer :
// un code faux laisse la génération et toutes les autres sessions intactes.
import { Injectable } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AuthenticatedAccess } from '../access/request-access.js';
import { ApiError, tooManyRequests } from '../http/api-error.js';
import {
  FactorVerifier,
  type FactorContext,
  type SubmittedCode,
  type VerifiedFactor,
} from './factor-verifier.service.js';
import { WRONG_CODE_MESSAGE } from './mfa.service.js';
import { SessionAttempts } from './session-attempts.service.js';

/** Un code juste rend son essai ; il n'efface pas les échecs du mot de passe dans la session. */
const RULES = { refusal: WRONG_CODE_MESSAGE, onSuccess: 'released' } as const;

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
    private readonly attempts: SessionAttempts,
  ) {}

  /** Preuve vérifiée ; sinon 400 (absente), 429 (compteur bloqué) ou 401 (échec compté). */
  require(
    request: FastifyRequest,
    reply: FastifyReply,
    session: AuthenticatedAccess,
    submitted: SubmittedProof,
    context: FactorContext,
  ): Promise<VerifiedFactor> {
    const code = submittedCode(submitted);
    return this.attempts.guarded(request, reply, session, RULES, async () => {
      const check = await this.factors.check(request, session, code, context);
      if (check.status === 'locked') throw tooManyRequests(check.retryAfterMs);
      return check.status === 'verified' && check;
    });
  }
}
