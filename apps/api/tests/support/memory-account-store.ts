// Comptes en mémoire des tests HTTP : mêmes règles que PrismaAccountStore, vérifiées par le contrat
// commun (account-store-contract.ts). Chaque opération est synchrone, donc atomique : c'est l'effet du
// verrou de ligne des vraies transactions.
import { randomUUID } from 'node:crypto';
import type {
  Account,
  AccountStore,
  ConsumedProof,
  FactorProof,
  StoredCode,
  StoredFactor,
} from '../../src/auth/account/account-store.js';
import type {
  CodesRegeneration,
  FactorEnrollment,
  SecretChangeOutcome,
} from '../../src/auth/account/secret-change.js';
import type { TestClock } from './memory-session-store.js';

type Mutable<T> = { -readonly [Key in keyof T]: T[Key] };

export interface MemoryAccount extends Mutable<Account> {
  factor: StoredFactor | null;
  recoveryCodes: { readonly id: string; readonly hmac: Uint8Array; consumed: boolean }[];
  lastLoginAt: number | null;
  enrollmentCode: MemoryEnrollmentCode | null;
}

/** Code d'enrôlement vivant tant qu'il n'est ni consommé, ni révoqué, ni expiré. */
export interface MemoryEnrollmentCode {
  readonly id: string;
  readonly hmac: Uint8Array;
  readonly expiresAt: number;
  state: 'live' | 'consumed' | 'revoked';
}

/** Code d'enrôlement émis à l'instant, pour 30 minutes. */
export function liveMemoryCode(hmac: Uint8Array, nowMs: number): MemoryEnrollmentCode {
  return { id: randomUUID(), hmac, expiresAt: nowMs + 30 * 60_000, state: 'live' };
}

/** Même code deux fois : violation d'unicité dans la vraie base. */
function hasDuplicates(hmacs: readonly Buffer[]): boolean {
  return new Set(hmacs.map((hmac) => hmac.toString('hex'))).size !== hmacs.length;
}

export class MemoryAccountStore implements AccountStore {
  readonly accounts = new Map<string, MemoryAccount>();
  readonly #clock: TestClock;

  constructor(clock: TestClock) {
    this.#clock = clock;
  }

  /** Crée un compte actif, client par défaut. */
  seed(values: Partial<MemoryAccount> = {}): MemoryAccount {
    const id = values.id ?? randomUUID();
    const account: MemoryAccount = {
      id,
      role: 'CLIENT',
      status: 'ACTIVE',
      email: `compte-${id}@exemple.test`,
      displayName: 'Compte de test',
      passwordHash: null,
      factor: null,
      recoveryCodes: [],
      lastLoginAt: null,
      enrollmentCode: null,
      ...values,
    };
    this.accounts.set(id, account);
    return account;
  }

  findByEmail(email: string): Promise<Account | null> {
    const found = [...this.accounts.values()].find((account) => account.email === email);
    return Promise.resolve(found === undefined ? null : { ...found });
  }

  findById(userId: string): Promise<Account | null> {
    const found = this.accounts.get(userId);
    return Promise.resolve(found === undefined ? null : { ...found });
  }

  confirmedFactor(userId: string): Promise<StoredFactor | null> {
    return Promise.resolve(this.accounts.get(userId)?.factor ?? null);
  }

  unusedRecoveryCodes(userId: string): Promise<readonly StoredCode[]> {
    const codes = this.accounts.get(userId)?.recoveryCodes ?? [];
    return Promise.resolve(codes.filter(({ consumed }) => !consumed));
  }

  replacePasswordHash(userId: string, from: string, to: string): Promise<boolean> {
    const account = this.accounts.get(userId);
    if (account?.passwordHash !== from) return Promise.resolve(false);
    account.passwordHash = to;
    return Promise.resolve(true);
  }

  recordLogin(userId: string): Promise<void> {
    const account = this.accounts.get(userId);
    if (account !== undefined) account.lastLoginAt = this.#clock.now();
    return Promise.resolve();
  }

