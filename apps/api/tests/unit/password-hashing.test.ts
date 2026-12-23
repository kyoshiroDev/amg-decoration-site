// Argon2id en file bornée (ADR-0024, sections 4 et 7) : paramètres OWASP de l'empreinte, NFKC à
// l'enregistrement comme à la vérification, empreinte factice pour les comptes sans empreinte,
// ré-empreinte des paramètres périmés, file commune de 2 calculs et 16 attentes (pleine : aucune
// place, donc aucune tentative réservée ni aucun calcul), liste des mots de passe compromis vérifiée
// par son empreinte.
import { createHash } from 'node:crypto';
import { hash } from '@node-rs/argon2';
import { describe, expect, it } from 'vitest';
import {
  ARGON2_CONCURRENCY,
  ARGON2_QUEUE_LENGTH,
  Argon2Queue,
  Argon2SlotReleasedError,
  type Argon2Slot,
} from '../../src/auth/password/argon2-queue.js';
import {
  COMMON_PASSWORDS_SHA256,
  CommonPasswordsError,
  loadCommonPasswords,
} from '../../src/auth/password/common-passwords.js';
import {
  ARGON2_OPTIONS,
  PasswordHasher,
  PasswordHasherNotReadyError,
  nodeRsArgon2,
  type Argon2Backend,
} from '../../src/auth/password/password-hasher.js';
import { PasswordPolicy } from '../../src/auth/password/password-policy.service.js';

function slot(queue = new Argon2Queue()): Argon2Slot {
  const acquired = queue.tryAcquire();
  if (acquired === null) throw new Error('file pleine');
  return acquired;
}

/** Double qui compte les vérifications et retient les mots de passe reçus. */
function countingBackend(): Argon2Backend & { verified: string[]; hashed: string[] } {
  const verified: string[] = [];
  const hashed: string[] = [];
  return {
    verified,
    hashed,
    hash: (password) => {
      hashed.push(password);
      return Promise.resolve(`$argon2id$v=19$m=19456,t=2,p=1$factice$${String(hashed.length)}`);
    },
    verify: (phc, password) => {
      verified.push(`${phc}|${password}`);
      return Promise.resolve(password === 'bon mot de passe');
    },
    needsRehash: () => false,
  };
}

describe('Argon2id (@node-rs/argon2)', () => {
  it('produit une chaîne PHC Argon2id v19 aux paramètres OWASP, vérifiable', async () => {
    const hasher = new PasswordHasher();
    await hasher.init();
    const phc = await hasher.hash(slot(), 'café crème du matin');
    expect(phc).toMatch(
      /^\$argon2id\$v=19\$m=19456,t=2,p=1\$[A-Za-z0-9+/]{22}\$[A-Za-z0-9+/]{43}$/,
    );
    expect(await hasher.verify(slot(), phc, 'café crème du matin')).toBe(true);
    expect(await hasher.verify(slot(), phc, 'cafe crème du matin')).toBe(false);
    expect(hasher.needsRehash(phc)).toBe(false);
  });

  it('normalise NFKC des deux côtés : forme décomposée acceptée', async () => {
    const hasher = new PasswordHasher();
    await hasher.init();
    const phc = await hasher.hash(slot(), 'café crème du matin');
    expect(await hasher.verify(slot(), phc, 'café crème du matin')).toBe(true);
  });

  it('signale une empreinte aux paramètres périmés (ré-empreinte)', async () => {
    const old = await hash('ancien', { ...ARGON2_OPTIONS, timeCost: 1 });
    expect(nodeRsArgon2.needsRehash(old)).toBe(true);
    const weaker = await hash('ancien', { ...ARGON2_OPTIONS, memoryCost: 8192 });
    expect(nodeRsArgon2.needsRehash(weaker)).toBe(true);
  });
});

describe('PasswordHasher', () => {
  it('vérifie un compte sans empreinte contre l’empreinte factice : un calcul, toujours faux', async () => {
    const backend = countingBackend();
    const hasher = new PasswordHasher(backend);
    await hasher.init();
    expect(backend.hashed).toHaveLength(1);
    const dummy = '$argon2id$v=19$m=19456,t=2,p=1$factice$1';
    expect(await hasher.verify(slot(), null, 'bon mot de passe')).toBe(false);
    expect(backend.verified).toEqual([`${dummy}|bon mot de passe`]);
  });

  it('exactement une vérification par appel, empreinte réelle ou factice', async () => {
    const backend = countingBackend();
    const hasher = new PasswordHasher(backend);
    await hasher.init();
    await hasher.verify(slot(), '$argon2id$reel', 'faux');
    await hasher.verify(slot(), null, 'faux');
    expect(backend.verified).toHaveLength(2);
  });

  it('refuse de vérifier avant le calcul de l’empreinte factice', async () => {
    const hasher = new PasswordHasher(countingBackend());
    await expect(hasher.verify(slot(), null, 'x')).rejects.toThrow(PasswordHasherNotReadyError);
  });
});

