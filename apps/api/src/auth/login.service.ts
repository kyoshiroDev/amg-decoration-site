// Connexion par mot de passe (ADR-0024, section 2). Le déroulement est IDENTIQUE quel que soit le
// compte (inconnu, d'un autre rôle, invité, désactivé, mauvais mot de passe) : une lecture indexée, les
// mêmes commandes Redis, UNE vérification Argon2id, la même décision d'écriture au journal, la même
// réponse. L'ordre compte : la génération est lue AVANT la relecture du compte, si bien qu'aucune
// session issue d'un ancien mot de passe ne survit à son changement (preuve dans l'ADR).
import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import {
  PASSWORD_INPUT_MAX_BYTES,
  normalizePassword,
  utf8Length,
  type AuthStepResponse,
  type LoginRequest,
} from '@amg/shared-schemas';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { deviceCookie } from '../access/device-cookies.js';
import { AUTH_KEYS } from '../config/config.module.js';
import { ApiError, tooManyRequests } from '../http/api-error.js';
import { AUTH_IPV6_PREFIX, ipKey } from '../http/rate-limit.js';
import { DEVICE_STORE, SESSION_STORE } from '../infrastructure/tokens.js';
import type { SessionAudience, SessionStore } from '../session/session.types.js';
import { ACCOUNT_STORE, type Account, type AccountStore } from './account/account-store.js';
import { AuthJournal, lockedEvent } from './auth-journal.service.js';
import { AuthLimits } from './auth-limits.service.js';
import { AuthSessions } from './auth-sessions.service.js';
import type { AuthKeys } from './keys/auth-keys.js';
import type { Argon2Queue } from './password/argon2-queue.js';
import type { PasswordHasher } from './password/password-hasher.js';
import { ARGON2_QUEUE, PASSWORD_HASHER } from './password/password.module.js';
import { AuthThrottle, type Reservation } from './throttle/auth-throttle.service.js';
import type { DeviceStore } from './throttle/throttle.types.js';

export const WRONG_CREDENTIALS_MESSAGE = 'Identifiants incorrects';

type FailureReason =
  'unknown-account' | 'wrong-password' | 'no-password' | 'disabled' | 'wrong-audience' | 'locked';

/** Tentative en cours : ce que le journal en dira. */
interface Attempt {
  readonly audience: SessionAudience;
  /** Compte trouvé par l'email, même d'une autre audience (journal seulement). */
  readonly found: Account | null;
  /** Compte de cette audience ; `null` : traité comme inconnu. */
  readonly target: Account | null;
  readonly knownDevice: boolean;
}

/** Empreinte vérifiable : seulement celle d'un compte actif de cette audience. */
function verifiableHash(target: Account | null): string | null {
  return target?.status === 'ACTIVE' ? target.passwordHash : null;
}

function failureReason({ found, target }: Attempt): FailureReason {
  if (found === null) return 'unknown-account';
  if (target === null) return 'wrong-audience';
  if (target.status === 'DISABLED') return 'disabled';
  return target.passwordHash === null || target.status === 'INVITED'
    ? 'no-password'
    : 'wrong-password';
}

@Injectable()
export class LoginService {
  constructor(
    @Inject(ACCOUNT_STORE) private readonly accounts: AccountStore,
    @Inject(SESSION_STORE) private readonly store: SessionStore,
    @Inject(DEVICE_STORE) private readonly devices: DeviceStore,
    @Inject(ARGON2_QUEUE) private readonly queue: Argon2Queue,
    @Inject(PASSWORD_HASHER) private readonly hasher: PasswordHasher,
    @Inject(AUTH_KEYS) private readonly keys: AuthKeys,
    private readonly throttle: AuthThrottle,
    private readonly limits: AuthLimits,
    private readonly sessions: AuthSessions,
    private readonly journal: AuthJournal,
  ) {}

