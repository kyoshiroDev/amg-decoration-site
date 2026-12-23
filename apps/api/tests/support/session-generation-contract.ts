// Contrat des étapes et de la génération des sessions (ADR-0024, section 1), éprouvé à l'identique sur
// le magasin en mémoire et sur Redis : sessions en attente à délais propres et hors de la limite,
// éviction selon l'appareil connu, création refusée sur génération périmée, promotions, « fermer les
// autres sessions », essais réservés, concurrence.
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { generateSessionToken } from '../../src/session/session-token.js';
import {
  MAX_PENDING_SESSIONS,
  PENDING_SESSION_POLICIES,
  SESSION_FAILURE_LIMIT,
  SESSION_POLICIES,
  type CreatedSession,
  type SessionAudience,
  type SessionStage,
  type SessionStore,
} from '../../src/session/session.types.js';
import { createSessionIn, type ContractSubject } from './session-store-contract.js';

const MINUTE = 60_000;

export interface GenerationSubject extends ContractSubject {
  /** Pose un témoin d'appareil de ce compte et de cette génération ; rend son jeton. */
  readonly plantDevice: (
    audience: SessionAudience,
    userId: string,
    generation: number,
  ) => Promise<string>;
  /** Génération du témoin, ou `null` s'il n'existe plus. */
  readonly deviceGeneration: (audience: SessionAudience, token: string) => Promise<number | null>;
}

