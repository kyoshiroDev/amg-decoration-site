// Réservation des tentatives d'authentification (ADR-0024, section 4) : choix des compteurs (témoin
// d'appareil, sinon IP et compte), reprise sans témoin s'il a disparu entre-temps, remise à zéro au
// succès, alerte de blocage décidée après la réponse. La vérification elle-même (mot de passe, code)
// n'a lieu que si la tentative est admise.
import { Inject, Injectable } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { afterResponse } from '../../http/after-response.js';
import { AUTH_IPV6_PREFIX, ipKey } from '../../http/rate-limit.js';
import { ATTEMPT_STORE } from '../../infrastructure/tokens.js';
import type { SessionAudience } from '../../session/session.types.js';
import {
  codeTargets,
  deviceTargets,
  passwordTargets,
  type AttemptTarget,
  type DeviceFactor,
  type DeviceWitness,
} from './lock-policies.js';
import type { AttemptCounter, AttemptOutcome, AttemptStore } from './throttle.types.js';

export type Reservation =
  | {
      readonly status: 'admitted';
      readonly counters: readonly AttemptCounter[];
      /** Compteurs entrés dans un blocage avec cette tentative (`ACCOUNT_LOCKED`). */
      readonly locked: readonly AttemptCounter[];
      /** Compteurs de la tentative, à remettre à zéro au succès (`succeeded`). */
      readonly targets: readonly AttemptTarget[];
    }
  | Extract<AttemptOutcome, { status: 'locked' }>;

@Injectable()
export class AuthThrottle {
  constructor(@Inject(ATTEMPT_STORE) private readonly store: AttemptStore) {}

  /** Mot de passe : compteurs dérivés de l'email, comptes inconnus compris. */
  password(
    request: FastifyRequest,
    audience: SessionAudience,
    accountHash: string,
    witness: DeviceWitness | null,
  ): Promise<Reservation> {
    const targets = passwordTargets(audience, accountHash, ipKey(request, AUTH_IPV6_PREFIX));
    return this.#reserve('password', audience, witness, targets);
  }

  /** Code TOTP ou de secours : le blocage de l'un n'empêche pas l'autre. */
  code(
    factor: 'totp' | 'recovery',
    audience: SessionAudience,
    userId: string,
    witness: DeviceWitness | null,
  ): Promise<Reservation> {
    return this.#reserve(factor, audience, witness, codeTargets(factor, audience, userId));
  }

  /** Compteurs sans témoin possible (codes d'enrôlement). */
  async reserve(targets: readonly AttemptTarget[]): Promise<Reservation> {
    const reservation = await this.#attempt(targets);
    // Aucun témoin parmi ces compteurs : réponse impossible, refusée plutôt qu'admise.
    if (reservation === null) throw new TypeError('Compteur de témoin inattendu');
    return reservation;
  }

  /** Vérification réussie : seuls les compteurs de la tentative sont remis à zéro. */
  async succeeded(reservation: Extract<Reservation, { status: 'admitted' }>): Promise<void> {
    await this.store.clear(reservation.targets);
  }

  /**
   * Alerte de blocage d'un compte existant, décidée après l'envoi de la réponse, une fois par compte
   * et par heure, sans dépendre du journal de sécurité. L'envoi par le worker arrive au lot 5 : la
   * décision est prise et la clé posée.
   */
  alertLocked(request: FastifyRequest, audience: SessionAudience, userId: string): void {
    afterResponse(request, 'alerte de blocage', async () => {
      await this.store.claimLockAlert(userId, audience);
    });
  }

  async #reserve(
    factor: DeviceFactor,
    audience: SessionAudience,
    witness: DeviceWitness | null,
    accountTargets: readonly AttemptTarget[],
  ): Promise<Reservation> {
    if (witness !== null) {
      const reservation = await this.#attempt(deviceTargets(factor, audience, witness));
      if (reservation !== null) return reservation;
    }
    return this.reserve(accountTargets);
  }

  /** `null` : témoin disparu entre sa lecture et la réservation. */
  async #attempt(targets: readonly AttemptTarget[]): Promise<Reservation | null> {
    const outcome = await this.store.attempt(targets);
    if (outcome.status === 'device-gone') return null;
    if (outcome.status === 'locked') return outcome;
    const { counters } = outcome;
    return {
      status: 'admitted',
      counters,
      locked: counters.filter((counter) => counter.lockMs > 0),
      targets,
    };
  }
}
