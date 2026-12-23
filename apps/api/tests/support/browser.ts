// Navigateur minimal des tests d'authentification : boîte à cookies d'un hôte, jeton CSRF de la
// dernière réponse, en-têtes de même origine. Il passe par les vraies routes, comme l'application.
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { SessionAudience } from '@amg/shared-schemas';
import type { LightMyRequestResponse } from 'fastify';
import { HOSTS, ORIGINS, PREFIXES } from '../http/support.js';

export class Browser {
  readonly cookies = new Map<string, string>();
  csrf = '';

  constructor(
    readonly app: NestFastifyApplication,
    readonly audience: SessionAudience,
    public remoteAddress = '203.0.113.7',
  ) {}

  get(path: string): Promise<LightMyRequestResponse> {
    return this.#send('GET', path);
  }

  post(path: string, payload: object = {}): Promise<LightMyRequestResponse> {
    return this.#send('POST', path, payload);
  }

  /** Connexion complète : pré-session, puis mot de passe. */
  async login(email: string, password: string): Promise<LightMyRequestResponse> {
    await this.get('/auth/pre-session');
    return this.post('/auth/login', { email, password });
  }

  async #send(
    method: 'GET' | 'POST',
    path: string,
    payload?: object,
  ): Promise<LightMyRequestResponse> {
    const response = await this.app.inject({
      method,
      url: `${PREFIXES[this.audience]}${path}`,
      remoteAddress: this.remoteAddress,
      headers: {
        host: HOSTS[this.audience],
        'sec-fetch-site': 'same-origin',
        cookie: [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; '),
        ...(method === 'GET' ? {} : { origin: ORIGINS[this.audience], 'x-csrf-token': this.csrf }),
      },
      ...(payload === undefined ? {} : { payload }),
    });
    for (const { name, value } of response.cookies) {
      if (value === '') this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    if (response.statusCode === 200) {
      const body: unknown = response.json();
      if (typeof body === 'object' && body !== null && 'csrfToken' in body) {
        this.csrf = String(body.csrfToken);
      }
    }
    return response;
  }
}
