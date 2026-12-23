// Refus décidé par un service d'authentification (ADR-0024) : code HTTP, message fixe en français et
// `Retry-After` éventuel. Le corps garde la forme commune (error-bodies.ts) ; le message est une
// constante du code, jamais une donnée du compte ni de la requête.
export interface ApiErrorOptions {
  /** Message fixe ; par défaut, celui du code HTTP. */
  readonly message?: string;
  readonly retryAfterMs?: number;
}

export class ApiError extends Error {
  readonly status: number;
  readonly publicMessage: string | null;
  /** Secondes entières, arrondies au supérieur, une au moins. */
  readonly retryAfterSeconds: number | null;

  constructor(status: number, options: ApiErrorOptions = {}) {
    super(`Refus ${String(status)}`);
    this.name = 'ApiError';
    this.status = status;
    this.publicMessage = options.message ?? null;
    this.retryAfterSeconds =
      options.retryAfterMs === undefined
        ? null
        : Math.max(1, Math.ceil(options.retryAfterMs / 1_000));
  }
}

/** 429 d'un compteur ou d'un limiteur : même corps que la limite globale. */
export function tooManyRequests(retryAfterMs: number): ApiError {
  return new ApiError(429, { retryAfterMs });
}
