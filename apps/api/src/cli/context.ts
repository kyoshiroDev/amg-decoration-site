// Connexions d'une commande serveur : base principale (`amg_app`), journal (`amg_journal`) et Redis,
// exigées toutes les trois avant la première question (une commande ne s'arrête pas à mi-chemin parce
// qu'un service manquait déjà).
import { AuthKeys } from '../auth/keys/auth-keys.js';
import type { LoadedApiConfig } from '../config/config.module.js';
import { prismaClientFromConfig } from '../database/database.module.js';
import { checkDatabaseRoles } from '../database/role-check.js';
import { createInfrastructure } from '../infrastructure/infrastructure.js';
import type { CommandContext } from './command-context.js';
import { OperatorJournal } from './operator-journal.js';
import { PrismaOperatorStore } from './operator-store.js';
import type { Terminal } from './terminal.js';

export class ServiceUnavailableError extends Error {
  constructor(service: string) {
    super(`${service} indisponible ou non conforme`);
    this.name = `${service}IndisponibleError`;
  }
}

export interface OpenedContext {
  readonly context: CommandContext;
  readonly close: () => Promise<void>;
}

export async function openContext(
  config: LoadedApiConfig,
  terminal: Terminal,
): Promise<OpenedContext> {
  const roles = await checkDatabaseRoles(config);
  if (!roles.admitted || roles.unreachable.length > 0) throw new ServiceUnavailableError('Base');
  const infrastructure = createInfrastructure(config);
  const prisma = prismaClientFromConfig(config);
  const close = async (): Promise<void> => {
    await prisma.$disconnect();
    await infrastructure.close();
  };
  try {
    await infrastructure.rateLimitRedis?.connect();
  } catch {
    await close();
    throw new ServiceUnavailableError('Redis');
  }
  return {
    close,
    context: {
      terminal,
      accounts: new PrismaOperatorStore(prisma),
      sessions: infrastructure.sessionStore,
      attempts: infrastructure.attemptStore,
      keys: new AuthKeys(config.secrets),
      journal: new OperatorJournal(infrastructure.journal),
      origins: { ADMIN: config.env.ADMIN_ORIGIN, CLIENT: config.env.CLIENT_ORIGIN },
    },
  };
}
