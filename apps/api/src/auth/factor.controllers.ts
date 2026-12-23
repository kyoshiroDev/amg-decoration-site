// Routes du second facteur (ADR-0024, section 3), mêmes opérations pour l'atelier et l'espace client :
// enrôlement (pendant une connexion, ou depuis une session complète ré-authentifiée récemment) et
// régénération des codes de secours.
import { Body, Controller, HttpCode, Injectable, Post, Req, Res } from '@nestjs/common';
import {
  enrollmentConfirmRequestSchema,
  factorProofRequestSchema,
  type EnrollmentConfirmRequest,
  type EnrollmentConfirmResponse,
  type EnrollmentStartResponse,
  type FactorProofRequest,
  type RecoveryCodesResponse,
} from '@amg/shared-schemas';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { AllowStages, CurrentSession, RecentAuth } from '../access/access.decorators.js';
import type { AuthenticatedAccess } from '../access/request-access.js';
import { EnrollmentService } from './enrollment.service.js';
import { RecoveryCodesService } from './recovery-codes.service.js';

/** `@Injectable()` : émet les métadonnées d'injection dont héritent les deux contrôleurs. */
@Injectable()
abstract class FactorController {
  constructor(
    private readonly enrollments: EnrollmentService,
    private readonly recoveryCodes: RecoveryCodesService,
  ) {}

  @Post('mfa/enrollment')
  @AllowStages('MFA_ENROLL', 'AUTHENTICATED')
  @RecentAuth()
  @HttpCode(200)
  start(
    @CurrentSession() session: AuthenticatedAccess,
    @Req() request: FastifyRequest,
  ): Promise<EnrollmentStartResponse> {
    return this.enrollments.start(request, session);
  }

  @Post('mfa/enrollment/confirm')
  @AllowStages('MFA_ENROLL', 'AUTHENTICATED')
  @RecentAuth()
  @HttpCode(200)
  confirm(
    @CurrentSession() session: AuthenticatedAccess,
    @Body({ schema: enrollmentConfirmRequestSchema }) body: EnrollmentConfirmRequest,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<EnrollmentConfirmResponse> {
    return this.enrollments.confirm(request, reply, session, body);
  }

  @Post('recovery-codes')
  @RecentAuth()
  @HttpCode(200)
  regenerate(
    @CurrentSession() session: AuthenticatedAccess,
    @Body({ schema: factorProofRequestSchema }) body: FactorProofRequest,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<RecoveryCodesResponse> {
    return this.recoveryCodes.regenerate(request, reply, session, body);
  }
}

@Controller('admin/auth')
export class AdminFactorController extends FactorController {}

@Controller('client/auth')
export class ClientFactorController extends FactorController {}
