// Routes d'authentification de l'atelier et de l'espace client (ADR-0024).
import { Module } from '@nestjs/common';
import { SessionModule } from '../session/session.module.js';
import { AccountModule } from './account/account.module.js';
import { AuthJournal } from './auth-journal.service.js';
import { AuthLimits } from './auth-limits.service.js';
import { AuthSessions } from './auth-sessions.service.js';
import { FactorVerifier } from './factor-verifier.service.js';
import { AdminLoginController, ClientLoginController } from './login.controllers.js';
import { LoginService } from './login.service.js';
import { MfaService } from './mfa.service.js';
import {
  AdminPreSessionController,
  ClientPreSessionController,
} from './pre-session.controllers.js';

@Module({
  imports: [AccountModule, SessionModule],
  controllers: [
    AdminPreSessionController,
    ClientPreSessionController,
    AdminLoginController,
    ClientLoginController,
  ],
  providers: [AuthJournal, AuthLimits, AuthSessions, FactorVerifier, LoginService, MfaService],
})
export class AuthModule {}
