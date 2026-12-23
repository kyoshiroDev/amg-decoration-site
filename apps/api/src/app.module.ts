import { Module } from '@nestjs/common';
import { AccessModule } from './access/access.module.js';
import { AuthModule } from './auth/auth.module.js';
import { PasswordModule } from './auth/password/password.module.js';
import { ThrottleModule } from './auth/throttle/throttle.module.js';
import { DatabaseModule } from './database/database.module.js';
import { HealthModule } from './health/health.module.js';
import { SessionModule } from './session/session.module.js';

@Module({
  imports: [
    AccessModule,
    AuthModule,
    DatabaseModule,
    HealthModule,
    PasswordModule,
    SessionModule,
    ThrottleModule,
  ],
})
export class AppModule {}
