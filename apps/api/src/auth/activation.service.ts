// Activation d'un compte (ADR-0024, section 7) : le titulaire choisit son mot de passe depuis un lien à
// usage unique. Toute saisie est vérifiée avant `INCR₁` ; un refus ne consomme pas le lien. Les échecs
// du jeton (inconnu, expiré, révoqué, consommé, autre audience, compte désactivé) sont indiscernables.
import { Inject, Injectable } from '@nestjs/common';
import {
  PASSWORD_MIN_LENGTH,
  type ActivationInspectRequest,
  type ActivationInspectResponse,
  type ActivationRequest,
  type AuthStepResponse,
  type SessionAudience,
} from '@amg/shared-schemas';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { ApiError } from '../http/api-error.js';
import { PasswordRejectedError } from '../http/password-rejected.js';
import { AUTH_IPV6_PREFIX, ipKey } from '../http/rate-limit.js';
import { ARGON2_QUEUE, PASSWORD_HASHER, PASSWORD_POLICY } from './password/password.module.js';
import type { Argon2Queue } from './password/argon2-queue.js';
import type { PasswordHasher } from './password/password-hasher.js';
import type { PasswordPolicy } from './password/password-policy.service.js';
import { SESSION_STORE } from '../infrastructure/tokens.js';
import type { SessionStage, SessionStore } from '../session/session.types.js';
import { ACCOUNT_STORE, type AccountStore } from './account/account-store.js';
import type { ActivationLink } from './account/activation.js';
import { ActivationCodes, requiresEnrollmentCode } from './activation-code.service.js';
import { activationTokenHash } from './activation-tokens.js';
import { AuthJournal } from './auth-journal.service.js';
import { AuthLimits } from './auth-limits.service.js';
import { AuthSessions } from './auth-sessions.service.js';
import { SecretChanges } from './secret-changes.service.js';

export const INVALID_LINK_MESSAGE = "Lien d'activation invalide ou expiré";

/** Activation validée en base. */
interface Activated {
  readonly link: ActivationLink;
  readonly passwordHash: string;
  readonly enrollmentCode: boolean;
}

@Injectable()
export class ActivationService {
  constructor(
    @Inject(ACCOUNT_STORE) private readonly accounts: AccountStore,
    @Inject(SESSION_STORE) private readonly store: SessionStore,
    @Inject(ARGON2_QUEUE) private readonly queue: Argon2Queue,
    @Inject(PASSWORD_HASHER) private readonly hasher: PasswordHasher,
    @Inject(PASSWORD_POLICY) private readonly policy: PasswordPolicy,
    private readonly limits: AuthLimits,
    private readonly codes: ActivationCodes,
    private readonly sessions: AuthSessions,
    private readonly changes: SecretChanges,
    private readonly journal: AuthJournal,
  ) {}

  /** De quoi afficher le bon formulaire ; ne consomme rien. */
  async inspect(
    request: FastifyRequest,
    audience: SessionAudience,
    { token }: ActivationInspectRequest,
  ): Promise<ActivationInspectResponse> {
    await this.limits.check(request, audience, 'activation');
    const link = await this.accounts.findActivationLink(activationTokenHash(token), audience);
    if (link === null) throw await this.#invalid(request, audience);
    return {
      enrollmentCodeRequired: requiresEnrollmentCode(link),
      passwordMinLength: PASSWORD_MIN_LENGTH[audience],
    };
  }