  async login(
    request: FastifyRequest,
    reply: FastifyReply,
    audience: SessionAudience,
    { email, password }: LoginRequest,
  ): Promise<AuthStepResponse> {
    if (utf8Length(normalizePassword(password)) > PASSWORD_INPUT_MAX_BYTES) {
      throw new BadRequestException();
    }
    await this.limits.check(request, audience, 'login');
    const presented = await this.devices.read(deviceCookie(request, audience), audience);
    const found = await this.accounts.findByEmail(email);
    const target = found?.role === audience ? found : null;
    const generation = await this.store.generation(target?.id ?? null, audience);
    const witness = await this.sessions.retained(
      presented,
      audience,
      target?.id ?? null,
      generation,
    );
    const attempt: Attempt = { audience, found, target, knownDevice: witness !== null };
    const accountHash = this.keys.accountHash(email);

    // Place dans la file AVANT la réservation (file pleine : 503, rien n'est compté).
    const slot = this.queue.acquire();
    let reservation: Reservation;
    let matched = false;
    try {
      reservation = await this.throttle.password(request, audience, accountHash, witness);
      if (reservation.status === 'admitted') {
        matched = await this.hasher.verify(slot, verifiableHash(target), password);
      }
    } finally {
      slot.release();
    }
    if (reservation.status === 'locked') {
      await this.#locked(request, attempt, accountHash, reservation.scope);
      throw tooManyRequests(reservation.retryAfterMs);
    }
    if (!matched || target?.passwordHash == null) {
      throw await this.#failed(request, attempt, reservation, failureReason(attempt));
    }

    const current = await this.accounts.findById(target.id);
    const unchanged =
      current?.passwordHash === target.passwordHash &&
      current.status === 'ACTIVE' &&
      current.role === audience;
    if (!unchanged) throw await this.#failed(request, attempt, reservation, 'wrong-password');
    await this.throttle.succeeded(reservation);
    await this.#rehash(target.id, target.passwordHash, password);
    const subject = { audience, userId: target.id };
    await this.limits.checkSuccess(request, subject);

    const hasFactor = (await this.accounts.confirmedFactor(target.id)) !== null;
    const withoutFactor = audience === 'ADMIN' ? 'MFA_ENROLL' : 'AUTHENTICATED';
    await this.sessions.revokePresented(request, audience);
    const step = await this.sessions.open(request, reply, {
      ...subject,
      stage: hasFactor ? 'MFA_REQUIRED' : withoutFactor,
      generation,
      means: { via: 'password', secondFactor: 'none', knownDevice: attempt.knownDevice },
    });
    if (step === null) throw await this.#failed(request, attempt, null, 'wrong-password');
    return step;
  }

  /** Échec : même suite d'opérations pour tous les comptes ; l'alerte part après la réponse. */
  async #failed(
    request: FastifyRequest,
    attempt: Attempt,
    reservation: Extract<Reservation, { status: 'admitted' }> | null,
    reason: FailureReason,
  ): Promise<ApiError> {
    const { audience, knownDevice } = attempt;
    const locked = reservation?.locked ?? [];
    const userId = attempt.found?.id ?? null;
    const targetsAdmin = attempt.target?.role === 'ADMIN';
    await this.journal.recordAnonymous(request, userId, targetsAdmin, {
      type: 'LOGIN_FAILED',
      details: { audience, reason, knownDevice },
    });
    for (const counter of locked) {
      const event = lockedEvent(audience, 'password', counter);
      await this.journal.recordAnonymous(request, userId, targetsAdmin, event);
    }
    if (locked.length > 0 && attempt.target !== null) {
      this.throttle.alertLocked(request, audience, attempt.target.id);
    }
    return new ApiError(401, { message: WRONG_CREDENTIALS_MESSAGE });
  }

  /** Compteur bloqué : une ligne par compteur et par 10 minutes, clé dérivée de l'email saisi. */
  async #locked(
    request: FastifyRequest,
    attempt: Attempt,
    accountHash: string,
    scope: string,
  ): Promise<void> {
    const { audience, knownDevice } = attempt;
    const ip = scope === 'ip-account' ? `:${ipKey(request, AUTH_IPV6_PREFIX)}` : '';
    await this.journal.recordAnonymousOnce(
      `locked:${scope}:${audience}:${accountHash.slice(0, 32)}${ip}`,
      request,
      attempt.found?.id ?? null,
      attempt.target?.role === 'ADMIN',
      { type: 'LOGIN_FAILED', details: { audience, reason: 'locked', knownDevice } },
    );
  }

  /** Paramètres Argon2 périmés : nouvelle empreinte, si une place est libre (sinon une autre fois). */
  async #rehash(userId: string, phc: string, password: string): Promise<void> {
    if (!this.hasher.needsRehash(phc)) return;
    const slot = this.queue.tryAcquire();
    if (slot === null) return;
    try {
      await this.accounts.replacePasswordHash(userId, phc, await this.hasher.hash(slot, password));
    } finally {
      slot.release();
    }
  }
}
