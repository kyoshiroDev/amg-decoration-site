// Opérations de l'exploitant sur PostgreSQL (ADR-0024, section 8) : un seul admin, durées exactes des
// liens et des codes, réinitialisation tout ou rien, conflits traduits par le nom de la contrainte.
import { randomBytes, randomUUID } from 'node:crypto';
import type { PrismaClient } from '@amg/api-db';
import { afterEach, describe, expect, it } from 'vitest';
import { PrismaAccountStore } from '../../src/auth/account/prisma-account-store.js';
import { decryptTotpSecret, encryptTotpSecret } from '../../src/auth/totp-cipher.js';
import { ConcurrentIssuanceError, RefusedCommandError } from '../../src/cli/exit-codes.js';
import { PrismaOperatorStore } from '../../src/cli/operator-store.js';
import type { NewAdmin, NewCredentials } from '../../src/cli/operator.types.js';
import { TEST_PHC, randomFactor } from './account-store-contract.js';
import { testKeys } from './credentials.js';
import { DatabaseAccounts } from './database-accounts.js';

const bytes = (): Buffer<ArrayBuffer> => Buffer.from(randomBytes(32));
const credentials = (): NewCredentials => {
  const hmac = bytes();
  return { tokenHash: bytes(), enrollmentHmac: () => hmac };
};
const newAdmin = (email: string): NewAdmin => ({
  ...credentials(),
  email,
  displayName: 'Compte de test',
});
const freshEmail = (): string => `admin-${randomUUID()}@exemple.test`;

