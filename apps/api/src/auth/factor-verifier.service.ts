// Vérification du second facteur (ADR-0024, sections 2 à 4), commune à la connexion, à la
// ré-authentification et aux preuves exigées par les opérations sensibles. `check` réserve une
// tentative puis compare, SANS rien consommer ; la consommation (anti-rejeu, code à usage unique) est
// faite ensuite, seule (`consume`) ou dans la transaction de l'opération. Code faux et code déjà
// accepté sont ainsi refusés avant toute révocation.
import { Inject, Injectable } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import type { AuthenticatedAccess } from '../access/request-access.js';
import { AUTH_KEYS } from '../config/config.module.js';
import { CLOCK } from '../infrastructure/tokens.js';
import type { Clock } from '../session/session.types.js';
import {
  ACCOUNT_STORE,
  type AccountStore,
  type ConsumedProof,
  type FactorProof,
} from './account/account-store.js';
import { AuthJournal, lockedEvent, type Subject } from './auth-journal.service.js';
import { AuthSessions } from './auth-sessions.service.js';
import { codeHmac, matchCode } from './crockford-codes.js';
import type { AuthKeys } from './keys/auth-keys.js';
import { AuthThrottle, type Reservation } from './throttle/auth-throttle.service.js';
import { decryptTotpSecret } from './totp-cipher.js';
import { matchTotp } from './totp.js';

export type FactorContext = 'login' | 'reauth' | 'enrollment' | 'disable' | 'regenerate';
export interface SubmittedCode {
  readonly method: FactorProof['method'];
  readonly code: string;
}

export interface VerifiedFactor {
  readonly status: 'verified';
  readonly proof: FactorProof;
  readonly reservation: Extract<Reservation, { status: 'admitted' }>;
}
export type FactorCheck =
  | VerifiedFactor
  /** Code faux ou déjà accepté, ou aucun facteur : tentative comptée. */
  | { readonly status: 'failed' }
  | { readonly status: 'locked'; readonly retryAfterMs: number };

@Injectable()
export class FactorVerifier {
  constructor(
    @Inject(ACCOUNT_STORE) private readonly accounts: AccountStore,
    @Inject(AUTH_KEYS) private readonly keys: AuthKeys,
    @Inject(CLOCK) private readonly now: Clock,
    private readonly throttle: AuthThrottle,
    private readonly sessions: AuthSessions,
    private readonly journal: AuthJournal,
  ) {}

  async check(
    request: FastifyRequest,
    session: AuthenticatedAccess,
    { method, code }: SubmittedCode,
    context: FactorContext,
  ): Promise<FactorCheck> {
    const { audience } = session;
    const { userId, generation } = session.record;
    const subject = { audience, userId };
    // Comparaison préparée AVANT la réservation : un secret indéchiffrable est une panne (500), pas
    // une tentative.
    const compare =
      method === 'totp' ? await this.#totp(userId, code) : await this.#recovery(userId, code);
    const witness = await this.sessions.witness(request, audience, userId, generation);
    const reservation = await this.throttle.code(method, audience, userId, witness);
    if (reservation.status === 'locked') {
      const key = `${method}:${audience}:${userId}:${reservation.scope}`;
      await this.journal.recordOnce(key, request, subject, {
        type: 'MFA_FAILED',
        details: { audience, method, context, reason: 'locked' },
      });
      return { status: 'locked', retryAfterMs: reservation.retryAfterMs };
    }
    const outcome = compare();
    if (typeof outcome === 'object') return { status: 'verified', proof: outcome, reservation };
    await this.#failed(request, subject, method, context, outcome);
    for (const counter of reservation.locked) {
      await this.journal.record(request, subject, lockedEvent(audience, method, counter));
    }
    if (reservation.locked.length > 0) this.throttle.alertLocked(request, audience, userId);
    return { status: 'failed' };
  }

  /** Consomme la preuve hors de toute autre opération ; `false` : course perdue (code rejoué). */
  async consume(
    request: FastifyRequest,
    session: AuthenticatedAccess,
    verified: VerifiedFactor,
    context: FactorContext,
  ): Promise<boolean> {
    const consumed = await this.accounts.consumeProof(session.record.userId, verified.proof);
    if (consumed === null) {
      await this.replayed(request, session, verified, context);
      return false;
    }
    await this.succeeded(request, session, verified, consumed, context);
    return true;
  }

  /** Preuve vérifiée mais consommée par une autre requête : tentative restée comptée. */
  replayed(
    request: FastifyRequest,
    { audience, record }: AuthenticatedAccess,
    { proof }: VerifiedFactor,
    context: FactorContext,
  ): Promise<void> {
    const subject = { audience, userId: record.userId };
    return this.#failed(request, subject, proof.method, context, 'replay');
  }

  /** Preuve consommée : compteurs de la tentative remis à zéro, événements. */
  async succeeded(
    request: FastifyRequest,
    { audience, record }: AuthenticatedAccess,
    { proof, reservation }: VerifiedFactor,
    { remaining }: ConsumedProof,
    context: FactorContext,
  ): Promise<void> {
    const subject = { audience, userId: record.userId };
    await this.throttle.succeeded(reservation);
    await this.journal.record(request, subject, {
      type: 'MFA_SUCCEEDED',
      details: { audience, method: proof.method, context },
    });
    if (remaining === null) return;
    await this.journal.record(request, subject, {
      type: 'RECOVERY_CODE_USED',
      details: { audience, remaining, context },
    });
  }

  async #totp(userId: string, code: string): Promise<() => FactorProof | 'invalid' | 'replay'> {
    const factor = await this.accounts.confirmedFactor(userId);
    if (factor === null) return () => 'invalid';
    const secret = decryptTotpSecret(this.keys, userId, factor);
    return () => {
      const step = matchTotp(secret, code, this.now());
      if (step === null) return 'invalid';
      const replayed = factor.lastUsedStep !== null && step <= factor.lastUsedStep;
      if (replayed) return 'replay';
      return { method: 'totp', step, secretCiphertext: factor.secretCiphertext };
    };
  }

  async #recovery(userId: string, code: string): Promise<() => FactorProof | 'invalid'> {
    const stored = await this.accounts.unusedRecoveryCodes(userId);
    return () => {
      const codeId = matchCode(stored, codeHmac(this.keys, 'recovery', userId, code));
      return codeId === null ? 'invalid' : { method: 'recovery', codeId };
    };
  }

  #failed(
    request: FastifyRequest,
    subject: Subject,
    method: FactorProof['method'],
    context: FactorContext,
    reason: 'invalid' | 'replay',
  ): Promise<void> {
    return this.journal.record(request, subject, {
      type: 'MFA_FAILED',
      details: { audience: subject.audience, method, context, reason },
    });
  }
}
