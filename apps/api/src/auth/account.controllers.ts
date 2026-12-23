// Routes de sécurité du compte connecté (ADR-0024, section 6) : ré-authentification, mot de passe,
// fermeture des autres sessions ; retrait du TOTP pour les clients seulement.
import { Body, Controller, HttpCode, Injectable, Post, Req, Res } from '@nestjs/common';
import {
  factorProofRequestSchema,
  passwordChangeRequestSchema,
  reauthRequestSchema,
  type FactorProofRequest,
  type PasswordChangeRequest,
  type ReauthRequest,
  type ReauthResponse,
  type RevokeOthersResponse,
  type RotatedSessionResponse,
} from '@amg/shared-schemas';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { CurrentSession, RecentAuth } from '../access/access.decorators.js';
import type { AuthenticatedAccess } from '../access/request-access.js';
import { FactorRemovalService } from './factor-removal.service.js';
import { PasswordChangeService } from './password-change.service.js';
import { ReauthService } from './reauth.service.js';
import { SecretChanges } from './secret-changes.service.js';

/** `@Injectable()` : émet les métadonnées d'injection dont héritent les deux contrôleurs. */
@Injectable()
abstract class AccountController {
  constructor(
    private readonly reauths: ReauthService,
    private readonly passwords: PasswordChangeService,
    private readonly changes: SecretChanges,
  ) {}

  @Post('auth/reauth')
  @HttpCode(200)
  reauth(
    @CurrentSession() session: AuthenticatedAccess,
    @Body({ schema: reauthRequestSchema }) body: ReauthRequest,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<ReauthResponse> {
    return this.reauths.reauthenticate(request, reply, session, body);
  }

  @Post('auth/password')
  @RecentAuth()
  @HttpCode(200)
  password(
    @CurrentSession() session: AuthenticatedAccess,
    @Body({ schema: passwordChangeRequestSchema }) body: PasswordChangeRequest,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<RotatedSessionResponse> {
    return this.passwords.change(request, reply, session, body);
  }

  @Post('sessions/revoke-others')
  @RecentAuth()
  @HttpCode(200)
  async revokeOthers(
    @CurrentSession() session: AuthenticatedAccess,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<RevokeOthersResponse> {
    const { csrfToken, revoked } = await this.changes.renewAlone(request, reply, session, {
      reason: 'others',
    });
    return { revoked, csrfToken };
  }
}

@Controller('admin')
export class AdminAccountController extends AccountController {}

@Controller('client')
export class ClientAccountController extends AccountController {}

/** Clients seulement : aucune route équivalente sous `/api/admin/`. */
@Controller('client/auth/mfa')
export class ClientFactorRemovalController {
  constructor(private readonly removals: FactorRemovalService) {}

  @Post('disable')
  @RecentAuth()
  @HttpCode(200)
  disable(
    @CurrentSession() session: AuthenticatedAccess,
    @Body({ schema: factorProofRequestSchema }) body: FactorProofRequest,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<RotatedSessionResponse> {
    return this.removals.disable(request, reply, session, body);
  }
}
