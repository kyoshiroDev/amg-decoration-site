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
import type { TestClock } from './memory-session-store.js';

type Mutable<T> = { -readonly [Key in keyof T]: T[Key] };

export interface MemoryAccount extends Mutable<Account> {
  factor: StoredFactor | null;
  recoveryCodes: { readonly id: string; readonly hmac: Uint8Array; consumed: boolean }[];
  lastLoginAt: number | null;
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
