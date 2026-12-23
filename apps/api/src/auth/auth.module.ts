// Routes d'authentification de l'atelier et de l'espace client (ADR-0024).
import { Module } from '@nestjs/common';
import { SessionModule } from '../session/session.module.js';
import { AccountModule } from './account/account.module.js';
import {
  AdminAccountController,
  ClientAccountController,
  ClientFactorRemovalController,
} from './account.controllers.js';
import { ActivationCodes } from './activation-code.service.js';
import { AdminActivationController, ClientActivationController } from './activation.controllers.js';
import { ActivationService } from './activation.service.js';
import { AuthJournal } from './auth-journal.service.js';
import { AuthLimits } from './auth-limits.service.js';
import { AuthSessions } from './auth-sessions.service.js';
import { EnrollmentCodes } from './enrollment-codes.service.js';
import { EnrollmentCompletion } from './enrollment-completion.service.js';
import { EnrollmentService } from './enrollment.service.js';
import { FactorProofs } from './factor-proof.service.js';
import { FactorRemovalService } from './factor-removal.service.js';
import { FactorVerifier } from './factor-verifier.service.js';
import { AdminFactorController, ClientFactorController } from './factor.controllers.js';
import { AdminLoginController, ClientLoginController } from './login.controllers.js';
import { LoginService } from './login.service.js';
import { MfaService } from './mfa.service.js';
import {
  AdminPreSessionController,
  ClientPreSessionController,
} from './pre-session.controllers.js';
import { PasswordChangeService } from './password-change.service.js';
import { ReauthService } from './reauth.service.js';
import { RecoveryCodesService } from './recovery-codes.service.js';
import { SecretChanges } from './secret-changes.service.js';
import { SessionAttempts } from './session-attempts.service.js';

@Module({
  imports: [AccountModule, SessionModule],
  controllers: [
    AdminPreSessionController,
    ClientPreSessionController,
    AdminLoginController,
    ClientLoginController,
    AdminFactorController,
    ClientFactorController,
    AdminActivationController,
    ClientActivationController,
    AdminAccountController,
    ClientAccountController,
    ClientFactorRemovalController,
  ],
  providers: [
    ActivationCodes,
    ActivationService,
    AuthJournal,
    AuthLimits,
    AuthSessions,
    EnrollmentCodes,
    EnrollmentCompletion,
    EnrollmentService,
    FactorProofs,
    FactorRemovalService,
    FactorVerifier,
    LoginService,
    MfaService,
    PasswordChangeService,
    ReauthService,
    RecoveryCodesService,
    SecretChanges,
    SessionAttempts,
  ],
})
export class AuthModule {}
