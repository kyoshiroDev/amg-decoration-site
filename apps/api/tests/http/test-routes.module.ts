// Routes réservées aux tests HTTP, greffées sur AppModule : POST publics pour éprouver les parseurs
// (Fastify ne contrôle le type du corps, 415, que pour une route existante), sous le préfixe de
// l'atelier (garde d'hôte) ; la garde CSRF s'y applique (jeton pré-session, Origin, Sec-Fetch-Site).
import { Body, Controller, HttpCode, Module, Post } from '@nestjs/common';
import { PreSession, Public } from '../../src/access/access.decorators.js';
import {
  PRE_SESSION_COOKIE_NAMES,
  derivePreSessionCsrfToken,
} from '../../src/access/pre-session.js';
import { AppModule } from '../../src/app.module.js';

/** Cookie pré-session fixe des tests (jeton public, sans valeur). */
const PRE_SESSION_TOKEN = 'A'.repeat(43);
export const ADMIN_PRE_SESSION_COOKIE = `${PRE_SESSION_COOKIE_NAMES.ADMIN}=${PRE_SESSION_TOKEN}`;

/** En-têtes d'une écriture publique légitime sur l'hôte admin de test. */
export const ADMIN_SAME_ORIGIN = Object.freeze({
  host: 'admin.example.test',
  origin: 'https://admin.example.test',
  'sec-fetch-site': 'same-origin',
  cookie: ADMIN_PRE_SESSION_COOKIE,
  'x-csrf-token': derivePreSessionCsrfToken(PRE_SESSION_TOKEN),
});

@Controller('admin/test')
@Public()
@PreSession()
class TestRoutesController {
  @Post('echo')
  @HttpCode(200)
  echo(@Body() body: unknown): { readonly received: unknown } {
    return { received: body };
  }
}

@Module({ imports: [AppModule], controllers: [TestRoutesController] })
export class TestRoutesModule {}
