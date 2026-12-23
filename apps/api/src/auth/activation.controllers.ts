// Routes publiques d'activation (ADR-0024, section 7), sous le préfixe d'audience de l'hôte du compte.
// Jeton dans le corps, jamais dans l'URL ; aucun `GET` ne lit ni ne consomme un lien.
import { Body, Controller, HttpCode, Injectable, Post, Req, Res } from '@nestjs/common';
import {
  activationInspectRequestSchema,
  activationRequestSchema,
  type ActivationInspectRequest,
  type ActivationInspectResponse,
  type ActivationRequest,
  type AuthStepResponse,
  type SessionAudience,
} from '@amg/shared-schemas';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { PreSession, Public } from '../access/access.decorators.js';
import { ActivationService } from './activation.service.js';

/** `@Injectable()` : émet les métadonnées d'injection dont héritent les deux contrôleurs. */
@Injectable()
abstract class ActivationController {
  protected abstract readonly audience: SessionAudience;

  constructor(private readonly activations: ActivationService) {}

  @Post('inspect')
  @Public()
  @PreSession()
  @HttpCode(200)
  inspect(
    @Body({ schema: activationInspectRequestSchema }) body: ActivationInspectRequest,
    @Req() request: FastifyRequest,
  ): Promise<ActivationInspectResponse> {
    return this.activations.inspect(request, this.audience, body);
  }

  @Post()
  @Public()
  @PreSession()
  @HttpCode(200)
  activate(
    @Body({ schema: activationRequestSchema }) body: ActivationRequest,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<AuthStepResponse> {
    return this.activations.activate(request, reply, this.audience, body);
  }
}

@Controller('admin/auth/activation')
export class AdminActivationController extends ActivationController {
  protected readonly audience = 'ADMIN';
}

@Controller('client/auth/activation')
export class ClientActivationController extends ActivationController {
  protected readonly audience = 'CLIENT';
}
