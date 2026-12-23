// Routes d'authentification de l'atelier et de l'espace client (ADR-0024).
import { Module } from '@nestjs/common';
import {
  AdminPreSessionController,
  ClientPreSessionController,
} from './pre-session.controllers.js';

@Module({ controllers: [AdminPreSessionController, ClientPreSessionController] })
export class AuthModule {}
