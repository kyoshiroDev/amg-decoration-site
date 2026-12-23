// Code d'enrôlement exigé avec un lien d'activation (ADR-0024, sections 3 et 7) : compte admin, ou
// lien `MFA_RESET` (le lien seul ne reprend pas un compte qui avait un TOTP). Comparé sans être
// consommé ; au 5e essai faux, c'est le LIEN qui est révoqué.
import { Inject, Injectable } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { AUTH_KEYS } from '../config/config.module.js';
import { ApiError } from '../http/api-error.js';
import { ACCOUNT_STORE, type AccountStore } from './account/account-store.js';
import type { ActivationLink } from './account/activation.js';
import { AuthJournal, lockedEvent } from './auth-journal.service.js';
import { codeHmac, matchCode } from './crockford-codes.js';
import { WRONG_ENROLLMENT_CODE_MESSAGE } from './enrollment-codes.service.js';
import type { AuthKeys } from './keys/auth-keys.js';
import { AuthThrottle } from './throttle/auth-throttle.service.js';
import { enrollmentLinkTargets } from './throttle/lock-policies.js';

export function requiresEnrollmentCode({ account, purpose }: ActivationLink): boolean {
  return account.role === 'ADMIN' || purpose === 'MFA_RESET';
}

@Injectable()
export class ActivationCodes {
  constructor(
    @Inject(ACCOUNT_STORE) private readonly accounts: AccountStore,
    @Inject(AUTH_KEYS) private readonly keys: AuthKeys,
    private readonly throttle: AuthThrottle,
    private readonly journal: AuthJournal,
  ) {}

  /** Identifiant du code vérifié ; `null` : lien déjà épuisé par 5 essais faux. */
  async verify(
    request: FastifyRequest,
    link: ActivationLink,
    tokenHash: Buffer,
    code: string,
  ): Promise<string | null> {
    const { id: userId, role: audience } = link.account;
    const subject = { audience, userId };
    const live = await this.accounts.liveEnrollmentCode(userId);
    const targets = enrollmentLinkTargets(audience, tokenHash, link.remainingMs);
    const reservation = await this.throttle.reserve(targets);
    if (reservation.status === 'locked') return null;
    const hmac = codeHmac(this.keys, 'enrollment', userId, code);
    const codeId = matchCode(live === null ? [] : [live], hmac);
    if (codeId !== null) return codeId;

    await this.journal.record(request, subject, {
      type: 'MFA_FAILED',
      details: { audience, method: 'enrollment', context: 'activation', reason: 'invalid' },
    });
    if (reservation.locked.length > 0) {
      const revoked = await this.accounts.revokeActivationLink(link.id);
      for (const counter of reservation.locked) {
        await this.journal.record(request, subject, lockedEvent(audience, 'enrollment', counter));
      }
      if (revoked) {
        await this.journal.record(request, subject, {
          type: 'ACTIVATION_LINK_REVOKED',
          details: { audience, purpose: link.purpose, by: 'enrollment-attempts' },
        });
      }
      this.throttle.alertLocked(request, audience, userId);
    }
    throw this.wrong();
  }

  wrong(): ApiError {
    return new ApiError(401, { message: WRONG_ENROLLMENT_CODE_MESSAGE });
  }
}
