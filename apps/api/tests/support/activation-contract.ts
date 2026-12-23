// Contrat de l'activation (ADR-0024, section 7), éprouvé en mémoire et sur PostgreSQL : lien à usage
// unique, tout ou rien, paires concurrentes.
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { ActivationRequest } from '../../src/auth/account/activation.js';
import { TEST_PHC, randomFactor, type AccountSubject } from './account-store-contract.js';

const bytes = (): Buffer<ArrayBuffer> => Buffer.from(randomBytes(32));
const request = (
  userId: string,
  tokenHash: Buffer<ArrayBuffer>,
  enrollmentCodeId: string | null = null,
): ActivationRequest => ({
  userId,
  tokenHash,
  audience: 'CLIENT',
  passwordHash: TEST_PHC,
  enrollmentCodeId,
});

export function describeActivationContract(name: string, subject: () => AccountSubject): void {
  describe(`activation : ${name}`, () => {
    it('lien vivant trouvé pour son audience seulement, et tant que le compte est actif', async () => {
      const { store, seed, setStatus } = subject();
      const tokenHash = bytes();
      const { id, email } = await seed({
        status: 'INVITED',
        link: { tokenHash, purpose: 'INVITATION' },
      });
      const link = await store.findActivationLink(tokenHash, 'CLIENT');
      expect(link).toMatchObject({ purpose: 'INVITATION', account: { id, email } });
      expect(link?.remainingMs).toBeGreaterThan(3_500_000);
      expect(link?.remainingMs).toBeLessThanOrEqual(3_605_000);
      expect(await store.findActivationLink(tokenHash, 'ADMIN')).toBeNull();
      expect(await store.findActivationLink(bytes(), 'CLIENT')).toBeNull();
      await setStatus(id, 'DISABLED');
      expect(await store.findActivationLink(tokenHash, 'CLIENT')).toBeNull();
      expect(await store.activate(request(id, tokenHash))).toEqual({ status: 'link-refused' });
    });

    it('deux activations simultanées : une seule, compte actif avec son mot de passe', async () => {
      const { store, seed } = subject();
      const tokenHash = bytes();
      const { id } = await seed({ status: 'INVITED', link: { tokenHash, purpose: 'INVITATION' } });
      const outcomes = await Promise.all([
        store.activate(request(id, tokenHash)),
        store.activate(request(id, tokenHash)),
      ]);
      expect(outcomes.map(({ status }) => status).sort()).toEqual(['done', 'link-refused']);
      expect(await store.findById(id)).toMatchObject({ status: 'ACTIVE', passwordHash: TEST_PHC });
      expect(await store.findActivationLink(tokenHash, 'CLIENT')).toBeNull();
    });

    it('lien révoqué : refusé, une seule révocation', async () => {
      const { store, seed } = subject();
      const tokenHash = bytes();
      const { id } = await seed({ status: 'INVITED', link: { tokenHash, purpose: 'INVITATION' } });
      const link = await store.findActivationLink(tokenHash, 'CLIENT');
      expect(await store.revokeActivationLink(link?.id ?? '')).toBe(true);
      expect(await store.revokeActivationLink(link?.id ?? '')).toBe(false);
      expect(await store.activate(request(id, tokenHash))).toEqual({ status: 'link-refused' });
      expect(await store.findById(id)).toMatchObject({ status: 'INVITED', passwordHash: null });
    });

    it('`MFA_RESET` : code d’enrôlement refusé, lien intact ; puis facteur et codes effacés', async () => {
      const { store, seed } = subject();
      const tokenHash = bytes();
      const { id } = await seed({
        factor: randomFactor(),
        recoveryHmacs: [bytes()],
        enrollmentHmac: bytes(),
        link: { tokenHash, purpose: 'MFA_RESET' },
      });
      const foreign = await seed({ enrollmentHmac: bytes() });
      const wrong = await store.liveEnrollmentCode(foreign.id);
      expect(await store.activate(request(id, tokenHash, wrong?.id))).toEqual({
        status: 'enrollment-refused',
      });
      expect(await store.findActivationLink(tokenHash, 'CLIENT')).not.toBeNull();
      expect(await store.confirmedFactor(id)).not.toBeNull();

      const live = await store.liveEnrollmentCode(id);
      expect(await store.activate(request(id, tokenHash, live?.id))).toEqual({ status: 'done' });
      expect(await store.confirmedFactor(id)).toBeNull();
      expect(await store.unusedRecoveryCodes(id)).toHaveLength(0);
      expect(await store.liveEnrollmentCode(id)).toBeNull();
    });

    it('`PASSWORD_RESET` : facteur conservé, code d’enrôlement restant révoqué', async () => {
      const { store, seed } = subject();
      const tokenHash = bytes();
      const { id } = await seed({
        passwordHash: TEST_PHC,
        factor: randomFactor(),
        enrollmentHmac: bytes(),
        link: { tokenHash, purpose: 'PASSWORD_RESET' },
      });
      expect(await store.activate(request(id, tokenHash))).toEqual({ status: 'done' });
      expect(await store.confirmedFactor(id)).not.toBeNull();
      expect(await store.liveEnrollmentCode(id)).toBeNull();
    });
  });
}
