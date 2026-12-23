// Contrat des compteurs de blocage et des témoins d'appareil (ADR-0024, section 4), éprouvé à
// l'identique en mémoire et sur Redis : progression, plafond, durées de vie, concurrence, compte
// inconnu, contournement par le témoin, génération, nombre de témoins.
import { randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  LOCK_POLICIES,
  codeTargets,
  deviceTargets,
  enrollmentLinkTargets,
  enrollmentTargets,
  passwordTargets,
  type AttemptTarget,
  type DeviceWitness,
} from '../../src/auth/throttle/lock-policies.js';
import {
  LOCK_ALERT_WINDOW_MS,
  MAX_DEVICES,
  type AttemptStore,
  type DeviceStore,
} from '../../src/auth/throttle/throttle.types.js';
import {
  DEVICE_TTL_MS,
  type SessionAudience,
  type SessionStore,
} from '../../src/session/session.types.js';
import type { TestClock } from './memory-session-store.js';

export interface ThrottleSubject {
  readonly store: AttemptStore & DeviceStore;
  readonly sessions: SessionStore;
  readonly clock: TestClock;
  /**
   * Avance l'horloge et fait expirer les clés dont la vie est écoulée (l'heure de Redis, elle, ne
   * s'avance pas : le test d'intégration raccourcit d'autant leur vie restante).
   */
  readonly elapse: (ms: number) => Promise<void>;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const accountHash = (): string => randomBytes(32).toString('hex');

export function describeThrottleStoreContract(
  name: string,
  makeSubject: () => Promise<ThrottleSubject>,
): void {
  describe(`compteurs de blocage : ${name}`, () => {
    /** Réserve une tentative ; rend le blocage posé en minutes, ou « attendre N min ». */
    async function attempt(store: AttemptStore, targets: readonly AttemptTarget[]) {
      const outcome = await store.attempt(targets);
      if (outcome.status === 'locked') return `attendre ${String(outcome.retryAfterMs / MINUTE)}`;
      if (outcome.status === 'device-gone') return 'témoin disparu';
      return Math.max(...outcome.counters.map((counter) => counter.lockMs)) / MINUTE;
    }

    async function issueDevice(subject: ThrottleSubject, userId: string): Promise<DeviceWitness> {
      const generation = await subject.sessions.generation(userId, 'CLIENT');
      const token = await subject.store.issue({ userId, audience: 'CLIENT', generation });
      const witness = await subject.store.read(token, 'CLIENT');
      if (witness === null) throw new Error('témoin non émis');
      return witness;
    }

    it('mot de passe : 5 admises, puis 1, 2, 4, 8, 15 minutes (plafond)', async () => {
      const subject = await makeSubject();
      const [, targets] = passwordTargets('CLIENT', accountHash(), '203.0.113.1');
      const only = targets === undefined ? [] : [targets];
      for (let i = 1; i < 5; i += 1) expect(await attempt(subject.store, only)).toBe(0);
      for (const minutes of [1, 2, 4, 8, 15, 15]) {
        expect(await attempt(subject.store, only)).toBe(minutes);
        expect(await attempt(subject.store, only)).toBe(`attendre ${String(minutes)}`);
        await subject.elapse(minutes * MINUTE);
      }
    });

    it.each(['totp', 'recovery'] as const)(
      '%s : 15 minutes doublées, plafond de 24 h, compteurs distincts',
      async (factor) => {
        const subject = await makeSubject();
        const userId = randomUUID();
        const targets = codeTargets(factor, 'CLIENT', userId);
        for (let i = 1; i < 5; i += 1) expect(await attempt(subject.store, targets)).toBe(0);
        for (const minutes of [15, 30, 60, 120, 240, 480, 960, 1440, 1440]) {
          expect(await attempt(subject.store, targets)).toBe(minutes);
          await subject.elapse(minutes * MINUTE);
        }
        const other = factor === 'totp' ? 'recovery' : 'totp';
        expect(await attempt(subject.store, codeTargets(other, 'CLIENT', userId))).toBe(0);
        expect(await attempt(subject.store, codeTargets(factor, 'ADMIN', userId))).toBe(0);
      },
    );

    it('IP et compte : 10 tentatives, comptées ensemble avec le compte seul, ou pas du tout', async () => {
      const subject = await makeSubject();
      const hash = accountHash();
      const targets = passwordTargets('CLIENT', hash, '203.0.113.1');
      const [ipAccount, account] = targets;
      if (ipAccount === undefined || account === undefined) throw new Error('compteurs attendus');
      for (let i = 0; i < 5; i += 1) await subject.store.attempt(targets);
      // Compte seul bloqué : le refus ne compte rien, ni sur l'IP ni sur le compte.
      expect(await subject.store.attempt(targets)).toEqual({
        status: 'locked',
        scope: 'account',
        retryAfterMs: MINUTE,
      });
      for (let i = 6; i < 10; i += 1) expect(await attempt(subject.store, [ipAccount])).toBe(0);
      expect(await attempt(subject.store, [ipAccount])).toBe(15);
      await subject.elapse(MINUTE);
      expect(await subject.store.attempt(targets)).toMatchObject({
        status: 'locked',
        scope: 'ip-account',
      });
      // Autre adresse IP : seul le compte compte.
      const elsewhere = passwordTargets('CLIENT', hash, '203.0.113.2');
      expect(await attempt(subject.store, elsewhere)).toBe(2);
    });

    it('50 tentatives concurrentes : exactement 5 admises', async () => {
      const { store } = await makeSubject();
      const [, account] = passwordTargets('CLIENT', accountHash(), '203.0.113.1');
      const targets = account === undefined ? [] : [account];
      const outcomes = await Promise.all(Array.from({ length: 50 }, () => store.attempt(targets)));
      expect(outcomes.filter((outcome) => outcome.status === 'admitted')).toHaveLength(5);
      expect(outcomes.filter((outcome) => outcome.status === 'locked')).toHaveLength(45);
    });

    it('un compteur sous le seuil est oublié après 15 minutes', async () => {
      const subject = await makeSubject();
      const [, account] = passwordTargets('CLIENT', accountHash(), '203.0.113.1');
      const targets = account === undefined ? [] : [account];
      for (let i = 0; i < 4; i += 1) await subject.store.attempt(targets);
      await subject.elapse(15 * MINUTE);
      for (let i = 0; i < 4; i += 1) expect(await attempt(subject.store, targets)).toBe(0);
    });

    it('bloqué, il garde sa progression jusqu’à une heure après la fin du blocage', async () => {
      const subject = await makeSubject();
      const [, account] = passwordTargets('CLIENT', accountHash(), '203.0.113.1');
      const targets = account === undefined ? [] : [account];
      for (let i = 0; i < 5; i += 1) await subject.store.attempt(targets);
      await subject.elapse(MINUTE + HOUR - 1_000);
      expect(await attempt(subject.store, targets)).toBe(2);
      await subject.elapse(2 * MINUTE + HOUR);
      expect(await attempt(subject.store, targets)).toBe(0);
    });

    it('le succès efface les compteurs de la tentative', async () => {
      const { store } = await makeSubject();
      const targets = passwordTargets('CLIENT', accountHash(), '203.0.113.1');
      for (let i = 0; i < 5; i += 1) await store.attempt(targets);
      await store.clear(targets);
      expect(await attempt(store, targets)).toBe(0);
    });

    it('code d’enrôlement : jamais plus de 5 essais, même concurrents, par compte ou par lien', async () => {
      const subject = await makeSubject();
      const lifetime = 40 * MINUTE;
      for (const targets of [
        enrollmentTargets('ADMIN', randomUUID()),
        enrollmentLinkTargets('ADMIN', randomBytes(32), lifetime),
      ]) {
        const outcomes = await Promise.all(
          Array.from({ length: 12 }, () => subject.store.attempt(targets)),
        );
        expect(outcomes.filter((outcome) => outcome.status === 'admitted')).toHaveLength(5);
        await subject.elapse(LOCK_POLICIES.enrollment.baseMs - 1_000);
        expect((await subject.store.attempt(targets)).status).toBe('locked');
        // Code révoqué : l'appelant efface le compteur, le code suivant repart de zéro.
        await subject.store.clear(targets);
        expect(await attempt(subject.store, targets)).toBe(0);
      }
    });

    it.each(['password', 'totp', 'recovery'] as const)(
      'témoin d’appareil (%s) : contourne les compteurs du compte, a les siens, ne les efface pas',
      async (factor) => {
        const subject = await makeSubject();
        const { store } = subject;
        const userId = randomUUID();
        const witness = await issueDevice(subject, userId);
        const accountTargets =
          factor === 'password'
            ? passwordTargets('CLIENT', accountHash(), '203.0.113.1')
            : codeTargets(factor, 'CLIENT', userId);
        for (let i = 0; i < 5; i += 1) await store.attempt(accountTargets);
        expect((await store.attempt(accountTargets)).status).toBe('locked');
        const targets = deviceTargets(factor, 'CLIENT', witness);
        for (let i = 1; i < 5; i += 1) expect(await attempt(store, targets)).toBe(0);
        const minutes = factor === 'password' ? 1 : 15;
        expect(await attempt(store, targets)).toBe(minutes);
        expect(await attempt(store, targets)).toBe(`attendre ${String(minutes)}`);
        await store.clear(targets);
        expect(await attempt(store, targets)).toBe(0);
        expect((await store.attempt(accountTargets)).status).toBe('locked');
      },
    );

    it('témoin disparu ou de génération périmée : rien n’est compté ni recréé', async () => {
      const subject = await makeSubject();
      const { store } = subject;
      const witness = await issueDevice(subject, randomUUID());
      const stale = { ...witness, generation: witness.generation + 1 };
      expect(await attempt(store, deviceTargets('totp', 'CLIENT', stale))).toBe('témoin disparu');
      await store.drop(witness, 'CLIENT');
      const targets = deviceTargets('totp', 'CLIENT', witness);
      expect(await attempt(store, targets)).toBe('témoin disparu');
      await store.clear(targets);
      expect(await attempt(store, targets)).toBe('témoin disparu');
    });

    it('alerte de blocage : une fois par compte et par heure', async () => {
      const subject = await makeSubject();
      const userId = randomUUID();
      expect(await subject.store.claimLockAlert(userId, 'ADMIN')).toBe(true);
      expect(await subject.store.claimLockAlert(userId, 'ADMIN')).toBe(false);
      expect(await subject.store.claimLockAlert(randomUUID(), 'ADMIN')).toBe(true);
      await subject.elapse(LOCK_ALERT_WINDOW_MS);
      expect(await subject.store.claimLockAlert(userId, 'ADMIN')).toBe(true);
    });
  });

  describe(`témoins d’appareil : ${name}`, () => {
    const issue = (
      subject: ThrottleSubject,
      userId: string,
      generation = 0,
      previousToken: string | null = null,
      audience: SessionAudience = 'CLIENT',
    ) => subject.store.issue({ userId, audience, generation, previousToken });

    it('émis, relu, lié à l’audience, expiré à 90 jours', async () => {
      const subject = await makeSubject();
      const userId = randomUUID();
      const token = await issue(subject, userId);
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(await subject.store.read(token, 'CLIENT')).toMatchObject({ userId, generation: 0 });
      expect(await subject.store.read(token, 'ADMIN')).toBeNull();
      await subject.elapse(DEVICE_TTL_MS);
      expect(await subject.store.read(token, 'CLIENT')).toBeNull();
    });

    it('remplace le témoin présenté, même celui d’un autre compte du même navigateur', async () => {
      const subject = await makeSubject();
      const first = await issue(subject, randomUUID());
      const second = await issue(subject, randomUUID(), 0, first);
      expect(await subject.store.read(first, 'CLIENT')).toBeNull();
      expect(await subject.store.read(second, 'CLIENT')).not.toBeNull();
    });

    it('n’est pas émis sous une génération périmée', async () => {
      const subject = await makeSubject();
      const userId = randomUUID();
      await subject.sessions.bumpGeneration(userId, 'CLIENT');
      expect(await issue(subject, userId, 0)).toBeNull();
      expect(await issue(subject, userId, 1)).not.toBeNull();
    });

    it('50 connexions sans cookie du même compte : 10 témoins au plus, les plus récents', async () => {
      const subject = await makeSubject();
      const userId = randomUUID();
      const tokens: (string | null)[] = [];
      for (let i = 0; i < 50; i += 1) {
        tokens.push(await issue(subject, userId));
        subject.clock.advance(1);
      }
      const read = await Promise.all(tokens.map((token) => subject.store.read(token, 'CLIENT')));
      expect(read.filter((witness) => witness !== null)).toHaveLength(MAX_DEVICES);
      expect(read.slice(-MAX_DEVICES).every((witness) => witness !== null)).toBe(true);
    });

    it('un changement de génération les périme tous ; l’émission suivante les supprime', async () => {
      const subject = await makeSubject();
      const userId = randomUUID();
      const old = await issue(subject, userId);
      await subject.sessions.revokeAll(userId, 'CLIENT');
      expect((await subject.store.read(old, 'CLIENT'))?.generation).toBe(0);
      await issue(subject, userId, 1);
      expect(await subject.store.read(old, 'CLIENT')).toBeNull();
    });

    it.each([null, undefined, '', 'court', 'é'.repeat(43), `${'A'.repeat(42)}=`, 'A'.repeat(44)])(
      'cookie mal formé (%j) : ignoré',
      async (token) => {
        const { store } = await makeSubject();
        expect(await store.read(token, 'CLIENT')).toBeNull();
      },
    );
  });
}