  consumeProof(userId: string, proof: FactorProof): Promise<ConsumedProof | null> {
    const account = this.accounts.get(userId);
    return Promise.resolve(account === undefined ? null : this.#consume(account, proof));
  }

  liveEnrollmentCode(userId: string): Promise<StoredCode | null> {
    const account = this.accounts.get(userId);
    return Promise.resolve(account === undefined ? null : this.#liveCode(account));
  }

  revokeEnrollmentCode(codeId: string): Promise<void> {
    for (const { enrollmentCode } of this.accounts.values()) {
      if (enrollmentCode?.id === codeId && enrollmentCode.state === 'live') {
        enrollmentCode.state = 'revoked';
      }
    }
    return Promise.resolve();
  }

  enrollFactor(enrollment: FactorEnrollment): Promise<SecretChangeOutcome> {
    return Promise.resolve(this.#enroll(enrollment));
  }

  regenerateRecoveryCodes(regeneration: CodesRegeneration): Promise<SecretChangeOutcome> {
    const account = this.#active(regeneration.userId);
    if (account?.factor == null) return Promise.resolve({ status: 'conflict' });
    if (hasDuplicates(regeneration.recoveryHmacs)) {
      return Promise.resolve({ status: 'code-collision' });
    }
    const consumed = this.#consume(account, regeneration.proof);
    if (consumed === null) return Promise.resolve({ status: 'proof-refused' });
    this.#replaceCodes(account, regeneration.recoveryHmacs);
    return Promise.resolve({ status: 'done', consumed });
  }

  #enroll({ userId, secret, step, recoveryHmacs, target }: FactorEnrollment): SecretChangeOutcome {
    const account = this.#active(userId);
    if (account === null) return { status: 'conflict' };
    let consumed: ConsumedProof | null = null;
    if (target.kind === 'first') {
      const live = this.#liveCode(account);
      if (target.enrollmentCodeId !== null && live?.id !== target.enrollmentCodeId) {
        return { status: 'proof-refused' };
      }
      if (account.factor !== null) return { status: 'conflict' };
      if (target.enrollmentCodeId !== null && live !== null) live.state = 'consumed';
    } else {
      // Annulation comprise : rien n'est consommé si le facteur a changé.
      const current = account.factor;
      const unchanged =
        current !== null && Buffer.from(current.secretCiphertext).equals(target.previousCiphertext);
      if (!unchanged) return { status: 'conflict' };
      consumed = this.#consume(account, target.proof);
      if (consumed === null) return { status: 'proof-refused' };
    }
    account.factor = { ...secret, lastUsedStep: step };
    this.#replaceCodes(account, recoveryHmacs);
    return { status: 'done', consumed };
  }

  #active(userId: string): MemoryAccount | null {
    const account = this.accounts.get(userId);
    return account?.status === 'ACTIVE' && account.passwordHash !== null ? account : null;
  }

  #liveCode({ enrollmentCode }: MemoryAccount): MemoryEnrollmentCode | null {
    if (enrollmentCode?.state !== 'live') return null;
    return enrollmentCode.expiresAt > this.#clock.now() ? enrollmentCode : null;
  }

  #replaceCodes(account: MemoryAccount, hmacs: readonly Uint8Array[]): void {
    account.recoveryCodes = hmacs.map((hmac) => ({ id: randomUUID(), hmac, consumed: false }));
  }

  #consume(account: MemoryAccount, proof: FactorProof): ConsumedProof | null {
    if (account.status !== 'ACTIVE' || account.passwordHash === null) return null;
    if (proof.method === 'totp') {
      const { factor } = account;
      if (factor === null || proof.step <= (factor.lastUsedStep ?? -1)) return null;
      account.factor = { ...factor, lastUsedStep: proof.step };
      return { remaining: null };
    }
    const code = account.recoveryCodes.find(({ id, consumed }) => id === proof.codeId && !consumed);
    if (code === undefined) return null;
    code.consumed = true;
    return { remaining: account.recoveryCodes.filter(({ consumed }) => !consumed).length };
  }
}
