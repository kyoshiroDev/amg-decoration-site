// Travail différé après l'envoi de la réponse (ADR-0024, sections 4 et 9) : alerte de blocage et
// réserve du journal propre à l'admin. Ni le temps de réponse ni son contenu n'en dépendent. Toute
// erreur est absorbée et consignée sans donnée personnelle : la réponse est déjà partie, le processus
// ne doit pas tomber.
import { Logger } from '@nestjs/common';
import type { FastifyInstance } from 'fastify';

interface DeferredTask {
  /** Libellé fixe pour le journal applicatif, sans donnée. */
  readonly label: string;
  readonly run: () => Promise<void>;
}

const logger = new Logger('AfterResponse');
const deferred = new WeakMap<object, DeferredTask[]>();

/** Exécute `run` quand la réponse à `request` est partie. */
export function afterResponse(request: object, label: string, run: () => Promise<void>): void {
  const tasks = deferred.get(request);
  if (tasks === undefined) deferred.set(request, [{ label, run }]);
  else tasks.push({ label, run });
}

export function registerAfterResponse(fastify: FastifyInstance): void {
  fastify.addHook('onResponse', async (request) => {
    const tasks = deferred.get(request);
    if (tasks === undefined) return;
    deferred.delete(request);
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
  });
}
