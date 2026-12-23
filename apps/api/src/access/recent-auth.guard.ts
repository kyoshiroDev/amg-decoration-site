// Garde de ré-authentification récente (4e garde globale, ADR-0024 section 6) : une route
// `@RecentAuth()` exige une authentification complète ou une ré-authentification de moins de
// 5 minutes ; sinon 403 à corps fixe `REAUTH_REQUIRED`. Une session en attente admise par la route
// (`@AllowStages()`, premier enrôlement du TOTP) vient d'une connexion en cours : non concernée.
import {
  Inject,
  Injectable,
  UnauthorizedException,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { CLOCK } from '../infrastructure/tokens.js';
import { recentAuthUntil, type Clock } from '../session/session.types.js';
import { RECENT_AUTH } from './access.decorators.js';
import { requestSession } from './request-access.js';

/** Ré-authentification à demander par l'application avant de rejouer la requête. */
export class ReauthRequiredError extends Error {
  constructor() {
    super('Ré-authentification requise');
    this.name = 'ReauthRequiredError';
  }
}

@Injectable()
export class RecentAuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    @Inject(CLOCK) private readonly now: Clock,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const required = this.reflector.getAllAndOverride<boolean | undefined>(RECENT_AUTH, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (required !== true) return true;
    const session = requestSession(context.switchToHttp().getRequest<object>());
    // Route publique déclarée `@RecentAuth()` par erreur : refusée.
    if (session === undefined) throw new UnauthorizedException();
    if (session.record.stage !== 'AUTHENTICATED') return true;
    if (this.now() < recentAuthUntil(session.record)) return true;
    throw new ReauthRequiredError();
  }
}
