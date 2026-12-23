// Contrat des changements de facteur (ADR-0024, sections 1 et 3), éprouvé en mémoire et sur
// PostgreSQL : paires concurrentes, une seule aboutit ; un refus n'a rien consommé.
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { FactorProof } from '../../src/auth/account/account-store.js';
import type {
  FactorEnrollment,
  SecretChangeOutcome,
} from '../../src/auth/account/secret-change.js';
import { TEST_PHC, randomFactor, type AccountSubject } from './account-store-contract.js';

const hmac = (): Buffer<ArrayBuffer> => Buffer.from(randomBytes(32));
const batch = (): Buffer<ArrayBuffer>[] => Array.from({ length: 10 }, hmac);
const statuses = (outcomes: readonly SecretChangeOutcome[]): string[] =>
  outcomes.map(({ status }) => status).sort();

function enrollment(userId: string, target: FactorEnrollment['target']): FactorEnrollment {
  // Champs du secret seulement : `lastUsedStep` vient de `step`.
  const { secretCiphertext, secretIv, secretAuthTag, keyVersion } = randomFactor();
  const secret = { secretCiphertext, secretIv, secretAuthTag, keyVersion };
  return { userId, secret, step: 2_000, recoveryHmacs: batch(), target };
}
const FIRST = { kind: 'first', enrollmentCodeId: null } as const;

