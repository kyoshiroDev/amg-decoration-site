// Activation sur PostgreSQL et Redis réels (ADR-0024, section 7) : usage unique sous concurrence, lien
// intact après un code faux puis révoqué au 5e, lien d'un admin refusé sur l'hôte des clients.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Browser } from '../support/browser.js';
import { PASSWORD, WRONG_PASSWORD } from '../support/credentials.js';
import { RealApp } from '../support/real-app.js';

const PATH = '/auth/activation';
let t: RealApp;

beforeAll(async () => {
  t = await RealApp.start();
});
afterAll(async () => {
  await t.close();
});

async function visitor(audience: 'ADMIN' | 'CLIENT'): Promise<Browser> {
  const browser = t.browser(audience);
  await browser.get('/auth/pre-session');
  return browser;
}

describe('activation', () => {
  it('deux activations simultanées : le lien ne sert qu’une fois', async () => {
    const { id } = await t.seed('CLIENT', {}, 'INVITED');
    const token = await t.issueLink(id, 'INVITATION');
    const browsers = [await visitor('CLIENT'), await visitor('CLIENT')];
    const results = await Promise.all(
      browsers.map((browser) => browser.post(PATH, { token, password: PASSWORD })),
    );
    const statuses = results.map(({ statusCode }) => statusCode);
    // Le `INCR₁` du perdant peut aussi invalider la session du gagnant (401) : jamais deux sessions.
    expect(statuses.filter((status) => status === 200).length).toBeLessThanOrEqual(1);
    expect(statuses).toContain(400);
    expect((await t.accounts.prisma.user.findUnique({ where: { id } }))?.status).toBe('ACTIVE');
    const types = (await t.events(id)).map(({ type }) => type);
    expect(types.filter((type) => type === 'ACTIVATION_LINK_CONSUMED')).toHaveLength(1);
  });

  it('activation et désactivation simultanées : compte désactivé, aucune session', async () => {
    const { id } = await t.seed('CLIENT', {}, 'INVITED');
    const token = await t.issueLink(id, 'INVITATION');
    const browser = await visitor('CLIENT');
    // Ordre imposé à toute désactivation (ADR-0024, section 1).
    const disable = async (): Promise<void> => {
      await t.sessions.bumpGeneration(id, 'CLIENT');
      await t.accounts.setStatus(id, 'DISABLED');
      await t.sessions.revokeAll(id, 'CLIENT');
    };
    await Promise.all([browser.post(PATH, { token, password: PASSWORD }), disable()]);
    const { status } = await t.accounts.prisma.user.findUniqueOrThrow({ where: { id } });
    expect(status).toBe('DISABLED');
    expect(await t.sessions.list(id, 'CLIENT')).toHaveLength(0);
  });

  it('admin : code faux, lien intact ; au 5e, lien révoqué ; jamais admis sur `espace.`', async () => {
    const { id } = await t.seed('ADMIN', { factor: true });
    const token = await t.issueLink(id, 'MFA_RESET');
    const enrollmentCode = await t.issueEnrollmentCode(id);
    const body = { token, password: WRONG_PASSWORD };
    const crossed = await (await visitor('CLIENT')).post(PATH, { ...body, enrollmentCode });
    const unknown = {
      ...body,
      token: Buffer.from(randomUUID().slice(0, 32)).toString('base64url'),
    };
    const missing = await (await visitor('CLIENT')).post(PATH, unknown);
    expect([crossed.statusCode, crossed.json()]).toEqual([missing.statusCode, missing.json()]);

    const browser = await visitor('ADMIN');
    for (let i = 0; i < 5; i += 1) {
      const wrong = { ...body, enrollmentCode: '0000-0000-0000-0000-0000-0000' };
      expect((await browser.post(PATH, wrong)).statusCode).toBe(401);
    }
    expect((await browser.post(PATH, { ...body, enrollmentCode })).statusCode).toBe(400);
    expect(await t.sessions.generation(id, 'ADMIN')).toBe(0);
    const types = (await t.events(id)).map(({ type }) => type);
    expect(types).toContain('ACTIVATION_LINK_REVOKED');
  });
});
