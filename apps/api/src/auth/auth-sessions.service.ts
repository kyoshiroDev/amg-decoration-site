// Ouverture et renouvellement des sessions de l'authentification (ADR-0024, sections 1, 2 et 4) :
// cookies, témoin d'appareil, événements de fin de connexion. Les jetons ne vont que dans les cookies.
import { Inject, Injectable } from '@nestjs/common';
import type { AuthStepResponse } from '@amg/shared-schemas';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { deviceCookie, setDeviceCookie } from '../access/device-cookies.js';
import { clearPreSessionCookie } from '../access/pre-session.js';
import type { AuthenticatedAccess } from '../access/request-access.js';
import {
  SESSION_COOKIE_NAMES,
  clearSessionCookie,
  setSessionCookie,
} from '../access/session-cookies.js';
import { ApiError, tooManyRequests } from '../http/api-error.js';
import { clientIp, deviceLabel, networkPrefix } from '../http/client-info.js';
import { DEVICE_STORE, SESSION_STORE } from '../infrastructure/tokens.js';
import { SessionRoutes } from '../session/session-routes.service.js';
import { deriveCsrfToken, isSessionToken } from '../session/session-token.js';
import type {
  CreatedSession,
  SessionAudience,
  SessionStage,
  SessionStore,
} from '../session/session.types.js';
import { ACCOUNT_STORE, type AccountStore } from './account/account-store.js';
import { AuthJournal, type Subject } from './auth-journal.service.js';
import type { DeviceWitness } from './throttle/lock-policies.js';
import type { DeviceStore } from './throttle/throttle.types.js';

/** Manière dont l'authentification complète a été obtenue (`LOGIN_SUCCEEDED`). */
export interface LoginMeans {
  readonly via: 'password' | 'activation';
  readonly secondFactor: 'none' | 'totp' | 'recovery' | 'enrollment';
  readonly knownDevice: boolean;
}

export interface OpenRequest extends Subject {
  readonly stage: SessionStage;
  /** Génération lue avant la vérification (connexion) ou après la révocation (activation). */
  readonly generation: number;
  readonly enrollmentAuthorized?: boolean;
  readonly means: LoginMeans;
}

@Injectable()
export class AuthSessions {
  constructor(
    @Inject(SESSION_STORE) private readonly sessions: SessionStore,
    @Inject(DEVICE_STORE) private readonly devices: DeviceStore,
    @Inject(ACCOUNT_STORE) private readonly accounts: AccountStore,
    private readonly routes: SessionRoutes,
    private readonly journal: AuthJournal,
  ) {}

  /**
   * Témoin d'appareil retenu : il désigne ce compte et porte sa génération courante. Sinon il est
   * supprimé et ignoré.
   */
  async witness(
    request: FastifyRequest,
    audience: SessionAudience,
    userId: string | null,
    generation: number,
  ): Promise<DeviceWitness | null> {
    const witness = await this.devices.read(deviceCookie(request, audience), audience);
    return this.retained(witness, audience, userId, generation);
  }

  async retained(
    witness: DeviceWitness | null,
    audience: SessionAudience,
    userId: string | null,
    generation: number,
  ): Promise<DeviceWitness | null> {
    if (witness === null) return null;
    if (witness.userId === userId && witness.generation === generation) return witness;
    await this.devices.drop(witness, audience);
    return null;
  }

  /** Révoque la session présentée dans le cookie de l'audience, quelle qu'elle soit. */
  async revokePresented(request: FastifyRequest, audience: SessionAudience): Promise<void> {
    const token = request.cookies[SESSION_COOKIE_NAMES[audience]];
    if (isSessionToken(token)) await this.sessions.revoke(token, audience);
  }

  /** Session neuve à l'étape voulue ; `null` : génération changée depuis sa lecture (401). */
  async open(
    request: FastifyRequest,
    reply: FastifyReply,
    opening: OpenRequest,
  ): Promise<AuthStepResponse | null> {
    const { audience, userId, stage, generation, means } = opening;
    const created = await this.sessions.create({
      userId,
      audience,
      stage,
      generation,
      device: deviceLabel(request.headers['user-agent']),
      network: networkPrefix(clientIp(request)),
      enrollmentAuthorized: opening.enrollmentAuthorized === true,
      knownDevice: means.knownDevice,
    });
    if (created.status === 'stale') return null;
    if (created.status === 'full') throw tooManyRequests(created.retryAfterMs);
    if (stage === 'AUTHENTICATED') return this.completed(request, reply, created, means);
    return this.#issue(reply, created);
  }

  /** Authentification complète : révocations au-delà de la limite, témoin neuf, événements. */
  async completed(
    request: FastifyRequest,
    reply: FastifyReply,
    session: CreatedSession,
    means: LoginMeans,
  ): Promise<AuthStepResponse> {
    const { record } = session;
    const { audience, userId } = record;
    await this.accounts.recordLogin(userId);
    const device = await this.devices.issue({
      audience,
      userId,
      generation: record.generation,
      previousToken: deviceCookie(request, audience),
    });
    await this.routes.recordEvictions(audience, userId, session.evicted, request);
    await this.journal.record(
      request,
      { audience, userId },
      {
        type: 'LOGIN_SUCCEEDED',
        details: { audience, sessionId: record.publicId, ...means },
      },
    );
    if (device !== null) setDeviceCookie(reply, audience, device);
    return this.#issue(reply, session);
  }

  /**
   * Échec compté dans la session ; au 5e, elle est supprimée et son cookie effacé (événement pour
   * une session complète seulement : une session en attente n'a jamais été ouverte).
   */
  async countFailure(
    request: FastifyRequest,
    reply: FastifyReply,
    { audience, record, token }: AuthenticatedAccess,
  ): Promise<void> {
    const failure = await this.sessions.recordFailure(token, audience);
    if (failure === null || failure.revoked) clearSessionCookie(reply, audience);
    if (failure?.revoked !== true || record.stage !== 'AUTHENTICATED') return;
    await this.journal.record(
      request,
      { audience, userId: record.userId },
      {
        type: 'SESSION_REVOKED',
        details: { audience, reason: 'reauth-failures', sessionId: record.publicId },
      },
    );
  }

  /** Session perdue pendant l'opération (révoquée ou promue par une autre requête) : 401. */
  lost(reply: FastifyReply, audience: SessionAudience): ApiError {
    clearSessionCookie(reply, audience);
    return new ApiError(401);
  }

  #issue(reply: FastifyReply, { token, record }: CreatedSession): AuthStepResponse {
    clearPreSessionCookie(reply, record.audience);
    setSessionCookie(reply, record.audience, token);
    return { stage: record.stage, csrfToken: deriveCsrfToken(token) };
  }
}
