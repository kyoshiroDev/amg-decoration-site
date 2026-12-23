// 422 du mot de passe choisi (ADR-0024, section 7) : motifs seulement, jamais le mot de passe.
import type { PasswordRejectedResponse, PasswordRejectionReason } from '@amg/shared-schemas';

export class PasswordRejectedError extends Error {
  readonly body: PasswordRejectedResponse;

  constructor(reasons: readonly PasswordRejectionReason[]) {
    super('Mot de passe refusé');
    this.name = 'PasswordRejectedError';
    this.body = {
      statusCode: 422,
      error: 'Unprocessable Entity',
      message: 'Mot de passe refusé',
      code: 'PASSWORD_POLICY',
      reasons: [...new Set(reasons)],
    };
  }
}
