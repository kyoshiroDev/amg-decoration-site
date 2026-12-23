// Événements de l'authentification (ADR-0024, section 9) : contexte de la requête (IP, appareil) et
// source du budget posés ici, une seule fois. Chemins authentifiés : mot de passe juste, session ou
// lien d'activation valide.
import { Injectable } from '@nestjs/common';
import type { SecurityEventInput } from '@amg/api-db';
import type { FastifyRequest } from 'fastify';
import { clientIp, deviceLabel } from '../http/client-info.js';
import { SecurityJournal } from '../journal/security-journal.service.js';
import type { SessionAudience } from '../session/session.types.js';
import type { AttemptCounter } from './throttle/throttle.types.js';

/** Type et détails d'un événement, sans son contexte. */
export type AuthEvent = SecurityEventInput extends infer Event
  ? Event extends { type: unknown; details: unknown }
    ? Pick<Event, 'type' | 'details'>
    : never
  : never;

/** Compte et audience concernés. */
export interface Subject {
  readonly audience: SessionAudience;
  readonly userId: string;
}

/** Bornes du schéma `ACCOUNT_LOCKED`. */
const MAX_ATTEMPTS = 10_000;
const MAX_LOCK_SECONDS = 86_400;

/** Compte bloqué : un événement par compteur entré dans un blocage. */
export function lockedEvent(
  audience: SessionAudience,
  factor: 'password' | 'totp' | 'recovery' | 'enrollment',
  counter: AttemptCounter,
): AuthEvent {
  return {
    type: 'ACCOUNT_LOCKED',
    details: {
      audience,
      factor,
      scope: counter.scope,
      attempts: Math.min(counter.attempts, MAX_ATTEMPTS),
      lockSeconds: Math.min(Math.ceil(counter.lockMs / 1_000), MAX_LOCK_SECONDS),
    },
  };
}

@Injectable()
export class AuthJournal {
  constructor(private readonly journal: SecurityJournal) {}

  /** Chemin authentifié. */
  async record(request: FastifyRequest, subject: Subject, event: AuthEvent): Promise<void> {
    await this.journal.record(this.#event(request, subject.userId, event), {
      path: 'authenticated',
      ...subject,
    });
  }

  /** Chemin authentifié, une fois par clé et par 10 minutes. */
  async recordOnce(
    key: string,
    request: FastifyRequest,
    subject: Subject,
    event: AuthEvent,
  ): Promise<void> {
    await this.journal.recordOnce(key, this.#event(request, subject.userId, event), {
      path: 'authenticated',
      ...subject,
    });
  }

  /** Connexion refusée : décision indépendante du compte, réserve de l'admin après la réponse. */
  async recordAnonymous(
    request: FastifyRequest,
    userId: string | null,
    targetsAdmin: boolean,
    event: AuthEvent,
  ): Promise<void> {
    await this.journal.recordAnonymous(request, this.#event(request, userId, event), targetsAdmin);
  }

  /** Comme `recordAnonymous`, une fois par clé et par 10 minutes. */
  async recordAnonymousOnce(
    key: string,
    request: FastifyRequest,
    userId: string | null,
    targetsAdmin: boolean,
    event: AuthEvent,
  ): Promise<void> {
    const full = this.#event(request, userId, event);
    await this.journal.recordAnonymousOnce(key, request, full, targetsAdmin);
  }

  #event(request: FastifyRequest, userId: string | null, event: AuthEvent): SecurityEventInput {
    return {
      ...event,
      userId,
      actorId: null,
      ip: clientIp(request),
      device: deviceLabel(request.headers['user-agent']),
    };
  }
}
