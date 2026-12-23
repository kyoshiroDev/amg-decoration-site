// Ré-authentification (ADR-0024, section 6) : mot de passe, puis second facteur s'il y en a un
// (toujours pour l'admin). Le second facteur n'est vérifié, et son code consommé, que si le mot de
// passe est juste. Un seul refus, quel que soit le facteur en cause ; 5 échecs ferment la session.
import { Inject, Injectable } from '@nestjs/common';
import type { ReauthRequest, ReauthResponse } from '@amg/shared-schemas';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AuthenticatedAccess } from '../access/request-access.js';
import { setSessionCookie } from '../access/session-cookies.js';
import { ApiError } from '../http/api-error.js';
import { SESSION_STORE } from '../infrastructure/tokens.js';
import { deriveCsrfToken } from '../session/session-token.js';
import { recentAuthUntil, type SessionStore } from '../session/session.types.js';
import { ACCOUNT_STORE, type AccountStore } from './account/account-store.js';
import { AuthLimits } from './auth-limits.service.js';
import { AuthSessions } from './auth-sessions.service.js';
import { FactorVerifier } from './factor-verifier.service.js';
import type { Argon2Queue } from './password/argon2-queue.js';
import type { PasswordHasher } from './password/password-hasher.js';
import { ARGON2_QUEUE, PASSWORD_HASHER } from './password/password.module.js';

export const REAUTH_REFUSED_MESSAGE = 'Ré-authentification refusée';

@Injectable()
export class ReauthService {
  constructor(
    @Inject(ACCOUNT_STORE) private readonly accounts: AccountStore,
    @Inject(SESSION_STORE) private readonly store: SessionStore,
    @Inject(ARGON2_QUEUE) private readonly queue: Argon2Queue,
    @Inject(PASSWORD_HASHER) private readonly hasher: PasswordHasher,
    private readonly limits: AuthLimits,
    private readonly factors: FactorVerifier,
    private readonly sessions: AuthSessions,
  ) {}

  async reauthenticate(
    request: FastifyRequest,
    reply: FastifyReply,
    session: AuthenticatedAccess,
    body: ReauthRequest,
  ): Promise<ReauthResponse> {
    const { audience, record, token } = session;
    await this.limits.check(request, audience, 'mfa');
    const accepted =
      (await this.#password(record.userId, body.password)) &&
      (await this.#secondFactor(request, session, body));
    if (!accepted) {
      await this.sessions.countFailure(request, reply, session);
      throw new ApiError(401, { message: REAUTH_REFUSED_MESSAGE });
    }
    const rotated = await this.store.rotate(token, audience, { reauthenticated: true });
    if (rotated === null) throw this.sessions.lost(reply, audience);
    setSessionCookie(reply, audience, rotated.token);
    return {
      csrfToken: deriveCsrfToken(rotated.token),
      recentAuthUntil: new Date(recentAuthUntil(rotated.record)).toISOString(),
    };
  }

  async #password(userId: string, password: string): Promise<boolean> {
    const account = await this.accounts.findById(userId);
    const phc = account?.status === 'ACTIVE' ? account.passwordHash : null;
    const slot = this.queue.acquire();
    try {
      return await this.hasher.verify(slot, phc, password);
    } finally {
      slot.release();
    }
  }

  /** Facteur exigé de l'admin et de tout compte qui en a un ; compteur bloqué : même refus. */
  async #secondFactor(
    request: FastifyRequest,
    session: AuthenticatedAccess,
    { totpCode, recoveryCode }: ReauthRequest,
  ): Promise<boolean> {
    const factor = await this.accounts.confirmedFactor(session.record.userId);
    if (factor === null) return session.audience !== 'ADMIN';
    const method = totpCode === undefined ? 'recovery' : 'totp';
    const code = totpCode ?? recoveryCode;
    if (code === undefined) return false;
    const check = await this.factors.check(request, session, { method, code }, 'reauth');
    if (check.status !== 'verified') return false;
    return this.factors.consume(request, session, check, 'reauth');
  }
}
