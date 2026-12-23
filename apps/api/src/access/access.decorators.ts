// Déclarations d'accès des routes (refus par défaut, ADR-0023) : toute route exige une session de
// l'audience de son hôte, sauf `@Public()` ; toute route est liée à l'hôte de son préfixe
// (`/api/admin/*`, `/api/client/*`), sauf `@AnyHost()` (seulement `GET /api/health`).
import {
  SetMetadata,
  UnauthorizedException,
  createParamDecorator,
  type ExecutionContext,
} from '@nestjs/common';
import type { SessionStage } from '../session/session.types.js';
import { requestSession, type AuthenticatedAccess } from './request-access.js';

export const IS_PUBLIC = 'amg:access:public';
export const ANY_HOST = 'amg:access:any-host';
export const PRE_SESSION = 'amg:access:pre-session';
export const ALLOWED_STAGES = 'amg:access:stages';
export const RECENT_AUTH = 'amg:access:recent-auth';

/** Route accessible sans session (la garde d'hôte et la garde CSRF s'appliquent toujours). */
export const Public = (): MethodDecorator & ClassDecorator => SetMetadata(IS_PUBLIC, true);

/**
 * Route publique qui modifie l'état (connexion, activation) : jeton CSRF dérivé du cookie pré-session
 * (ADR-0024, section 5). Une route `@Public()` non `GET` sans ce décorateur est refusée.
 */
export const PreSession = (): MethodDecorator & ClassDecorator => SetMetadata(PRE_SESSION, true);

/** Étapes de session admises par la route ; sans lui, `AUTHENTICATED` seule. */
export const AllowStages = (...stages: SessionStage[]): MethodDecorator & ClassDecorator =>
  SetMetadata(ALLOWED_STAGES, stages);

/** Authentification de moins de 5 minutes exigée (403 `REAUTH_REQUIRED` sinon). */
export const RecentAuth = (): MethodDecorator & ClassDecorator => SetMetadata(RECENT_AUTH, true);

/** Route servie quel que soit l'hôte (sonde de santé seulement). */
export const AnyHost = (): MethodDecorator & ClassDecorator => SetMetadata(ANY_HOST, true);

/** Session authentifiée de la requête, établie par la garde de session. */
export const CurrentSession = createParamDecorator(
  (_data: unknown, context: ExecutionContext): AuthenticatedAccess => {
    const session = requestSession(context.switchToHttp().getRequest<object>());
    if (session === undefined) throw new UnauthorizedException();
    return session;
  },
);