  async activate(
    request: FastifyRequest,
    reply: FastifyReply,
    audience: SessionAudience,
    { token, password, enrollmentCode }: ActivationRequest,
  ): Promise<AuthStepResponse> {
    await this.limits.check(request, audience, 'activation');
    const tokenHash = activationTokenHash(token);
    const link = await this.accounts.findActivationLink(tokenHash, audience);
    if (link === null) throw await this.#invalid(request, audience);
    const { id: userId, email, displayName } = link.account;
    const codeRequired = requiresEnrollmentCode(link);
    const reasons = this.policy.reasons(password, { audience, email, displayName });
    if (reasons.length > 0 || (codeRequired && enrollmentCode === undefined)) {
      const missing = codeRequired && enrollmentCode === undefined;
      throw new PasswordRejectedError(missing ? [...reasons, 'enrollment_code_required'] : reasons);
    }
    let enrollmentCodeId: string | null = null;
    if (codeRequired && enrollmentCode !== undefined) {
      enrollmentCodeId = await this.codes.verify(request, link, tokenHash, enrollmentCode);
      if (enrollmentCodeId === null) throw await this.#invalid(request, audience);
    }
    const passwordHash = await this.#hash(password);

    await this.store.bumpGeneration(userId, audience);
    const outcome = await this.accounts.activate({
      tokenHash,
      userId,
      audience,
      passwordHash,
      enrollmentCodeId,
    });
    if (outcome.status === 'link-refused') throw await this.#invalid(request, audience);
    if (outcome.status === 'enrollment-refused') throw this.codes.wrong();
    return this.#open(request, reply, { link, passwordHash, enrollmentCode: codeRequired });
  }

  /** Compte activé : tout est révoqué, puis une session neuve est ouverte. */
  async #open(
    request: FastifyRequest,
    reply: FastifyReply,
    { link, passwordHash, enrollmentCode }: Activated,
  ): Promise<AuthStepResponse> {
    const { purpose, account } = link;
    const { id: userId, role: audience } = account;
    const subject = { audience, userId };
    await this.sessions.revokePresented(request, audience);
    const revoked = await this.store.revokeAll(userId, audience);
    // Lue APRÈS la révocation : la session neuve porte la génération courante.
    const generation = await this.store.generation(userId, audience);
    await this.journal.record(request, subject, {
      type: 'ACTIVATION_LINK_CONSUMED',
      details: { audience, purpose, enrollmentCode },
    });
    await this.journal.record(request, subject, {
      type: 'PASSWORD_CHANGED',
      details: { audience, via: 'activation' },
    });
    await this.changes.revokedAll(request, subject, 'activation', revoked, null);
    // Désactivation ou autre changement de mot de passe validé depuis la transaction : la relecture
    // le voit, ou sa propre révocation périme la génération lue ci-dessus.
    const current = await this.accounts.findById(userId);
    if (current?.status !== 'ACTIVE' || current.passwordHash !== passwordHash) {
      throw new ApiError(401);
    }
    const step = await this.sessions.open(request, reply, {
      ...subject,
      stage: await this.#stage(audience, userId),
      generation,
      enrollmentAuthorized: audience === 'ADMIN',
      means: { via: 'activation', secondFactor: 'none', knownDevice: false },
    });
    if (step === null) throw new ApiError(401);
    return step;
  }

  /**
   * Un facteur encore en place (`PASSWORD_RESET`) est toujours demandé, admin compris : le lien ne le
   * remplace jamais.
   */
  async #stage(audience: SessionAudience, userId: string): Promise<SessionStage> {
    if ((await this.accounts.confirmedFactor(userId)) !== null) return 'MFA_REQUIRED';
    return audience === 'ADMIN' ? 'MFA_ENROLL' : 'AUTHENTICATED';
  }

  async #hash(password: string): Promise<string> {
    const slot = this.queue.acquire();
    try {
      return await this.hasher.hash(slot, password);
    } finally {
      slot.release();
    }
  }

  /** Réponse unique de tous les échecs du jeton ; une ligne au journal par IP et par 10 minutes. */
  async #invalid(request: FastifyRequest, audience: SessionAudience): Promise<ApiError> {
    const key = `activation-token:${ipKey(request, AUTH_IPV6_PREFIX)}`;
    await this.journal.recordAnonymousOnce(key, request, null, false, {
      type: 'ACCESS_DENIED',
      details: { audience, reason: 'activation-token' },
    });
    return new ApiError(400, { message: INVALID_LINK_MESSAGE });
  }
}
