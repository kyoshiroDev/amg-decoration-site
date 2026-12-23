// Budget du journal dans Redis, partagé par toutes les répliques de l'API (ADR-0024, section 9).
import type { SecurityEventType } from '@amg/api-db';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import {
  JOURNAL_ADMIN_ANONYMOUS_DAILY_LIMIT,
  JOURNAL_ADMIN_DAILY_LIMIT,
  JOURNAL_CLIENT_DAILY_LIMIT,
  JOURNAL_DAILY_LIMITS,
  JOURNAL_EVENT_TYPES,
  JOURNAL_MINUTE_LIMIT,
  type JournalBudgetStore,
  type JournalSource,
  type JournalWindows,
  type SuppressedCount,
} from './journal-budget.js';
import { ADMIN_RESERVE_SCRIPT, ADMIT_SCRIPT, SUPPRESSED_SCRIPT } from './journal-budget-scripts.js';

const decisionSchema = z.union([z.literal(0), z.literal(1)]);
const countSchema = z.number().int().min(0);
const countsSchema = z.array(countSchema).length(2 * JOURNAL_EVENT_TYPES.length);

export interface RedisJournalBudgetOptions {
  readonly redis: Pick<Redis, 'eval'>;
  readonly keyPrefix: string;
}

export class RedisJournalBudget implements JournalBudgetStore {
  readonly #redis: Pick<Redis, 'eval'>;
  readonly #prefix: string;

  constructor(options: RedisJournalBudgetOptions) {
    this.#redis = options.redis;
    this.#prefix = options.keyPrefix;
  }

  async admit(
    type: SecurityEventType,
    source: Exclude<JournalSource, { path: 'server' }>,
    windows: JournalWindows,
  ): Promise<boolean> {
    const admin = source.path === 'authenticated' && source.audience === 'ADMIN';
    const client = source.path === 'authenticated' && source.audience === 'CLIENT';
    const reply = await this.#redis.eval(
      ADMIT_SCRIPT,
      0,
      this.#prefix,
      type,
      windows.minute,
      windows.hour,
      windows.day,
      admin ? 'admin' : client ? 'client' : 'anonymous',
      client ? source.userId : '',
      JOURNAL_MINUTE_LIMIT,
      JOURNAL_DAILY_LIMITS[type],
      JOURNAL_CLIENT_DAILY_LIMIT,
      JOURNAL_ADMIN_DAILY_LIMIT,
    );
    return decisionSchema.parse(reply) === 1;
  }

  async admitAdminReserve(type: SecurityEventType, windows: JournalWindows): Promise<boolean> {
    const reply = await this.#redis.eval(
      ADMIN_RESERVE_SCRIPT,
      0,
      this.#prefix,
      type,
      windows.hour,
      windows.day,
      JOURNAL_ADMIN_ANONYMOUS_DAILY_LIMIT,
    );
    return decisionSchema.parse(reply) === 1;
  }

  async suppressed(hour: number): Promise<readonly SuppressedCount[]> {
    const reply = await this.#redis.eval(
      SUPPRESSED_SCRIPT,
      0,
      this.#prefix,
      hour,
      ...JOURNAL_EVENT_TYPES,
    );
    const counts = countsSchema.parse(reply);
    return JOURNAL_EVENT_TYPES.map((type, i) => ({
      type,
      suppressed: counts[2 * i] ?? 0,
      adminSuppressed: counts[2 * i + 1] ?? 0,
    })).filter(({ suppressed }) => suppressed > 0);
  }
}
