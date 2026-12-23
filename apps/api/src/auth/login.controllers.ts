// Routes d'authentification de l'atelier (`/api/admin/auth/*`, hôte admin.) et de l'espace client
// (`/api/client/auth/*`, hôte espace.) : mêmes opérations, déclarées une fois. Refus par défaut : une
// route sans `@Public()` ni `@AllowStages()` exige une session complète de l'audience de l'hôte.
import { Body, Controller, Get, HttpCode, Injectable, Post, Req, Res } from '@nestjs/common';
import {
  loginRequestSchema,
  mfaRecoveryRequestSchema,
  mfaVerifyRequestSchema,
  type AuthStatusResponse,
  type AuthStepResponse,
  type LoginRequest,
  type MfaRecoveryRequest,
  type MfaVerifyRequest,
  type SessionAudience,
} from '@amg/shared-schemas';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { AllowStages, CurrentSession, PreSession, Public } from '../access/access.decorators.js';
import type { AuthenticatedAccess } from '../access/request-access.js';
import { LoginService } from './login.service.js';
import { MfaService } from './mfa.service.js';

/** `@Injectable()` : émet les métadonnées d'injection dont héritent les deux contrôleurs. */
@Injectable()
abstract class LoginController {
  protected abstract readonly audience: SessionAudience;

  constructor(
    private readonly logins: LoginService,
    private readonly mfa: MfaService,
  ) {}

  @Post('login')
  @Public()
  @PreSession()
  @HttpCode(200)
  login(
    @Body({ schema: loginRequestSchema }) body: LoginRequest,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<AuthStepResponse> {
    return this.logins.login(request, reply, this.audience, body);
  }

  @Post('mfa/verify')
  @AllowStages('MFA_REQUIRED')
  @HttpCode(200)
  verify(
    @CurrentSession() session: AuthenticatedAccess,
    @Body({ schema: mfaVerifyRequestSchema }) body: MfaVerifyRequest,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<AuthStepResponse> {
    return this.mfa.verify(request, reply, session, { method: 'totp', code: body.code });
  }

  @Post('mfa/recovery')
  @AllowStages('MFA_REQUIRED')
  @HttpCode(200)
  recovery(
    @CurrentSession() session: AuthenticatedAccess,
    @Body({ schema: mfaRecoveryRequestSchema }) body: MfaRecoveryRequest,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<AuthStepResponse> {
    return this.mfa.verify(request, reply, session, { method: 'recovery', code: body.code });
  }

  @Get('status')
  @AllowStages('MFA_REQUIRED', 'MFA_ENROLL')
  status(@CurrentSession() session: AuthenticatedAccess): AuthStatusResponse {
    return this.mfa.status(session);
  }
}

@Controller('admin/auth')
export class AdminLoginController extends LoginController {
  protected readonly audience = 'ADMIN';
}

@Controller('client/auth')
export class ClientLoginController extends LoginController {
  protected readonly audience = 'CLIENT';
}
