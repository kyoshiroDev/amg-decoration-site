// Travail différé après la réponse (ADR-0024, sections 4 et 9) : alerte de blocage et réserve du
// journal propre à l'admin. Ni le temps de réponse ni son contenu n'en dépendent. Il part au premier
// de `finish` (réponse envoyée) ou `close` (client parti avant) : raccrocher pendant le traitement
// n'efface aucune trace. Toute erreur est absorbée et consignée sans donnée personnelle : le
// processus ne doit pas tomber.
import { Logger } from '@nestjs/common';
import type { FastifyInstance } from 'fastify';

interface DeferredTask {
  /** Libellé fixe pour le journal applicatif, sans donnée. */
  readonly label: string;
  readonly run: () => Promise<void>;
}

const logger = new Logger('AfterResponse');
/** Tâches en attente de chaque requête en cours ; absente : réponse partie ou connexion fermée. */
const pending = new WeakMap<object, DeferredTask[]>();

async function runAll(tasks: readonly DeferredTask[]): Promise<void> {
  for (const { label, run } of tasks) {
    try {
      await run();
    } catch (error: unknown) {
      logger.warn({
        message: 'Travail différé après la réponse en échec',
        task: label,
        error: error instanceof Error ? error.name : 'inconnue',
      });
    }
  }
}

/**
 * Exécute `run` une seule fois, quand la réponse à `request` est partie ou que le client a coupé ;
 * aussitôt (hors du traitement en cours) si c'est déjà le cas.
 */
export function afterResponse(request: object, label: string, run: () => Promise<void>): void {
  const task = { label, run };
  const tasks = pending.get(request);
  if (tasks === undefined) setImmediate(() => void runAll([task]));
  else tasks.push(task);
}

export function registerAfterResponse(fastify: FastifyInstance): void {
  fastify.addHook('onRequest', (request, reply, done) => {
    const { raw } = reply;
    // Client déjà parti : aucun événement ne viendra plus.
    if (!raw.destroyed) {
      pending.set(request, []);
      const flush = (): void => {
        const tasks = pending.get(request);
        // Le second des deux événements ne trouve plus rien.
        pending.delete(request);
        if (tasks !== undefined) void runAll(tasks);
      };
      raw.once('finish', flush);
      raw.once('close', flush);
    }
    done();
  });
}
