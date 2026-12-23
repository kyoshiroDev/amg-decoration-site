// Activation d'un compte par un lien à usage unique (ADR-0024, section 7) : lien vivant, demande déjà
// vérifiée, issues possibles de la transaction.
import type { ActivationPurpose } from '@amg/api-db';
import type { SessionAudience } from '../../session/session.types.js';
import type { Account } from './account-store.js';

export interface ActivationLink {
  readonly id: string;
  readonly purpose: ActivationPurpose;
  /** Vie restante selon la base, en millisecondes. */
  readonly remainingMs: number;
  readonly account: Omit<Account, 'passwordHash'>;
}

export interface ActivationRequest {
  readonly tokenHash: Buffer<ArrayBuffer>;
  readonly userId: string;
  readonly audience: SessionAudience;
  readonly passwordHash: string;
  /** Code d'enrôlement vérifié, à consommer ; `null` : pas exigé. */
  readonly enrollmentCodeId: string | null;
}

export type ActivationOutcome =
  | { readonly status: 'done' }
  /** Lien consommé, révoqué ou expiré, ou compte désactivé entre-temps. */
  | { readonly status: 'link-refused' }
  /** Code d'enrôlement consommé, révoqué ou expiré entre-temps : le lien reste intact. */
  | { readonly status: 'enrollment-refused' };
