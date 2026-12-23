// Ce que partagent les commandes serveur (ADR-0024, section 8) : services, compte visé, révocations.
import type { ActivationPurpose } from '@amg/api-db';
import type { AuthKeys } from '../auth/keys/auth-keys.js';
import { enrollmentTargets } from '../auth/throttle/lock-policies.js';
import type { AttemptStore } from '../auth/throttle/throttle.types.js';
import type { SessionAudience, SessionStore } from '../session/session.types.js';
import { RefusedCommandError } from './exit-codes.js';
import type { OperatorJournal } from './operator-journal.js';
import type { OperatorAccount, OperatorStore } from './operator.types.js';
import { askEmail, type Terminal } from './terminal.js';

export interface CommandContext {
  readonly terminal: Terminal;
  readonly accounts: OperatorStore;
  readonly sessions: Pick<SessionStore, 'bumpGeneration' | 'revokeAll'>;
  readonly attempts: Pick<AttemptStore, 'clear'>;
  readonly keys: AuthKeys;
  readonly journal: OperatorJournal;
  readonly origins: Readonly<Record<SessionAudience, string>>;
}

/** Commandes qui émettent un lien. */
export type Issuer = 'create-admin' | 'reset-mfa';

export async function existing({ terminal, accounts }: CommandContext): Promise<OperatorAccount> {
  const account = await accounts.find(await askEmail(terminal));
  if (account === null) throw new RefusedCommandError('Aucun compte à cette adresse.');
  return account;
}

export async function recordRevokedLinks(
  { journal }: CommandContext,
  { id, role: audience }: OperatorAccount,
  purposes: readonly ActivationPurpose[],
  by: Issuer | 'revoke-links',
): Promise<void> {
  for (const purpose of purposes) {
    const details = { audience, purpose, by };
    await journal.record(id, { type: 'ACTIVATION_LINK_REVOKED', details });
  }
}

/** Les essais faux d'un code révoqué ne comptent pas contre le suivant. */
export async function clearCodeAttempts(
  { attempts }: CommandContext,
  { id, role }: OperatorAccount,
): Promise<void> {
  await attempts.clear(enrollmentTargets(role, id));
}

export async function revokeAll(
  { sessions, journal, terminal }: CommandContext,
  { id, role: audience }: OperatorAccount,
): Promise<void> {
  const count = await sessions.revokeAll(id, audience);
  terminal.print(`Sessions fermées : ${String(count)}.`);
  await journal.record(id, {
    type: 'SESSIONS_REVOKED_ALL',
    details: { audience, reason: 'operator', count: Math.min(count, 20), keptSessionId: null },
  });
}
