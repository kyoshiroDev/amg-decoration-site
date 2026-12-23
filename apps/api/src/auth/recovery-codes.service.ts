// Régénération des codes de secours (ADR-0024, section 3) : ré-authentification récente et preuve du
// facteur dans la requête. La session tourne AVANT la transaction : une session révoquée entre-temps
// ne modifie rien.
import { Inject, Injectable } from '@nestjs/common';
import type { FactorProofRequest, RecoveryCodesResponse } from '@amg/shared-schemas';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AuthenticatedAccess } from '../access/request-access.js';
import { setSessionCookie } from '../access/session-cookies.js';
import { AUTH_KEYS } from '../config/config.module.js';
import { ApiError } from '../http/api-error.js';
import { SESSION_STORE } from '../infrastructure/tokens.js';
import { deriveCsrfToken } from '../session/session-token.js';
import type { SessionStore } from '../session/session.types.js';
import { ACCOUNT_STORE, type AccountStore } from './account/account-store.js';
import { AuthJournal } from './auth-journal.service.js';
import { AuthLimits } from './auth-limits.service.js';
import { AuthSessions } from './auth-sessions.service.js';
import { FactorProofs } from './factor-proof.service.js';
import { FactorVerifier } from './factor-verifier.service.js';
import type { AuthKeys } from './keys/auth-keys.js';
import { WRONG_CODE_MESSAGE } from './mfa.service.js';
import { withRecoveryCodes } from './recovery-code-batch.js';

@Injectable()
export class RecoveryCodesService {
  constructor(
    @Inject(ACCOUNT_STORE) private readonly accounts: AccountStore,
    @Inject(SESSION_STORE) private readonly store: SessionStore,
    @Inject(AUTH_KEYS) private readonly keys: AuthKeys,
    private readonly limits: AuthLimits,
    private readonly proofs: FactorProofs,
    private readonly factors: FactorVerifier,
    private readonly sessions: AuthSessions,
    private readonly journal: AuthJournal,
  ) {}

  async regenerate(
    request: FastifyRequest,
    reply: FastifyReply,
    session: AuthenticatedAccess,
    body: FactorProofRequest,
  ): Promise<RecoveryCodesResponse> {
    const { audience, record, token } = session;
    const { userId } = record;
    await this.limits.check(request, audience, 'mfa');
    if ((await this.accounts.confirmedFactor(userId)) === null) throw new ApiError(409);
    const verified = await this.proofs.require(request, reply, session, body, 'regenerate');

    const rotated = await this.store.rotate(token, audience);
    if (rotated === null) throw this.sessions.lost(reply, audience, WRONG_CODE_MESSAGE);
    setSessionCookie(reply, audience, rotated.token);
    const { outcome, recoveryCodes } = await withRecoveryCodes(this.keys, userId, (hmacs) =>
      this.accounts.regenerateRecoveryCodes({
        userId,
        proof: verified.proof,
        recoveryHmacs: hmacs,
      }),
    );
    if (outcome.status === 'proof-refused') {
      await this.factors.replayed(request, session, verified, 'regenerate');
    }
    if (outcome.status !== 'done' || outcome.consumed === null) throw new ApiError(409);
    await this.factors.succeeded(request, session, verified, outcome.consumed, 'regenerate');
    await this.journal.record(
      request,
      { audience, userId },
      {
        type: 'RECOVERY_CODES_REGENERATED',
        details: { audience, count: 10, reason: 'regenerate' },
      },
    );
    return { csrfToken: deriveCsrfToken(rotated.token), recoveryCodes };
  }
}
