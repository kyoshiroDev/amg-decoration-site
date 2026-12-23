// Retrait du TOTP par un client (ADR-0024, section 3) : ré-authentification récente ET preuve du
// facteur dans la requête. Sans route pour l'admin, qui ne peut que remplacer son facteur.
import { Inject, Injectable } from '@nestjs/common';
import type { FactorProofRequest, RotatedSessionResponse } from '@amg/shared-schemas';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AuthenticatedAccess } from '../access/request-access.js';
import { ApiError } from '../http/api-error.js';
import { ACCOUNT_STORE, type AccountStore } from './account/account-store.js';
import { AuthJournal } from './auth-journal.service.js';
import { AuthLimits } from './auth-limits.service.js';
import { FactorProofs } from './factor-proof.service.js';
import { FactorVerifier } from './factor-verifier.service.js';
import { WRONG_CODE_MESSAGE } from './mfa.service.js';
import { SecretChanges } from './secret-changes.service.js';

@Injectable()
export class FactorRemovalService {
  constructor(
    @Inject(ACCOUNT_STORE) private readonly accounts: AccountStore,
    private readonly limits: AuthLimits,
    private readonly proofs: FactorProofs,
    private readonly factors: FactorVerifier,
    private readonly changes: SecretChanges,
    private readonly journal: AuthJournal,
  ) {}

  async disable(
    request: FastifyRequest,
    reply: FastifyReply,
    session: AuthenticatedAccess,
    body: FactorProofRequest,
  ): Promise<RotatedSessionResponse> {
    const { audience, record } = session;
    const { userId } = record;
    // Seconde barrière : la route n'existe que sur l'hôte des clients.
    if (audience !== 'CLIENT') throw new ApiError(404);
    await this.limits.check(request, audience, 'mfa');
    if ((await this.accounts.confirmedFactor(userId)) === null) throw new ApiError(409);
    const verified = await this.proofs.require(request, reply, session, body, 'disable');

    const generation = await this.changes.begin(reply, session, WRONG_CODE_MESSAGE);
    const outcome = await this.accounts.disableFactor(userId, verified.proof);
    if (outcome.status !== 'done' || outcome.consumed === null) {
      if (outcome.status === 'proof-refused') {
        await this.factors.replayed(request, session, verified, 'disable');
      }
      throw this.changes.aborted(reply, audience);
    }
    await this.factors.succeeded(request, session, verified, outcome.consumed, 'disable');
    await this.journal.record(
      request,
      { audience, userId },
      { type: 'MFA_RESET', details: { audience, by: 'self', verified: null } },
    );
    const { csrfToken } = await this.changes.renewAlone(request, reply, session, {
      reason: 'mfa',
      secretChangeGeneration: generation,
    });
    return { csrfToken };
  }
}
