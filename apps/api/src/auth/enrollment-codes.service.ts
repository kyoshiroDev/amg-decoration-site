// Code d'enrôlement exigé d'un admin sans facteur (ADR-0024, section 3) : comparé sans être consommé ;
// 5 essais faux au plus par code, puis le code vivant est révoqué (`issue-enrollment-code` en rend un
// autre). Le compteur n'est effacé qu'APRÈS la révocation : jamais un 6e essai du même code.
import { Inject, Injectable } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import type { AuthenticatedAccess } from '../access/request-access.js';
import { AUTH_KEYS } from '../config/config.module.js';
import { ApiError, tooManyRequests } from '../http/api-error.js';
import { ACCOUNT_STORE, type AccountStore } from './account/account-store.js';
import { AuthJournal, lockedEvent } from './auth-journal.service.js';
import { codeHmac, matchCode } from './crockford-codes.js';
import type { AuthKeys } from './keys/auth-keys.js';
import { AuthThrottle, type Reservation } from './throttle/auth-throttle.service.js';
import { enrollmentTargets } from './throttle/lock-policies.js';

export const WRONG_ENROLLMENT_CODE_MESSAGE = "Code d'enrôlement incorrect";

export interface VerifiedEnrollmentCode {
  readonly codeId: string;
  readonly reservation: Extract<Reservation, { status: 'admitted' }>;
}

@Injectable()
export class EnrollmentCodes {
  constructor(
    @Inject(ACCOUNT_STORE) private readonly accounts: AccountStore,
    @Inject(AUTH_KEYS) private readonly keys: AuthKeys,
    private readonly throttle: AuthThrottle,
    private readonly journal: AuthJournal,
  ) {}

  async require(
    request: FastifyRequest,
    { audience, record }: AuthenticatedAccess,
    code: string | undefined,
  ): Promise<VerifiedEnrollmentCode> {
    if (code === undefined) throw new ApiError(400);
    const { userId } = record;
    const subject = { audience, userId };
    const live = await this.accounts.liveEnrollmentCode(userId);
    const reservation = await this.throttle.reserve(enrollmentTargets(audience, userId));
    if (reservation.status === 'locked') throw tooManyRequests(reservation.retryAfterMs);
    const hmac = codeHmac(this.keys, 'enrollment', userId, code);
    const codeId = matchCode(live === null ? [] : [live], hmac);
    if (codeId !== null) return { codeId, reservation };

    await this.journal.record(request, subject, {
      type: 'MFA_FAILED',
      details: { audience, method: 'enrollment', context: 'enrollment', reason: 'invalid' },
    });
    if (reservation.locked.length > 0) {
      if (live !== null) await this.accounts.revokeEnrollmentCode(live.id);
      for (const counter of reservation.locked) {
        await this.journal.record(request, subject, lockedEvent(audience, 'enrollment', counter));
      }
      await this.throttle.succeeded(reservation);
      this.throttle.alertLocked(request, audience, userId);
    }
    throw new ApiError(401, { message: WRONG_ENROLLMENT_CODE_MESSAGE });
  }

  /** Code consommé : ses essais ne comptent plus. */
  consumed({ reservation }: VerifiedEnrollmentCode): Promise<void> {
    return this.throttle.succeeded(reservation);
  }
}
