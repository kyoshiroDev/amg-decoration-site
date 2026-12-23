// Blocage progressif et témoin d'appareil (ADR-0024, section 4), communs à la connexion, au second
// facteur, à la ré-authentification et à l'activation.
import { Global, Module } from '@nestjs/common';
import { AuthThrottle } from './auth-throttle.service.js';

@Global()
@Module({ providers: [AuthThrottle], exports: [AuthThrottle] })
export class ThrottleModule {}
