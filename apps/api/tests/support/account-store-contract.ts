// Contrat du magasin de comptes (ADR-0024), éprouvé à l'identique en mémoire (tests/unit) et sur
// PostgreSQL sous `amg_app` (tests/integration) : lectures, consommation unique des preuves sous
// concurrence, refus sur un compte devenu inactif.
import { randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { ActivationLink } from '../../src/auth/account/activation.js';
import type { Account, AccountStore, StoredFactor } from '../../src/auth/account/account-store.js';

export const TEST_PHC = `$argon2id$v=19$m=19456,t=2,p=1$${'A'.repeat(22)}$${'A'.repeat(43)}`;

export interface AccountSeed {
  readonly id?: string;
  readonly role?: Account['role'];
  readonly status?: Account['status'];
  readonly passwordHash?: string | null;
  readonly factor?: StoredFactor | null;
  /** Empreintes des codes de secours. */
  readonly recoveryHmacs?: readonly Buffer<ArrayBuffer>[];
  /** Empreinte d'un code d'enrôlement vivant (30 minutes). */
  readonly enrollmentHmac?: Buffer<ArrayBuffer>;
  /** Lien d'activation vivant (1 heure). */
  readonly link?: {
    readonly tokenHash: Buffer<ArrayBuffer>;
    readonly purpose: ActivationLink['purpose'];
  };
}

export interface AccountSubject {
  readonly store: AccountStore;
  readonly seed: (values?: AccountSeed) => Promise<{ readonly id: string; readonly email: string }>;
  readonly setStatus: (userId: string, status: Account['status']) => Promise<void>;
}

/** Facteur au contenu quelconque, aux longueurs que la base exige. */
export function randomFactor(lastUsedStep: number | null = null): StoredFactor {
  return {
    secretCiphertext: Buffer.from(randomBytes(20)),
    secretIv: Buffer.from(randomBytes(12)),
    secretAuthTag: Buffer.from(randomBytes(16)),
    keyVersion: 1,
    lastUsedStep,
  };
}

const hmac = (): Buffer<ArrayBuffer> => Buffer.from(randomBytes(32));

export function describeAccountStoreContract(name: string, subject: () => AccountSubject): void {
  describe(`magasin de comptes : ${name}`, () => {
    it('trouve un compte par email ou identifiant, `null` sinon', async () => {
      const { store, seed } = subject();
      const { id, email } = await seed({ role: 'ADMIN', passwordHash: TEST_PHC });
      const expected = { id, email, role: 'ADMIN', status: 'ACTIVE', passwordHash: TEST_PHC };
      expect(await store.findByEmail(email)).toMatchObject(expected);
      expect(await store.findById(id)).toMatchObject(expected);
      expect(await store.findByEmail('inconnue@exemple.test')).toBeNull();
      expect(await store.findById(randomUUID())).toBeNull();
      expect(await store.confirmedFactor(id)).toBeNull();
    });

    it('ré-empreinte : seulement si l’empreinte n’a pas changé', async () => {
      const { store, seed } = subject();
      const { id } = await seed({ passwordHash: TEST_PHC });
      const next = TEST_PHC.replace('A$A', 'B$A');
      const results = await Promise.all([
        store.replacePasswordHash(id, TEST_PHC, next),
        store.replacePasswordHash(id, TEST_PHC, next),
      ]);
      expect(results.sort()).toEqual([false, true]);
      expect((await store.findById(id))?.passwordHash).toBe(next);
    });

    it('même pas TOTP présenté deux fois, même simultanément : une seule consommation', async () => {
      const { store, seed } = subject();
      const factor = randomFactor();
      const { id } = await seed({ passwordHash: TEST_PHC, factor });
      const { secretCiphertext } = factor;
      const proof = { method: 'totp', step: 1_000, secretCiphertext } as const;
      const results = await Promise.all([
        store.consumeProof(id, proof),
        store.consumeProof(id, proof),
      ]);
      expect(results.filter((result) => result !== null)).toEqual([{ remaining: null }]);
      expect(await store.consumeProof(id, { ...proof, step: 999 })).toBeNull();
      expect((await store.confirmedFactor(id))?.lastUsedStep).toBe(1_000);
      expect(await store.consumeProof(id, { ...proof, step: 1_001 })).not.toBeNull();
    });

    it('code de secours consommé une seule fois, même simultanément', async () => {
      const { store, seed } = subject();
      const { id } = await seed({
        passwordHash: TEST_PHC,
        recoveryHmacs: [hmac(), hmac(), hmac()],
      });
      const [code] = await store.unusedRecoveryCodes(id);
      const proof = { method: 'recovery', codeId: code?.id ?? '' } as const;
      const results = await Promise.all([
        store.consumeProof(id, proof),
        store.consumeProof(id, proof),
      ]);
      expect(results.filter((result) => result !== null)).toEqual([{ remaining: 2 }]);
      expect(await store.unusedRecoveryCodes(id)).toHaveLength(2);
    });

    it('refuse une preuve d’un autre compte, ou d’un compte désactivé entre-temps', async () => {
      const { store, seed, setStatus } = subject();
      const factor = randomFactor();
      const owner = await seed({
        passwordHash: TEST_PHC,
        factor,
        recoveryHmacs: [hmac()],
      });
      const other = await seed({ passwordHash: TEST_PHC });
      const [code] = await store.unusedRecoveryCodes(owner.id);
      const recovery = { method: 'recovery', codeId: code?.id ?? '' } as const;
      expect(await store.consumeProof(other.id, recovery)).toBeNull();
      await setStatus(owner.id, 'DISABLED');
      expect(await store.consumeProof(owner.id, recovery)).toBeNull();
      const { secretCiphertext } = factor;
      const totp = { method: 'totp', step: 5, secretCiphertext } as const;
      expect(await store.consumeProof(owner.id, totp)).toBeNull();
      expect(await store.unusedRecoveryCodes(owner.id)).toHaveLength(1);
      expect((await store.confirmedFactor(owner.id))?.lastUsedStep).toBeNull();
    });
  });
}
