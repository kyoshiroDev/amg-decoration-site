// Borne d'un mot de passe saisi pour être vérifié (ADR-0024, section 2) : 1 024 octets UTF-8 après
// normalisation NFKC, contrôlés avant toute lecture ou tout calcul. Refus 400, indépendant du compte.
import { BadRequestException } from '@nestjs/common';
import { PASSWORD_INPUT_MAX_BYTES, normalizePassword, utf8Length } from '@amg/shared-schemas';

export function assertPasswordInput(password: string): void {
  if (utf8Length(normalizePassword(password)) > PASSWORD_INPUT_MAX_BYTES) {
    throw new BadRequestException();
  }
}