describe('Argon2Queue', () => {
  it(`admet ${String(ARGON2_CONCURRENCY)} calculs et ${String(ARGON2_QUEUE_LENGTH)} attentes, puis refuse`, () => {
    const queue = new Argon2Queue();
    const slots: Argon2Slot[] = [];
    for (let i = 0; i < ARGON2_CONCURRENCY + ARGON2_QUEUE_LENGTH; i += 1) {
      const acquired = queue.tryAcquire();
      expect(acquired).not.toBeNull();
      if (acquired !== null) slots.push(acquired);
    }
    expect(queue.tryAcquire()).toBeNull();
    slots[0]?.release();
    slots[0]?.release();
    expect(queue.held).toBe(ARGON2_CONCURRENCY + ARGON2_QUEUE_LENGTH - 1);
    expect(queue.tryAcquire()).not.toBeNull();
  });

  it('ne lance jamais plus de deux calculs à la fois', async () => {
    const queue = new Argon2Queue();
    let running = 0;
    let peak = 0;
    const releases: (() => void)[] = [];
    const tasks = Array.from({ length: 6 }, () =>
      slot(queue).run(
        () =>
          new Promise<void>((resolve) => {
            running += 1;
            peak = Math.max(peak, running);
            releases.push(() => {
              running -= 1;
              resolve();
            });
          }),
      ),
    );
    for (let done = 0; done < 6; done += 1) {
      await new Promise((resolve) => setImmediate(resolve));
      expect(running).toBeLessThanOrEqual(2);
      releases.shift()?.();
    }
    await Promise.all(tasks);
    expect(peak).toBe(2);
  });

  it('rend le créneau de calcul même si le calcul échoue', async () => {
    const queue = new Argon2Queue(1, 0);
    const first = slot(queue);
    await expect(first.run(() => Promise.reject(new Error('panne')))).rejects.toThrow('panne');
    await expect(first.run(() => Promise.resolve(7))).resolves.toBe(7);
  });

  it('refuse un calcul dans une place déjà rendue', async () => {
    const acquired = slot();
    acquired.release();
    await expect(acquired.run(() => Promise.resolve(1))).rejects.toThrow(Argon2SlotReleasedError);
  });
});

describe('liste des mots de passe compromis', () => {
  it('charge le fichier livré, d’empreinte connue, trié, en minuscules, de 12 points de code au moins', () => {
    const list = loadCommonPasswords();
    expect(list.size).toBeGreaterThan(40_000);
    for (const entry of list) {
      expect(entry).toBe(entry.normalize('NFKC').toLowerCase());
      expect(Array.from(entry).length).toBeGreaterThanOrEqual(12);
    }
    const entries = [...list];
    expect(entries).toEqual([...entries].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
  });

  it('refuse un fichier altéré ou absent', () => {
    expect(() => loadCommonPasswords(() => Buffer.from('motdepasse1234\n'))).toThrow(
      CommonPasswordsError,
    );
    expect(() =>
      loadCommonPasswords(() => {
        throw new Error('ENOENT');
      }),
    ).toThrow('fichier illisible');
  });

  it('accepte un fichier dont l’empreinte est celle attendue', () => {
    const content = Buffer.from('a\nb\n');
    const digest = createHash('sha256').update(content).digest('hex');
    expect([...loadCommonPasswords(() => content, digest)]).toEqual(['a', 'b']);
    expect(COMMON_PASSWORDS_SHA256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('la politique de l’API refuse un mot de passe de la liste', () => {
    const policy = new PasswordPolicy(new Set(['motdepasse1234']));
    const context = { audience: 'CLIENT', email: 'a@exemple.test', displayName: 'A' } as const;
    expect(policy.reasons('MotDePasse1234', context)).toEqual(['common']);
    expect(policy.reasons('lampe verte du salon', context)).toEqual([]);
  });
});
