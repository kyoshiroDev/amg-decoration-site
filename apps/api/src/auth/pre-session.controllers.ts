// `GET /api/<audience>/auth/pre-session` (ADR-0024, section 5) : cookie pré-session et jeton CSRF des
// routes publiques de connexion et d'activation. `Sec-Fetch-Site: same-origin` exigé : une autre
// origine, une navigation directe ou un client qui n'est pas un navigateur reçoivent 403.
import { Controller, ForbiddenException, Get, Headers, Res } from '@nestjs/common';
import type { PreSessionResponse, SessionAudience } from '@amg/shared-schemas';
import type { FastifyReply } from 'fastify';
import { Public } from '../access/access.decorators.js';
import { issuePreSession } from '../access/pre-session.js';

function preSession(
  audience: SessionAudience,
  fetchSite: unknown,
  reply: FastifyReply,
): PreSessionResponse {
  if (fetchSite !== 'same-origin') throw new ForbiddenException();
  return { csrfToken: issuePreSession(reply, audience) };
}

@Controller('admin/auth')
export class AdminPreSessionController {
  @Get('pre-session')
  @Public()
  create(
    @Headers('sec-fetch-site') fetchSite: unknown,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): PreSessionResponse {
    return preSession('ADMIN', fetchSite, reply);
  }
}

@Controller('client/auth')
export class ClientPreSessionController {
  @Get('pre-session')
  @Public()
  create(
    @Headers('sec-fetch-site') fetchSite: unknown,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): PreSessionResponse {
    return preSession('CLIENT', fetchSite, reply);
  }
}
