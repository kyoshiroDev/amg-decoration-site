// Changement de mot de passe (ADR-0024, section 6) : l'actuel est exigé en plus de la
// ré-authentification récente (ASVS 6.2.3). Toutes les autres sessions sont fermées.
import { Inject, Injectable } from '@nestjs/common';
import type { PasswordChangeRequest, RotatedSessionResponse } from '@amg/shared-schemas';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AuthenticatedAccess } from '../access/request-access.js';
import { ApiError } from '../http/api-error.js';
import { PasswordRejectedError } from '../http/password-rejected.js';
import { ACCOUNT_STORE, type AccountStore } from './account/account-store.js';
import { AuthJournal } from './auth-journal.service.js';
import { AuthLimits } from './auth-limits.service.js';
import { AuthSessions } from './auth-sessions.service.js';
import type { Argon2Queue } from './password/argon2-queue.js';
import type { PasswordHasher } from './password/password-hasher.js';
import type { PasswordPolicy } from './password/password-policy.service.js';
import { ARGON2_QUEUE, PASSWORD_HASHER, PASSWORD_POLICY } from './password/password.module.js';
import { REAUTH_REFUSED_MESSAGE } from './reauth.service.js';
import { SecretChanges } from './secret-changes.service.js';

@Injectable()
export class PasswordChangeService {
  constructor(
    @Inject(ACCOUNT_STORE) private readonly accounts: AccountStore,
    @Inject(ARGON2_QUEUE) private readonly queue: Argon2Queue,
    @Inject(PASSWORD_HASHER) private readonly hasher: PasswordHasher,
    @Inject(PASSWORD_POLICY) private readonly policy: PasswordPolicy,
    private readonly limits: AuthLimits,
    private readonly sessions: AuthSessions,
    private readonly changes: SecretChanges,
    private readonly journal: AuthJournal,
  ) {}

  async change(
    request: FastifyRequest,
    reply: FastifyReply,
    session: AuthenticatedAccess,
    { currentPassword, newPassword }: PasswordChangeRequest,
  ): Promise<RotatedSessionResponse> {
    const { audience, record } = session;
    const { userId } = record;
    await this.limits.check(request, audience, 'mfa');
    const account = await this.accounts.findById(userId);
    if (account?.status !== 'ACTIVE' || account.passwordHash === null) throw new ApiError(401);
    const { email, displayName, passwordHash } = account;
    const reasons = this.policy.reasons(newPassword, {
      audience,
      email,
      displayName,
      currentPassword,
    });
    if (reasons.length > 0) throw new PasswordRejectedError(reasons);
    const next = await this.#hashIfCurrent(passwordHash, currentPassword, newPassword);
    if (next === null) {
      await this.sessions.countFailure(request, reply, session);
      throw new ApiError(401, { message: REAUTH_REFUSED_MESSAGE });
    }

    const generation = await this.changes.begin(reply, session);
    if (!(await this.accounts.changePassword(userId, passwordHash, next))) {
      throw this.changes.aborted(reply, audience);
    }
    await this.journal.record(
      request,
      { audience, userId },
      { type: 'PASSWORD_CHANGED', details: { audience, via: 'settings' } },
    );
    const { csrfToken } = await this.changes.renewAlone(request, reply, session, {
      reason: 'password',
      secretChangeGeneration: generation,
    });
    return { csrfToken };
  }

  /** Nouvelle empreinte, dans une seule place de la file ; `null` : mot de passe actuel faux. */
  async #hashIfCurrent(phc: string, current: string, next: string): Promise<string | null> {
    const slot = this.queue.acquire();
    try {
      if (!(await this.hasher.verify(slot, phc, current))) return null;
      return await this.hasher.hash(slot, next);
    } finally {
      slot.release();
    }
  }
}
