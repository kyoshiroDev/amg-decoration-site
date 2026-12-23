// Comptes (ADR-0024) : base de la configuration, sauf le double en mémoire des tests HTTP (passé par
// l'infrastructure, refusé hors de NODE_ENV=test par createApp).
import { Global, Module } from '@nestjs/common';
import type { PrismaClient } from '@amg/api-db';
import { DatabaseModule, PRISMA_CLIENT } from '../../database/database.module.js';
import { ACCOUNT_STORE_OVERRIDE } from '../../infrastructure/tokens.js';
import { ACCOUNT_STORE, type AccountStore } from './account-store.js';
import { PrismaAccountStore } from './prisma-account-store.js';

@Global()
@Module({
  imports: [DatabaseModule],
  providers: [
    {
      provide: ACCOUNT_STORE,
      useFactory: (prisma: PrismaClient, override: AccountStore | null): AccountStore =>
        override ?? new PrismaAccountStore(prisma),
      inject: [PRISMA_CLIENT, ACCOUNT_STORE_OVERRIDE],
    },
  ],
  exports: [ACCOUNT_STORE],
})
export class AccountModule {}
