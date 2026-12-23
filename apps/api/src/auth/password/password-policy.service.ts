// Politique de mot de passe de l'API (ADR-0024, section 7) : règles partagées de
// `@amg/shared-schemas`, plus la liste hors ligne des mots de passe compromis (chargée au démarrage).
import {
  passwordPolicyReasons,
  type PasswordPolicyContext,
  type PasswordPolicyReason,
} from '@amg/shared-schemas';

export class PasswordPolicy {
  readonly #common: ReadonlySet<string>;

  constructor(common: ReadonlySet<string>) {
    this.#common = common;
  }

  /** Motifs de refus (vide : accepté). */
  reasons(
    password: string,
    context: Omit<PasswordPolicyContext, 'isCommon'>,
  ): PasswordPolicyReason[] {
    return passwordPolicyReasons(password, {
      ...context,
      isCommon: (lowercased) => this.#common.has(lowercased),
    });
  }
}
