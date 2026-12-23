// Comptes dans un vrai PostgreSQL, sous `amg_app` (ADR-0024) : même contrat qu'en mémoire (droits par
// colonne, déclencheurs et verrous réels).
import type { PrismaClient } from '@amg/api-db';
import { afterAll, beforeAll } from 'vitest';
import { PrismaAccountStore } from '../../src/auth/account/prisma-account-store.js';
import { prismaClientFromConfig } from '../../src/database/database.module.js';
import {
  describeAccountStoreContract,
  type AccountSubject,
} from '../support/account-store-contract.js';
import { describeActivationContract } from '../support/activation-contract.js';
import { describeFactorChangesContract } from '../support/factor-changes-contract.js';
import { DatabaseAccounts } from '../support/database-accounts.js';
import { integrationConfig } from '../support/integration-env.js';

let prisma: PrismaClient;
let accounts: DatabaseAccounts;

beforeAll(() => {
  prisma = prismaClientFromConfig(integrationConfig());
  accounts = new DatabaseAccounts(prisma);
});

afterAll(async () => {
  await accounts.cleanup();
  await prisma.$disconnect();
});

const subject = (): AccountSubject => ({
  store: new PrismaAccountStore(prisma),
  seed: (values) => accounts.seed(values),
  setStatus: (userId, status) => accounts.setStatus(userId, status),
});
describeAccountStoreContract('PostgreSQL', subject);
describeFactorChangesContract('PostgreSQL', subject);
describeActivationContract('PostgreSQL', subject);