export function describeFactorChangesContract(name: string, subject: () => AccountSubject): void {
  describe(`changements de facteur : ${name}`, () => {
    it('deux premiers enrôlements simultanés : un seul facteur, dix codes', async () => {
      const { store, seed } = subject();
      const { id } = await seed({ passwordHash: TEST_PHC });
      const outcomes = await Promise.all([
        store.enrollFactor(enrollment(id, FIRST)),
        store.enrollFactor(enrollment(id, FIRST)),
      ]);
      expect(statuses(outcomes)).toEqual(['conflict', 'done']);
      expect((await store.confirmedFactor(id))?.lastUsedStep).toBe(2_000);
      expect(await store.unusedRecoveryCodes(id)).toHaveLength(10);
    });

    it('code d’enrôlement : consommé une fois, laissé intact par un conflit', async () => {
      const { store, seed } = subject();
      const { id } = await seed({
        role: 'ADMIN',
        passwordHash: TEST_PHC,
        factor: randomFactor(),
        enrollmentHmac: hmac(),
      });
      const live = await store.liveEnrollmentCode(id);
      const target = { kind: 'first', enrollmentCodeId: live?.id ?? '' } as const;
      expect(await store.enrollFactor(enrollment(id, target))).toEqual({ status: 'conflict' });
      expect(await store.liveEnrollmentCode(id)).toMatchObject({ id: live?.id });

      const other = await seed({ passwordHash: TEST_PHC, enrollmentHmac: hmac() });
      const code = await store.liveEnrollmentCode(other.id);
      const first = { kind: 'first', enrollmentCodeId: code?.id ?? '' } as const;
      // Le code d'un autre compte ne vaut rien.
      expect(await store.enrollFactor(enrollment(other.id, target))).toEqual({
        status: 'proof-refused',
      });
      expect(await store.enrollFactor(enrollment(other.id, first))).toMatchObject({
        status: 'done',
      });
      expect(await store.liveEnrollmentCode(other.id)).toBeNull();
    });

    it('code d’enrôlement révoqué : refusé', async () => {
      const { store, seed } = subject();
      const { id } = await seed({ passwordHash: TEST_PHC, enrollmentHmac: hmac() });
      const live = await store.liveEnrollmentCode(id);
      await store.revokeEnrollmentCode(live?.id ?? '');
      expect(await store.liveEnrollmentCode(id)).toBeNull();
      const target = { kind: 'first', enrollmentCodeId: live?.id ?? '' } as const;
      expect(await store.enrollFactor(enrollment(id, target))).toEqual({ status: 'proof-refused' });
      expect(await store.confirmedFactor(id)).toBeNull();
    });

    it('deux remplacements simultanés : un seul, preuves non consommées par le perdant', async () => {
      const { store, seed } = subject();
      const factor = randomFactor(100);
      const { id } = await seed({ passwordHash: TEST_PHC, factor });
      const replace = (step: number): Promise<SecretChangeOutcome> =>
        store.enrollFactor(
          enrollment(id, {
            kind: 'replacement',
            previousCiphertext: factor.secretCiphertext,
            proof: { method: 'totp', step, secretCiphertext: factor.secretCiphertext },
          }),
        );
      // Pas au-delà de celui du nouveau facteur : seul le changement de secret peut l'arrêter.
      const outcomes = await Promise.all([replace(3_000), replace(3_001)]);
      expect(statuses(outcomes)).toEqual(['conflict', 'done']);
      expect((await store.confirmedFactor(id))?.lastUsedStep).toBe(2_000);
      expect(await store.unusedRecoveryCodes(id)).toHaveLength(10);
    });

    it('preuve de l’ancien facteur après son remplacement : ne vaut plus rien', async () => {
      const { store, seed } = subject();
      const factor = randomFactor(100);
      const previousCiphertext = factor.secretCiphertext;
      const { id } = await seed({ passwordHash: TEST_PHC, factor });
      const proved = (step: number) =>
        ({ method: 'totp', step, secretCiphertext: previousCiphertext }) as const;
      const target = { kind: 'replacement', previousCiphertext, proof: proved(1_000) } as const;
      expect(await store.enrollFactor(enrollment(id, target))).toMatchObject({ status: 'done' });
      const codes = await store.unusedRecoveryCodes(id);

      // Pas au-delà de celui du nouveau facteur (2 000) : seul le secret prouvé peut l'arrêter.
      const proof = proved(3_000);
      expect(
        await store.regenerateRecoveryCodes({ userId: id, proof, recoveryHmacs: batch() }),
      ).toEqual({ status: 'proof-refused' });
      expect(await store.consumeProof(id, proof)).toBeNull();
      expect(await store.disableFactor(id, proof)).toEqual({ status: 'proof-refused' });
      expect(await store.unusedRecoveryCodes(id)).toEqual(codes);
      expect((await store.confirmedFactor(id))?.lastUsedStep).toBe(2_000);
    });

    it('même code de secours : remplacement, régénération et connexion s’excluent', async () => {
      const { store, seed } = subject();
      const factor = randomFactor();
      const { id } = await seed({
        passwordHash: TEST_PHC,
        factor,
        recoveryHmacs: [hmac(), hmac()],
      });
      const [code] = await store.unusedRecoveryCodes(id);
      const proof: FactorProof = { method: 'recovery', codeId: code?.id ?? '' };
      const previousCiphertext = factor.secretCiphertext;
      const [replaced, regenerated, login] = await Promise.all([
        store.enrollFactor(enrollment(id, { kind: 'replacement', previousCiphertext, proof })),
        store.regenerateRecoveryCodes({ userId: id, proof, recoveryHmacs: batch() }),
        store.consumeProof(id, proof),
      ]);
      const successes = [replaced.status === 'done', regenerated.status === 'done', login !== null];
      expect(successes.filter(Boolean)).toHaveLength(1);
    });

    it('régénération : anciens codes effacés ; sans facteur, refusée', async () => {
      const { store, seed } = subject();
      const { id } = await seed({
        passwordHash: TEST_PHC,
        factor: randomFactor(),
        recoveryHmacs: [hmac(), hmac()],
      });
      const before = await store.unusedRecoveryCodes(id);
      const proof: FactorProof = { method: 'recovery', codeId: before[0]?.id ?? '' };
      const regeneration = { userId: id, proof, recoveryHmacs: batch() };
      expect(await store.regenerateRecoveryCodes(regeneration)).toEqual({
        status: 'done',
        consumed: { remaining: 1 },
      });
      const after = await store.unusedRecoveryCodes(id);
      expect(after).toHaveLength(10);
      expect(after.some(({ id: kept }) => before.some((old) => old.id === kept))).toBe(false);

      const bare = await seed({ passwordHash: TEST_PHC, recoveryHmacs: [hmac()] });
      expect(await store.regenerateRecoveryCodes({ ...regeneration, userId: bare.id })).toEqual({
        status: 'conflict',
      });
    });

    it('retrait : facteur et codes effacés, une seule fois', async () => {
      const { store, seed } = subject();
      const recoveryHmacs = [hmac(), hmac()];
      const { id } = await seed({ passwordHash: TEST_PHC, factor: randomFactor(), recoveryHmacs });
      const [first, second] = await store.unusedRecoveryCodes(id);
      const outcomes = await Promise.all(
        [first, second].map((code) =>
          store.disableFactor(id, { method: 'recovery', codeId: code?.id ?? '' }),
        ),
      );
      expect(statuses(outcomes)).toEqual(['done', 'proof-refused']);
      expect(await store.confirmedFactor(id)).toBeNull();
      expect(await store.unusedRecoveryCodes(id)).toHaveLength(0);
    });

    it('deux changements de mot de passe simultanés : un seul', async () => {
      const { store, seed, setStatus } = subject();
      const { id } = await seed({ passwordHash: TEST_PHC });
      const next = TEST_PHC.replace('A$A', 'B$A');
      const results = await Promise.all([
        store.changePassword(id, TEST_PHC, next),
        store.changePassword(id, TEST_PHC, next),
      ]);
      expect(results.sort()).toEqual([false, true]);
      await setStatus(id, 'DISABLED');
      expect(await store.changePassword(id, next, TEST_PHC)).toBe(false);
    });

    it('collision de codes de secours : issue propre, rien n’est modifié', async () => {
      const { store, seed } = subject();
      const { id } = await seed({
        passwordHash: TEST_PHC,
        factor: randomFactor(),
        recoveryHmacs: [hmac()],
      });
      const [code] = await store.unusedRecoveryCodes(id);
      const proof: FactorProof = { method: 'recovery', codeId: code?.id ?? '' };
      const twice = hmac();
      expect(
        await store.regenerateRecoveryCodes({ userId: id, proof, recoveryHmacs: [twice, twice] }),
      ).toEqual({ status: 'code-collision' });
      expect(await store.unusedRecoveryCodes(id)).toMatchObject([{ id: code?.id }]);
    });

    it('compte désactivé entre-temps : aucun changement', async () => {
      const { store, seed, setStatus } = subject();
      const { id } = await seed({ passwordHash: TEST_PHC });
      await setStatus(id, 'DISABLED');
      expect(await store.enrollFactor(enrollment(id, FIRST))).toEqual({ status: 'conflict' });
      expect(await store.confirmedFactor(id)).toBeNull();
    });
  });
}
