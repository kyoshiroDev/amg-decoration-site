// Ré-authentification (ADR-0024, section 6) : mot de passe, puis second facteur s'il y en a un
// (toujours pour l'admin). Le second facteur n'est vérifié, et son code consommé, que si le mot de
// passe est juste. Un seul refus, quel que soit le facteur en cause ; 5 essais ratés ferment la
// session.
import { Inject, Injectable } from '@nestjs/common';
import type { ReauthRequest, ReauthResponse } from '@amg/shared-schemas';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AuthenticatedAccess } from '../access/request-access.js';
import { setSessionCookie } from '../access/session-cookies.js';
import { SESSION_STORE } from '../infrastructure/tokens.js';
import { deriveCsrfToken } from '../session/session-token.js';
import { recentAuthUntil, type SessionStore } from '../session/session.types.js';
import { ACCOUNT_STORE, type AccountStore } from './account/account-store.js';
import { AuthLimits } from './auth-limits.service.js';
import { AuthSessions } from './auth-sessions.service.js';
import { FactorVerifier } from './factor-verifier.service.js';
import type { Argon2Queue, Argon2Slot } from './password/argon2-queue.js';
import type { PasswordHasher } from './password/password-hasher.js';
import { assertPasswordInput } from './password/password-input.js';
import { ARGON2_QUEUE, PASSWORD_HASHER } from './password/password.module.js';
import { SessionAttempts } from './session-attempts.service.js';

export const REAUTH_REFUSED_MESSAGE = 'Ré-authentification refusée';
/** La rotation d'une ré-authentification réussie remet elle-même les essais à zéro. */
const RULES = { refusal: REAUTH_REFUSED_MESSAGE, onSuccess: 'left' } as const;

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
    private readonly attempts: SessionAttempts,
  ) {}

  async reauthenticate(
    request: FastifyRequest,
    reply: FastifyReply,
    session: AuthenticatedAccess,
    body: ReauthRequest,
  ): Promise<ReauthResponse> {
    assertPasswordInput(body.password);
    const { audience, record, token } = session;
    await this.limits.check(request, audience, 'mfa');
    // Place dans la file AVANT la réservation de l'essai (file pleine : 503, rien n'est compté).
    const slot = this.queue.acquire();
    try {
      await this.attempts.guarded(
        request,
        reply,
        session,
        RULES,
        async () =>
          (await this.#password(slot, record.userId, body.password)) &&
          (await this.#secondFactor(request, session, body)),
      );
    } finally {
      slot.release();
    }
    const rotated = await this.store.rotate(token, audience, { reauthenticated: true });
    if (rotated === null) throw this.sessions.lost(reply, audience, REAUTH_REFUSED_MESSAGE);
    setSessionCookie(reply, audience, rotated.token);
    return {
      csrfToken: deriveCsrfToken(rotated.token),
      recentAuthUntil: new Date(recentAuthUntil(rotated.record)).toISOString(),
    };
  }

  /** La place est rendue dès la fin du calcul, sans attendre le second facteur. */
  async #password(slot: Argon2Slot, userId: string, password: string): Promise<boolean> {
    const account = await this.accounts.findById(userId);
    const phc = account?.status === 'ACTIVE' ? account.passwordHash : null;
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
