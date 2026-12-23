// Filtre global des erreurs : toute exception (Nest, Fastify relayée par Nest, magasin de sessions,
// erreur inattendue) devient une réponse au corps générique (error-bodies.ts). Les en-têtes de
// sécurité sont posés par le crochet `onSend` (security-headers.ts), y compris ici.
import {
  Catch,
  HttpException,
  Logger,
  type ArgumentsHost,
  type ExceptionFilter,
} from '@nestjs/common';
import type {
  ErrorResponse,
  PasswordRejectedResponse,
  ReauthRequiredResponse,
} from '@amg/shared-schemas';
import type { FastifyReply } from 'fastify';
import { ReauthRequiredError } from '../access/recent-auth.guard.js';
import { Argon2QueueFullError } from '../auth/password/argon2-queue.js';
import { SessionStoreUnavailableError } from '../session/session.types.js';
import { ApiError } from './api-error.js';
import { REAUTH_REQUIRED_BODY, errorBody } from './error-bodies.js';
import { PasswordRejectedError } from './password-rejected.js';

const logger = new Logger('Http');

/** Code HTTP : 503 si le magasin de sessions est indisponible ou la file Argon2id pleine, 500 par défaut. */
export function statusOf(exception: unknown): number {
  if (exception instanceof HttpException) return exception.getStatus();
  if (exception instanceof ApiError) return exception.status;
  if (exception instanceof ReauthRequiredError) return 403;
  if (exception instanceof PasswordRejectedError) return 422;
  if (exception instanceof SessionStoreUnavailableError) return 503;
  if (exception instanceof Argon2QueueFullError) return 503;
  return 500;
}

@Catch()
export class ApiExceptionFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const reply = host.switchToHttp().getResponse<FastifyReply>();
    const status = statusOf(exception);
    if (exception instanceof SessionStoreUnavailableError) {
      logger.warn({ message: 'Magasin de sessions indisponible : requête refusée (503)' });
    } else if (exception instanceof Argon2QueueFullError) {
      logger.warn({ message: 'File Argon2id pleine : requête refusée (503)' });
    } else if (status >= 500) {
      // Nom de l'erreur seulement : son message pourrait citer une donnée, un hôte ou un chemin.
      logger.error({
        message: 'Erreur inattendue',
        error: exception instanceof Error ? exception.name : 'inconnue',
      });
    }
    if (reply.sent) return;
    if (exception instanceof Argon2QueueFullError) {
      void reply.header('retry-after', String(exception.retryAfterSeconds));
    }
    if (exception instanceof ApiError && exception.retryAfterSeconds !== null) {
      void reply.header('retry-after', String(exception.retryAfterSeconds));
    }
    void reply.code(status).send(bodyOf(exception, status));
  }
}

function bodyOf(
  exception: unknown,
  status: number,
): ErrorResponse | ReauthRequiredResponse | PasswordRejectedResponse {
  if (exception instanceof ReauthRequiredError) return REAUTH_REQUIRED_BODY;
  if (exception instanceof PasswordRejectedError) return exception.body;
  const body = errorBody(status);
  if (!(exception instanceof ApiError) || exception.publicMessage === null) return body;
  return { ...body, message: exception.publicMessage };
}
