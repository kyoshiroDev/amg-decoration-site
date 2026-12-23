// Garde de session (2e garde globale, refus par défaut, ADR-0023) : toute route exige une session
// valide de l'audience de son hôte, à une étape admise (`AUTHENTICATED` seule, ou celles
// d'`@AllowStages()`), sauf `@Public()`. Le cookie lu est celui de l'hôte ; un jeton d'une autre
// audience est refusé (et journalisé). Absent, mal formé, inconnu, expiré, révoqué, d'une autre
// audience ou à une étape non admise : même 401. Magasin indisponible : 503.
import {
  Inject,
  Injectable,
  UnauthorizedException,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { FastifyRequest } from 'fastify';
import { clientIp, deviceLabel } from '../http/client-info.js';
import { SESSION_STORE } from '../infrastructure/tokens.js';
import { SecurityJournal } from '../journal/security-journal.service.js';
import { isSessionToken } from '../session/session-token.js';
import type { SessionStage, SessionStore } from '../session/session.types.js';
import { ALLOWED_STAGES, IS_PUBLIC } from './access.decorators.js';
import { requestAudience, setRequestSession } from './request-access.js';
import { SESSION_COOKIE_NAMES } from './session-cookies.js';

/** Étapes admises sans `@AllowStages()` : authentification complète seulement. */
const DEFAULT_STAGES: readonly SessionStage[] = ['AUTHENTICATED'];

@Injectable()
export class SessionGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    @Inject(SESSION_STORE) private readonly store: SessionStore,
    private readonly journal: SecurityJournal,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (
      this.reflector.getAllAndOverride<boolean | undefined>(IS_PUBLIC, [
        context.getHandler(),
        context.getClass(),
      ]) === true
    ) {
      return true;
    }
    const request = context.switchToHttp().getRequest<FastifyRequest>();
    const audience = requestAudience(request);
    if (audience === undefined) throw new UnauthorizedException();
    const token = request.cookies[SESSION_COOKIE_NAMES[audience]];
    if (!isSessionToken(token)) throw new UnauthorizedException();

    const lookup = await this.store.validate(token, audience);
    if (lookup.status === 'audience') {
      await this.journal.recordOnce(
        lookup.publicId,
        {
          type: 'ACCESS_DENIED',
          userId: lookup.userId,
          actorId: null,
          ip: clientIp(request),
          device: deviceLabel(request.headers['user-agent']),
          details: { audience, reason: 'audience' },
        },
        {
          // Session valide, de l'autre audience que celle de l'hôte.
          path: 'authenticated',
          audience: audience === 'ADMIN' ? 'CLIENT' : 'ADMIN',
          userId: lookup.userId,
        },
      );
      throw new UnauthorizedException();
    }
    const stages =
      this.reflector.getAllAndOverride<readonly SessionStage[] | undefined>(ALLOWED_STAGES, [
        context.getHandler(),
        context.getClass(),
      ]) ?? DEFAULT_STAGES;
    if (lookup.status === 'absent' || !stages.includes(lookup.record.stage)) {
      throw new UnauthorizedException();
    }
    setRequestSession(request, { audience, token, record: lookup.record });
    return true;
  }
}