export function describeSessionGenerationContract(
  name: string,
  makeSubject: () => Promise<GenerationSubject>,
): void {
  describe(`étapes et génération des sessions : ${name}`, () => {
    let subject: GenerationSubject | undefined;

    afterEach(async () => {
      await subject?.cleanup();
      subject = undefined;
    });

    async function setup() {
      subject = await makeSubject();
      const { store } = subject;
      const userId = randomUUID();
      const open = async (
        stage: SessionStage,
        options: { audience?: SessionAudience; knownDevice?: boolean } = {},
      ): Promise<CreatedSession> => {
        const audience = options.audience ?? 'CLIENT';
        return createSessionIn(store, {
          userId,
          audience,
          stage,
          device: 'Firefox sur Linux',
          network: '203.0.113.0/24',
          generation: await store.generation(userId, audience),
          knownDevice: options.knownDevice === true,
        });
      };
      const alive = async (session: { token: string }, audience: SessionAudience = 'CLIENT') =>
        (await store.validate(session.token, audience)).status === 'valid';
      return { ...subject, userId, open, alive };
    }

    describe('sessions en attente', () => {
      it.each(['MFA_REQUIRED', 'MFA_ENROLL'] as const)(
        '%s : délais propres, jamais ceux de la session complète',
        async (stage) => {
          const { open, alive, clock } = await setup();
          const policy = PENDING_SESSION_POLICIES[stage];
          const idle = await open(stage);
          clock.advance(policy.idleTimeoutMs - 1);
          expect(await alive(idle)).toBe(true);
          clock.advance(policy.idleTimeoutMs);
          expect(await alive(idle)).toBe(false);

          const busy = await open(stage);
          expect(busy.record.absoluteExpiresAt - busy.record.createdAt).toBe(
            policy.absoluteLifetimeMs,
          );
          for (let elapsed = MINUTE; elapsed < policy.absoluteLifetimeMs; elapsed += MINUTE) {
            clock.advance(MINUTE);
            expect(await alive(busy)).toBe(true);
          }
          clock.advance(MINUTE);
          expect(await alive(busy)).toBe(false);
        },
      );

      it('ne comptent pas dans la limite, n’évincent aucune session complète, ne sont pas listées', async () => {
        const { store, open, alive, userId, clock } = await setup();
        const complete = [];
        for (let i = 0; i < SESSION_POLICIES.CLIENT.maxSessions; i += 1) {
          complete.push(await open('AUTHENTICATED'));
          clock.advance(1);
        }
        for (let i = 0; i <= MAX_PENDING_SESSIONS; i += 1) {
          expect((await open('MFA_REQUIRED')).evicted).toEqual([]);
          clock.advance(1);
        }
        for (const session of complete) expect(await alive(session)).toBe(true);
        const listed = await store.list(userId, 'CLIENT');
        expect(listed.map((record) => record.stage)).toEqual(complete.map(() => 'AUTHENTICATED'));
      });

      it('au-delà de 3, la plus ancienne ouverte sans témoin est supprimée', async () => {
        const { open, alive, clock } = await setup();
        const known = await open('MFA_REQUIRED', { knownDevice: true });
        clock.advance(1);
        const unknown = await open('MFA_REQUIRED');
        clock.advance(1);
        const recent = await open('MFA_REQUIRED');
        clock.advance(1);
        const extra = await open('MFA_REQUIRED');
        expect(await alive(known)).toBe(true);
        expect(await alive(unknown)).toBe(false);
        expect(await alive(recent)).toBe(true);
        expect(await alive(extra)).toBe(true);
      });

      it('trois appareils connus : une session sans témoin est refusée, une connue remplace la plus ancienne', async () => {
        const { store, open, alive, userId, clock } = await setup();
        const first = await open('MFA_REQUIRED', { knownDevice: true });
        clock.advance(MINUTE);
        await open('MFA_REQUIRED', { knownDevice: true });
        await open('MFA_REQUIRED', { knownDevice: true });
        const refused = await store.create({
          userId,
          audience: 'CLIENT',
          stage: 'MFA_REQUIRED',
          device: null,
          network: null,
          generation: 0,
        });
        expect(refused).toEqual({
          status: 'full',
          retryAfterMs: PENDING_SESSION_POLICIES.MFA_REQUIRED.idleTimeoutMs - MINUTE,
        });
        expect(await alive(first)).toBe(true);
        const replacement = await open('MFA_REQUIRED', { knownDevice: true });
        expect(await alive(first)).toBe(false);
        expect(await alive(replacement)).toBe(true);
      });
    });

    describe('génération', () => {
      it('création refusée si la génération a changé depuis sa lecture', async () => {
        const { store, userId } = await setup();
        const session = {
          userId,
          audience: 'CLIENT',
          stage: 'AUTHENTICATED',
          device: null,
          network: null,
          generation: await store.generation(userId, 'CLIENT'),
        } as const;
        expect(await store.bumpGeneration(userId, 'CLIENT')).toBe(1);
        expect(await store.create(session)).toEqual({ status: 'stale' });
        expect(await store.list(userId, 'CLIENT')).toEqual([]);
        expect((await store.create({ ...session, generation: 1 })).status).toBe('created');
      });

      it('propre à chaque audience ; compte inconnu : 0', async () => {
        const { store, userId } = await setup();
        await store.bumpGeneration(userId, 'CLIENT');
        expect(await store.generation(userId, 'CLIENT')).toBe(1);
        expect(await store.generation(userId, 'ADMIN')).toBe(0);
        expect(await store.generation(null, 'CLIENT')).toBe(0);
      });

      it('validation, rotation et liste refusent une session d’une génération passée', async () => {
        const { store, open, alive, userId } = await setup();
        const first = await open('AUTHENTICATED');
        const second = await open('AUTHENTICATED');
        await store.bumpGeneration(userId, 'CLIENT');
        expect(await alive(first)).toBe(false);
        expect(await store.rotate(second.token, 'CLIENT')).toBeNull();
        expect(await store.list(userId, 'CLIENT')).toEqual([]);
      });

      it('tout révoquer : génération neuve, sessions en attente comprises', async () => {
        const { store, open, alive, userId } = await setup();
        const complete = await open('AUTHENTICATED');
        const pending = await open('MFA_ENROLL');
        expect(await store.revokeAll(userId, 'CLIENT')).toBe(2);
        expect(await store.generation(userId, 'CLIENT')).toBe(1);
        expect(await alive(complete)).toBe(false);
        expect(await alive(pending)).toBe(false);
      });
    });

    describe('promotion', () => {
      it('ordinaire : session complète neuve, sans INCR, autres sessions gardées', async () => {
        const { store, open, alive, userId, clock } = await setup();
        const other = await open('AUTHENTICATED');
        const pending = await open('MFA_REQUIRED', { knownDevice: true });
        clock.advance(2 * MINUTE);
        const promoted = await store.promote({
          token: pending.token,
          audience: 'CLIENT',
          stage: 'MFA_REQUIRED',
          sessionGeneration: 0,
        });
        expect(promoted?.record).toMatchObject({
          stage: 'AUTHENTICATED',
          createdAt: clock.now(),
          authenticatedAt: clock.now(),
          absoluteExpiresAt: clock.now() + SESSION_POLICIES.CLIENT.absoluteLifetimeMs,
          idleTimeoutMs: SESSION_POLICIES.CLIENT.idleTimeoutMs,
          generation: 0,
          failures: 0,
          knownDevice: true,
        });
        expect(promoted?.evicted).toEqual([]);
        expect(promoted?.revoked).toBe(0);
        expect(promoted?.token).not.toBe(pending.token);
        expect(promoted?.record.publicId).not.toBe(pending.record.publicId);
        expect(await alive(pending)).toBe(false);
        expect(await alive(other)).toBe(true);
        expect(await alive({ token: promoted?.token ?? '' })).toBe(true);
        expect(await store.generation(userId, 'CLIENT')).toBe(0);
      });

      it('applique la limite de sessions complètes et rend les révoquées', async () => {
        const { store, open, clock } = await setup();
        const oldest = await open('AUTHENTICATED');
        for (let i = 1; i < SESSION_POLICIES.CLIENT.maxSessions; i += 1) {
          clock.advance(1);
          await open('AUTHENTICATED');
        }
        clock.advance(1);
        const pending = await open('MFA_REQUIRED');
        const promoted = await store.promote({
          token: pending.token,
          audience: 'CLIENT',
          stage: 'MFA_REQUIRED',
          sessionGeneration: 0,
        });
        expect(promoted?.evicted).toEqual([oldest.record.publicId]);
      });

      it('premier enrôlement : aboutit avec G1, supprime les autres sessions sous une génération neuve', async () => {
        const { store, open, alive, userId } = await setup();
        const other = await open('AUTHENTICATED');
        const otherPending = await open('MFA_REQUIRED');
        const pending = await open('MFA_ENROLL');
        const secretChangeGeneration = await store.beginSecretChange(pending.record);
        expect(secretChangeGeneration).toBe(1);
        const promoted = await store.promote({
          token: pending.token,
          audience: 'CLIENT',
          stage: 'MFA_ENROLL',
          sessionGeneration: 0,
          secretChangeGeneration: secretChangeGeneration ?? -1,
        });
        expect(promoted?.revoked).toBe(2);
        expect(promoted?.record.generation).toBe(2);
        expect(await store.generation(userId, 'CLIENT')).toBe(2);
        expect(await alive(other)).toBe(false);
        expect(await alive(otherPending)).toBe(false);
        expect(await alive({ token: promoted?.token ?? '' })).toBe(true);
      });

      it('refusée : autre étape, autre audience, session complète, génération changée (session perdue)', async () => {
        const { store, open, alive, userId } = await setup();
        const pending = await open('MFA_REQUIRED');
        const complete = await open('AUTHENTICATED');
        const request = {
          token: pending.token,
          audience: 'CLIENT',
          stage: 'MFA_REQUIRED',
          sessionGeneration: 0,
        } as const;
        expect(await store.promote({ ...request, stage: 'MFA_ENROLL' })).toBeNull();
        expect(await store.promote({ ...request, audience: 'ADMIN' })).toBeNull();
        expect(await store.promote({ ...request, token: complete.token })).toBeNull();
        expect(await store.promote({ ...request, token: generateSessionToken() })).toBeNull();
        expect(await alive(pending)).toBe(true);
        await store.bumpGeneration(userId, 'CLIENT');
        expect(await store.promote(request)).toBeNull();
        expect(await alive(pending)).toBe(false);
      });

      it('expirée : refusée', async () => {
        const { store, open, clock } = await setup();
        const pending = await open('MFA_REQUIRED');
        clock.advance(PENDING_SESSION_POLICIES.MFA_REQUIRED.idleTimeoutMs);
        expect(
          await store.promote({
            token: pending.token,
            audience: 'CLIENT',
            stage: 'MFA_REQUIRED',
            sessionGeneration: 0,
          }),
        ).toBeNull();
      });

      it('deux promotions simultanées de la même session : une seule réussit', async () => {
        const { store, open, userId } = await setup();
        const pending = await open('MFA_REQUIRED');
        const request = {
          token: pending.token,
          audience: 'CLIENT',
          stage: 'MFA_REQUIRED',
          sessionGeneration: 0,
        } as const;
        const results = await Promise.all([store.promote(request), store.promote(request)]);
        expect(results.filter((result) => result !== null)).toHaveLength(1);
        expect(await store.list(userId, 'CLIENT')).toHaveLength(1);
      });
    });

    describe('fermer les autres sessions', () => {
      it('garde la courante sous un nouveau jeton et une génération neuve', async () => {
        const { store, open, alive, userId, clock } = await setup();
        const current = await open('AUTHENTICATED');
        const other = await open('AUTHENTICATED');
        const pending = await open('MFA_REQUIRED');
        clock.advance(MINUTE);
        const rotated = await store.revokeOthersAndRotate({
          token: current.token,
          audience: 'CLIENT',
          sessionGeneration: 0,
        });
        expect(rotated?.revoked).toBe(2);
        expect(rotated?.deviceToken).toBeNull();
        expect(rotated?.record).toMatchObject({
          stage: 'AUTHENTICATED',
          generation: 1,
          createdAt: current.record.createdAt,
          absoluteExpiresAt: current.record.absoluteExpiresAt,
          authenticatedAt: current.record.authenticatedAt,
        });
        for (const session of [current, other, pending]) expect(await alive(session)).toBe(false);
        expect(await store.list(userId, 'CLIENT')).toEqual([rotated?.record]);
        expect(await alive({ token: rotated?.token ?? '' })).toBe(true);
      });

      it('après un changement de secret (G1), ré-authentification à maintenant', async () => {
        const { store, open, clock } = await setup();
        const current = await open('AUTHENTICATED');
        await store.reserveAttempt(current.token, 'CLIENT');
        clock.advance(MINUTE);
        const secretChangeGeneration = (await store.beginSecretChange(current.record)) ?? -1;
        const rotated = await store.revokeOthersAndRotate({
          token: current.token,
          audience: 'CLIENT',
          sessionGeneration: 0,
          secretChangeGeneration,
          reauthenticated: true,
        });
        expect(rotated?.record).toMatchObject({
          generation: 2,
          authenticatedAt: clock.now(),
          failures: 0,
        });
      });

      it('réémet le témoin de l’appareil courant sous G2, l’ancien ne vaut plus rien', async () => {
        const { store, open, userId, plantDevice, deviceGeneration } = await setup();
        const current = await open('AUTHENTICATED');
        const deviceToken = await plantDevice('CLIENT', userId, 0);
        const rotated = await store.revokeOthersAndRotate({
          token: current.token,
          audience: 'CLIENT',
          sessionGeneration: 0,
          deviceToken,
        });
        const reissued = rotated?.deviceToken ?? '';
        expect(reissued).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(await deviceGeneration('CLIENT', reissued)).toBe(1);
        expect(await deviceGeneration('CLIENT', deviceToken)).toBeNull();
      });

      it('ne réémet pas un témoin d’un autre compte, d’une autre génération ou mal formé', async () => {
        const { store, open, userId, plantDevice } = await setup();
        await store.bumpGeneration(userId, 'CLIENT');
        for (const [index, deviceToken] of [
          await plantDevice('CLIENT', randomUUID(), 1),
          await plantDevice('CLIENT', userId, 0),
          'pas-un-jeton',
          null,
        ].entries()) {
          const current = await open('AUTHENTICATED');
          const rotated = await store.revokeOthersAndRotate({
            token: current.token,
            audience: 'CLIENT',
            sessionGeneration: index + 1,
            deviceToken,
          });
          expect(rotated).not.toBeNull();
          expect(rotated?.deviceToken).toBeNull();
        }
      });

      it('refusé depuis une session en attente', async () => {
        const { store, open, alive } = await setup();
        const pending = await open('MFA_REQUIRED');
        const request = { token: pending.token, audience: 'CLIENT', sessionGeneration: 0 } as const;
        expect(await store.revokeOthersAndRotate(request)).toBeNull();
        expect(await alive(pending)).toBe(true);
      });

      it('G1 ≠ G0 + 1 : refus avant toute modification', async () => {
        const { store, open, userId } = await setup();
        const current = await open('AUTHENTICATED');
        await store.bumpGeneration(userId, 'CLIENT');
        expect(await store.beginSecretChange(current.record)).toBeNull();
      });

      it('une session validée avant l’INCR₁ d’un autre changement ne peut plus se réécrire', async () => {
        const { store, open, alive } = await setup();
        const attacker = await open('AUTHENTICATED');
        const owner = await open('AUTHENTICATED');
        // La requête de l'attaquant a passé la garde (G0) ; le titulaire change son mot de passe.
        const secretChangeGeneration = (await store.beginSecretChange(owner.record)) ?? -1;
        const late = { token: attacker.token, audience: 'CLIENT', sessionGeneration: 0 } as const;
        expect(await store.revokeOthersAndRotate(late)).toBeNull();
        const rotated = await store.revokeOthersAndRotate({
          token: owner.token,
          audience: 'CLIENT',
          sessionGeneration: 0,
          secretChangeGeneration,
        });
        expect(rotated).not.toBeNull();
        expect(await store.revokeOthersAndRotate(late)).toBeNull();
        expect(await alive(attacker)).toBe(false);
        expect(await alive({ token: rotated?.token ?? '' })).toBe(true);
      });

      it('deux « fermer les autres sessions » concurrents : une seule session survit', async () => {
        const { store, open, userId } = await setup();
        const sessions = [await open('AUTHENTICATED'), await open('AUTHENTICATED')];
        const results = await Promise.all(
          sessions.map(({ token }) =>
            store.revokeOthersAndRotate({ token, audience: 'CLIENT', sessionGeneration: 0 }),
          ),
        );
        const winners = results.filter((result) => result !== null);
        expect(winners).toHaveLength(1);
        expect(await store.list(userId, 'CLIENT')).toEqual([winners[0]?.record]);
      });

      it('changement de secret concurrent d’un « fermer les autres sessions » : jamais deux sessions', async () => {
        const { store, open, userId } = await setup();
        for (let round = 0; round < 10; round += 1) {
          const generation = await store.generation(userId, 'CLIENT');
          const [first, second] = [await open('AUTHENTICATED'), await open('AUTHENTICATED')];
          const change = async () => {
            const secretChangeGeneration = await store.beginSecretChange(first.record);
            if (secretChangeGeneration === null) return null;
            return store.revokeOthersAndRotate({
              token: first.token,
              audience: 'CLIENT',
              sessionGeneration: generation,
              secretChangeGeneration,
            });
          };
          const closeOthers = () =>
            store.revokeOthersAndRotate({
              token: second.token,
              audience: 'CLIENT',
              sessionGeneration: generation,
            });
          const closingFirst = round % 2 === 0 ? null : closeOthers();
          const changing = change();
          const [changed, closed] = await Promise.all([changing, closingFirst ?? closeOthers()]);
          const listed = await store.list(userId, 'CLIENT');
          // Le changement qui aboutit laisse sa seule session ; perdu, il déconnecte le compte.
          expect(listed).toEqual(changed === null ? [] : [changed.record]);
          if (changed !== null) expect(closed).toBeNull();
          await store.revokeAll(userId, 'CLIENT');
        }
      });
    });

    describe('essais dans une session', () => {
      const failures = async (store: SessionStore, token: string): Promise<number | null> => {
        const lookup = await store.validate(token, 'CLIENT');
        return lookup.status === 'valid' ? lookup.record.failures : null;
      };

      it('réserve puis compte chaque échec ; révoque la session au dernier', async () => {
        const { store, open, alive } = await setup();
        const pending = await open('MFA_REQUIRED');
        for (let count = 1; count <= SESSION_FAILURE_LIMIT; count += 1) {
          expect(await store.reserveAttempt(pending.token, 'CLIENT')).toBe('reserved');
          expect(await failures(store, pending.token)).toBe(count);
          const last = count === SESSION_FAILURE_LIMIT;
          expect(await store.settleAttempt(pending.token, 'CLIENT', 'failed')).toBe(
            last ? 'revoked' : 'kept',
          );
          expect(await alive(pending)).toBe(!last);
        }
        expect(await store.reserveAttempt(pending.token, 'CLIENT')).toBe('absent');
        expect(await store.settleAttempt(pending.token, 'CLIENT', 'failed')).toBe('absent');
      });

      it('18 réservations simultanées : 5 accordées, session gardée tant que rien n’a échoué', async () => {
        const { store, open, alive } = await setup();
        const session = await open('AUTHENTICATED');
        const reserve = () => store.reserveAttempt(session.token, 'CLIENT');
        const results = await Promise.all(Array.from({ length: 18 }, reserve));
        expect(results.filter((result) => result === 'reserved')).toHaveLength(
          SESSION_FAILURE_LIMIT,
        );
        expect(results.filter((result) => result === 'exhausted')).toHaveLength(13);
        expect(await alive(session)).toBe(true);
        expect(await store.settleAttempt(session.token, 'CLIENT', 'failed')).toBe('revoked');
        expect(await alive(session)).toBe(false);
      });

      it('essai rendu : ne compte plus, jamais sous zéro ; réussite : remise à zéro', async () => {
        const { store, open } = await setup();
        const { token } = await open('AUTHENTICATED');
        expect(await store.settleAttempt(token, 'CLIENT', 'released')).toBe('kept');
        expect(await failures(store, token)).toBe(0);
        for (let i = 0; i < SESSION_FAILURE_LIMIT; i += 1) {
          await store.reserveAttempt(token, 'CLIENT');
        }
        expect(await store.settleAttempt(token, 'CLIENT', 'released')).toBe('kept');
        expect(await failures(store, token)).toBe(SESSION_FAILURE_LIMIT - 1);
        // Un échec parmi des essais tous rendus ou en cours sous la limite ne ferme rien.
        expect(await store.settleAttempt(token, 'CLIENT', 'failed')).toBe('kept');
        expect(await store.settleAttempt(token, 'CLIENT', 'succeeded')).toBe('kept');
        expect(await failures(store, token)).toBe(0);
      });

      it('une rotation garde les essais ; une ré-authentification réussie les remet à zéro', async () => {
        const { store, open } = await setup();
        const session = await open('AUTHENTICATED');
        await Promise.all([1, 2, 3].map(() => store.reserveAttempt(session.token, 'CLIENT')));
        const plain = await store.rotate(session.token, 'CLIENT');
        expect(plain?.record.failures).toBe(3);
        const reauthenticated = await store.rotate(plain?.token ?? '', 'CLIENT', {
          reauthenticated: true,
        });
        expect(reauthenticated?.record.failures).toBe(0);
      });

      it('rien n’est réservé ni réglé depuis l’autre audience', async () => {
        const { store, open } = await setup();
        const { token } = await open('AUTHENTICATED');
        expect(await store.reserveAttempt(token, 'ADMIN')).toBe('absent');
        expect(await failures(store, token)).toBe(0);
        await store.reserveAttempt(token, 'CLIENT');
        expect(await store.settleAttempt(token, 'ADMIN', 'succeeded')).toBe('absent');
        expect(await failures(store, token)).toBe(1);
      });
    });
  });
}
