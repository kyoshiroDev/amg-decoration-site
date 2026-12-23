// Enrôlement du TOTP (ADR-0024, section 3) : premier facteur ou remplacement. Le secret n'est stocké
// qu'à la confirmation ; d'ici là, il voyage dans un ticket chiffré, lié au compte et à la session.
// Toute saisie est vérifiée AVANT `INCR₁`, sans rien consommer.
import { Inject, Injectable } from '@nestjs/common';
import type {
  EnrollmentConfirmRequest,
  EnrollmentConfirmResponse,
  EnrollmentStartResponse,
} from '@amg/shared-schemas';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AuthenticatedAccess } from '../access/request-access.js';
import { AUTH_KEYS } from '../config/config.module.js';
import { ApiError } from '../http/api-error.js';
import { CLOCK } from '../infrastructure/tokens.js';
import type { Clock } from '../session/session.types.js';
import { ACCOUNT_STORE, type AccountStore } from './account/account-store.js';
import type { EnrollmentTarget } from './account/secret-change.js';
import { AuthJournal } from './auth-journal.service.js';
import { AuthLimits } from './auth-limits.service.js';
import { EnrollmentCodes, type VerifiedEnrollmentCode } from './enrollment-codes.service.js';
import { EnrollmentCompletion } from './enrollment-completion.service.js';
import { FactorProofs } from './factor-proof.service.js';
import { FactorVerifier, type VerifiedFactor } from './factor-verifier.service.js';
import type { AuthKeys } from './keys/auth-keys.js';
import { WRONG_CODE_MESSAGE } from './mfa.service.js';
import { withRecoveryCodes } from './recovery-code-batch.js';
import { SecretChanges } from './secret-changes.service.js';
import { encryptTotpSecret, openEnrollmentTicket, sealEnrollmentTicket } from './totp-cipher.js';
import { formatTotpSecret, generateTotpSecret, matchTotp, otpauthUri } from './totp.js';

/** Saisies vérifiées, rien de consommé. */
interface Authorization {
  readonly target: EnrollmentTarget;
  readonly proof: VerifiedFactor | null;
  readonly enrollmentCode: VerifiedEnrollmentCode | null;
}

@Injectable()
export class EnrollmentService {
  constructor(
    @Inject(ACCOUNT_STORE) private readonly accounts: AccountStore,
    @Inject(AUTH_KEYS) private readonly keys: AuthKeys,
    @Inject(CLOCK) private readonly now: Clock,
    private readonly limits: AuthLimits,
    private readonly proofs: FactorProofs,
    private readonly factors: FactorVerifier,
    private readonly codes: EnrollmentCodes,
    private readonly changes: SecretChanges,
    private readonly completion: EnrollmentCompletion,
    private readonly journal: AuthJournal,
  ) {}

  async start(
    request: FastifyRequest,
    { audience, record }: AuthenticatedAccess,
  ): Promise<EnrollmentStartResponse> {
    await this.limits.check(request, audience, 'mfa');
    const account = await this.accounts.findById(record.userId);
    if (account === null) throw new ApiError(401);
    const secret = generateTotpSecret();
    const { ticket, expiresAt } = sealEnrollmentTicket(
      this.keys,
      record.userId,
      record.publicId,
      secret,
      this.now(),
    );
    return {
      otpauthUri: otpauthUri(audience, account.email, secret),
      secret: formatTotpSecret(secret),
      ticket,
      expiresAt: new Date(expiresAt).toISOString(),
    };
  }

  async confirm(
    request: FastifyRequest,
    reply: FastifyReply,
    session: AuthenticatedAccess,
    body: EnrollmentConfirmRequest,
  ): Promise<EnrollmentConfirmResponse> {
    const { audience, record } = session;
    const { userId } = record;
    await this.limits.check(request, audience, 'mfa');
    const { ticket } = body;
    const secret = openEnrollmentTicket(this.keys, userId, record.publicId, ticket, this.now());
    if (secret === null) throw new ApiError(400);
    const step = matchTotp(secret, body.code, this.now());
    if (step === null) {
      await this.journal.record(
        request,
        { audience, userId },
        {
          type: 'MFA_FAILED',
          details: { audience, method: 'totp', context: 'enrollment', reason: 'invalid' },
        },
      );
      throw new ApiError(401, { message: WRONG_CODE_MESSAGE });
    }
    const { target, proof, enrollmentCode } = await this.#authorize(request, reply, session, body);

    const refusal = proof === null ? undefined : WRONG_CODE_MESSAGE;
    const generation = await this.changes.begin(reply, session, refusal);
    const encrypted = encryptTotpSecret(this.keys, userId, secret);
    const { outcome, recoveryCodes } = await withRecoveryCodes(this.keys, userId, (hmacs) =>
      this.accounts.enrollFactor({ userId, secret: encrypted, step, recoveryHmacs: hmacs, target }),
    );
    if (outcome.status !== 'done') {
      if (outcome.status === 'proof-refused' && proof !== null) {
        await this.factors.replayed(request, session, proof, 'enrollment');
      }
      throw this.changes.aborted(reply, audience);
    }
    if (enrollmentCode !== null) await this.codes.consumed(enrollmentCode);
    const csrfToken = await this.completion.finish(request, reply, session, {
      generation,
      proof: proof === null || outcome.consumed === null ? null : [proof, outcome.consumed],
    });
    return { stage: 'AUTHENTICATED', csrfToken, recoveryCodes };
  }

  /** Ce que cette session doit prouver pour enrôler : rien n'est encore consommé. */
  async #authorize(
    request: FastifyRequest,
    reply: FastifyReply,
    session: AuthenticatedAccess,
    body: EnrollmentConfirmRequest,
  ): Promise<Authorization> {
    const { audience, record } = session;
    const factor = await this.accounts.confirmedFactor(record.userId);
    const pending = record.stage !== 'AUTHENTICATED';
    if (factor !== null) {
      // Facteur enrôlé entre-temps par une autre session en attente : se reconnecter.
      if (pending) throw new ApiError(409);
      const proof = await this.proofs.require(request, reply, session, body, 'enrollment');
      const previousCiphertext = factor.secretCiphertext;
      const target = { kind: 'replacement', previousCiphertext, proof: proof.proof } as const;
      return { target, proof, enrollmentCode: null };
    }
    // Un admin n'enrôle un premier facteur que pendant sa connexion ou son activation.
    if (audience === 'ADMIN' && !pending) throw new ApiError(409);
    const enrollmentCode =
      audience === 'ADMIN' && !record.enrollmentAuthorized
        ? await this.codes.require(request, session, body.enrollmentCode)
        : null;
    const target = { kind: 'first', enrollmentCodeId: enrollmentCode?.codeId ?? null } as const;
    return { target, proof: null, enrollmentCode };
  }
}