export function describeOperatorStoreContract(name: string, prisma: () => PrismaClient): void {
  describe(`opérations de l’exploitant : ${name}`, () => {
    const setup = (): { store: PrismaOperatorStore; accounts: DatabaseAccounts } => {
      const accounts = new DatabaseAccounts(prisma());
      return { store: new PrismaOperatorStore(prisma()), accounts };
    };
    // `create-admin` n'admet qu'un admin : base sans admin entre deux tests.
    afterEach(async () => {
      await prisma().user.deleteMany({ where: { email: { endsWith: '@exemple.test' } } });
    });

    it('create-admin : compte invité, lien d’1 heure, code de 30 minutes ; puis réémission', async () => {
      const { store } = setup();
      const email = freshEmail();
      const first = await store.createAdmin(newAdmin(email));
      expect(first).toMatchObject({
        purpose: 'INVITATION',
        revokedLinks: [],
        account: { role: 'ADMIN', status: 'INVITED' },
      });
      const { id } = first.account;
      const link = await prisma().activationToken.findFirstOrThrow({ where: { userId: id } });
      expect(link.expiresAt.getTime() - link.createdAt.getTime()).toBe(3_600_000);
      expect(link.expiresAt).toEqual(first.linkExpiresAt);
      const code = await prisma().enrollmentCode.findFirstOrThrow({ where: { userId: id } });
      expect(code.expiresAt.getTime() - code.createdAt.getTime()).toBe(1_800_000);

      const again = await store.createAdmin({ ...newAdmin(email), displayName: null });
      expect(again).toMatchObject({
        purpose: 'INVITATION_RESEND',
        revokedLinks: ['INVITATION'],
        account: { id },
      });
      const live = { userId: id, consumedAt: null, revokedAt: null };
      expect(await prisma().activationToken.count({ where: live })).toBe(1);
      expect(await prisma().enrollmentCode.count({ where: live })).toBe(1);
    });

    it('create-admin : refuse un second admin et une adresse déjà utilisée', async () => {
      const { store, accounts } = setup();
      await store.createAdmin(newAdmin(freshEmail()));
      await expect(store.createAdmin(newAdmin(freshEmail()))).rejects.toThrow(RefusedCommandError);
      await prisma().user.deleteMany({ where: { role: 'ADMIN' } });
      const client = await accounts.seed();
      await expect(store.createAdmin(newAdmin(client.email))).rejects.toThrow(RefusedCommandError);
      await accounts.seed({ role: 'ADMIN', passwordHash: TEST_PHC });
      await expect(store.createAdmin(newAdmin(freshEmail()))).rejects.toThrow(RefusedCommandError);
      expect(await prisma().user.count({ where: { role: 'ADMIN' } })).toBe(1);
    });

    it('create-admin : deux commandes simultanées, un seul admin', async () => {
      const { store } = setup();
      const results = await Promise.allSettled([
        store.createAdmin(newAdmin(freshEmail())),
        store.createAdmin(newAdmin(freshEmail())),
      ]);
      expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(await prisma().user.count({ where: { role: 'ADMIN' } })).toBe(1);
    });

    it('reset-mfa : facteur, codes, mot de passe et anciens liens effacés ensemble', async () => {
      const { store, accounts } = setup();
      const { id } = await accounts.seed({
        role: 'ADMIN',
        passwordHash: TEST_PHC,
        factor: randomFactor(),
        recoveryHmacs: [bytes()],
        enrollmentHmac: bytes(),
        link: { tokenHash: bytes(), purpose: 'PASSWORD_RESET' },
      });
      const drawn = credentials();
      const issued = await store.resetMfa(id, drawn);
      expect(issued).toMatchObject({ purpose: 'MFA_RESET', revokedLinks: ['PASSWORD_RESET'] });
      const link = await prisma().activationToken.findFirstOrThrow({
        where: { userId: id, revokedAt: null },
      });
      expect(link.expiresAt.getTime() - link.createdAt.getTime()).toBe(3_600_000);
      const reader = new PrismaAccountStore(prisma());
      expect(await reader.findById(id)).toMatchObject({ status: 'ACTIVE', passwordHash: null });
      expect(await reader.confirmedFactor(id)).toBeNull();
      expect(await reader.unusedRecoveryCodes(id)).toHaveLength(0);
      expect((await reader.liveEnrollmentCode(id))?.hmac).toEqual(
        new Uint8Array(drawn.enrollmentHmac(id)),
      );
    });

    it('reset-mfa et activation simultanées : l’ancien lien ne rétablit jamais un accès', async () => {
      const { store, accounts } = setup();
      const tokenHash = bytes();
      const { id } = await accounts.seed({
        passwordHash: TEST_PHC,
        factor: randomFactor(),
        link: { tokenHash, purpose: 'PASSWORD_RESET' },
      });
      const reader = new PrismaAccountStore(prisma());
      const activation = {
        tokenHash,
        userId: id,
        audience: 'CLIENT',
        passwordHash: TEST_PHC,
        enrollmentCodeId: null,
      } as const;
      await Promise.all([store.resetMfa(id, credentials()), reader.activate(activation)]);
      expect((await reader.findById(id))?.passwordHash).toBeNull();
      expect(await reader.activate(activation)).toEqual({ status: 'link-refused' });
    });

    it('émission concurrente du même lien vivant : `ConcurrentIssuanceError`, rien n’est écrit', async () => {
      const { accounts } = setup();
      const { id } = await accounts.seed({ role: 'ADMIN', enrollmentHmac: bytes() });
      // Course simulée : la révocation préalable n'a rien vu, le code vivant est arrivé ensuite.
      const racing = prisma().$extends({
        query: {
          $executeRaw: () => Promise.resolve(0),
        },
      }) as unknown as PrismaClient;
      const store = new PrismaOperatorStore(racing);
      await expect(store.issueEnrollmentCode(id, bytes())).rejects.toThrow(ConcurrentIssuanceError);
      expect(await prisma().enrollmentCode.count({ where: { userId: id } })).toBe(1);
    });

    it('issue-enrollment-code : admin sans facteur ou lien `MFA_RESET` vivant, sinon refus', async () => {
      const { store, accounts } = setup();
      const admin = await accounts.seed({ role: 'ADMIN', enrollmentHmac: bytes() });
      await store.issueEnrollmentCode(admin.id, bytes());
      const live = { userId: admin.id, consumedAt: null, revokedAt: null };
      expect(await prisma().enrollmentCode.count({ where: live })).toBe(1);
      const reset = await accounts.seed({ link: { tokenHash: bytes(), purpose: 'MFA_RESET' } });
      await store.issueEnrollmentCode(reset.id, bytes());
      const client = await accounts.seed();
      const enrolled = await accounts.seed({
        role: 'ADMIN',
        passwordHash: TEST_PHC,
        factor: randomFactor(),
      });
      for (const { id } of [client, enrolled]) {
        await expect(store.issueEnrollmentCode(id, bytes())).rejects.toThrow(RefusedCommandError);
      }
    });

    it('revoke-links : lien et code révoqués, sans effet la seconde fois', async () => {
      const { store, accounts } = setup();
      const { id } = await accounts.seed({
        enrollmentHmac: bytes(),
        link: { tokenHash: bytes(), purpose: 'INVITATION' },
      });
      expect(await store.revokeLinks(id)).toEqual({ links: ['INVITATION'], codes: 1 });
      expect(await store.revokeLinks(id)).toEqual({ links: [], codes: 0 });
      await expect(store.revokeLinks(randomUUID())).rejects.toThrow(RefusedCommandError);
    });

    it('rotate-totp-key : secret rechiffré, dernier pas et date de confirmation conservés', async () => {
      const { store, accounts } = setup();
      const id = randomUUID();
      const secret = Buffer.from(randomBytes(20));
      const stored = encryptTotpSecret(testKeys, id, secret);
      await accounts.seed({ id, passwordHash: TEST_PHC, factor: { ...stored, lastUsedStep: 77 } });
      const before = await prisma().totpFactor.findUniqueOrThrow({ where: { userId: id } });
      const next = stored.keyVersion + 1;
      expect(await store.factorsNotAt(next)).toContain(id);
      const changed = await store.reencryptFactor(id, next, (factor) => {
        expect(decryptTotpSecret(testKeys, id, factor)).toEqual(secret);
        return { ...encryptTotpSecret(testKeys, id, secret), keyVersion: next };
      });
      expect(changed).toBe(true);
      const after = await prisma().totpFactor.findUniqueOrThrow({ where: { userId: id } });
      expect(after).toMatchObject({
        keyVersion: next,
        lastUsedStep: 77n,
        confirmedAt: before.confirmedAt,
      });
      expect(after.secretCiphertext).not.toEqual(before.secretCiphertext);
      expect(await store.reencryptFactor(id, next, () => stored)).toBe(false);
      expect(await store.factorVersions()).toContainEqual({ version: next, count: 1 });
    });
  });
}
