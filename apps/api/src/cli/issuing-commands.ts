// Commandes qui émettent un lien ou un code (ADR-0024, section 8). Ils ne sont écrits que sur le
// terminal, une seule fois, après la validation en base.
import { activationTokenHash, generateActivationToken } from '../auth/activation-tokens.js';
import { codeHmac, formatCrockfordCode, generateCrockfordCode } from '../auth/crockford-codes.js';
import type { AuthKeys } from '../auth/keys/auth-keys.js';
import type { Verification } from './arguments.js';
import {
  clearCodeAttempts,
  existing,
  revokeAll,
  recordRevokedLinks,
  type CommandContext,
  type Issuer,
} from './command-context.js';
import { RefusedCommandError } from './exit-codes.js';
import {
  ENROLLMENT_CODE_MINUTES,
  TERMINAL_LINK_HOURS,
  type IssuedCredentials,
  type NewCredentials,
} from './operator.types.js';
import { askDisplayName, askEmail, localTime } from './terminal.js';

/** Lien et code en clair : affichés, jamais journalisés ni stockés. */
interface Drawn extends NewCredentials {
  readonly token: string;
  readonly code: string;
}

function draw(keys: AuthKeys): Drawn {
  const token = generateActivationToken();
  const code = generateCrockfordCode();
  return {
    token,
    code,
    tokenHash: activationTokenHash(token),
    enrollmentHmac: (userId) => codeHmac(keys, 'enrollment', userId, code),
  };
}

/**
 * Affichage du lien et du code, dès la validation en base et AVANT toute écriture au journal : rien
 * ne doit pouvoir cacher un lien déjà valable.
 */
function show(
  { terminal, origins }: CommandContext,
  { token, code }: Drawn,
  { account, linkExpiresAt, codeExpiresAt }: IssuedCredentials,
): void {
  terminal.print('');
  terminal.print(`Lien d'activation : ${origins[account.role]}/activation#${token}`);
  terminal.print(`  valable jusqu'au ${localTime(linkExpiresAt)}`);
  terminal.print(`Code d'enrôlement : ${formatCrockfordCode(code)}`);
  terminal.print(`  valable jusqu'au ${localTime(codeExpiresAt)}`);
  terminal.print('Affichés une seule fois. Effacer l’écran et son historique après l’activation.');
}

async function recordIssued(
  context: CommandContext,
  { account, purpose, revokedLinks }: IssuedCredentials,
  by: Issuer,
): Promise<void> {
  const { journal } = context;
  const { id, role: audience } = account;
  await recordRevokedLinks(context, account, revokedLinks, by);
  await journal.record(id, {
    type: 'ACTIVATION_LINK_ISSUED',
    details: { audience, purpose, by, expiresInHours: TERMINAL_LINK_HOURS },
  });
  await journal.record(id, {
    type: 'ENROLLMENT_CODE_ISSUED',
    details: { audience, by, expiresInMinutes: ENROLLMENT_CODE_MINUTES },
  });
}

export async function createAdmin(context: CommandContext): Promise<void> {
  const { terminal, accounts, keys } = context;
  const email = await askEmail(terminal);
  const found = await accounts.find(email);
  const invited = found?.role === 'ADMIN' && found.status === 'INVITED';
  const displayName = invited ? null : await askDisplayName(terminal);
  const drawn = draw(keys);
  const issued = await accounts.createAdmin({ ...drawn, email, displayName });
  show(context, drawn, issued);
  await recordIssued(context, issued, 'create-admin');
  await clearCodeAttempts(context, issued.account);
}

export async function resetMfa(context: CommandContext, verified: Verification): Promise<void> {
  const { accounts, sessions, keys, journal } = context;
  const account = await existing(context);
  const { id, role: audience } = account;
  if (account.status !== 'ACTIVE') {
    throw new RefusedCommandError('Compte jamais activé ou désactivé : rien à réinitialiser.');
  }
  // `INCR₁` avant la transaction : Redis injoignable, rien n'est modifié.
  await sessions.bumpGeneration(id, audience);
  const drawn = draw(keys);
  const issued = await accounts.resetMfa(id, drawn);
  show(context, drawn, issued);
  await journal.record(id, {
    type: 'MFA_RESET',
    details: { audience, by: 'operator', verified },
  });
  await recordIssued(context, issued, 'reset-mfa');
  try {
    await revokeAll(context, account);
    await clearCodeAttempts(context, account);
  } catch (error: unknown) {
    context.terminal.print(
      'ATTENTION : lien et code valables, mais fermeture des sessions non confirmée. Lancer revoke-sessions.',
    );
    throw error;
  }
}

export async function issueEnrollmentCode(context: CommandContext): Promise<void> {
  const { accounts, keys, terminal, journal } = context;
  const account = await existing(context);
  const { id, role: audience } = account;
  const code = generateCrockfordCode();
  const expiresAt = await accounts.issueEnrollmentCode(id, codeHmac(keys, 'enrollment', id, code));
  terminal.print(`Code d'enrôlement : ${formatCrockfordCode(code)}`);
  terminal.print(`  valable jusqu'au ${localTime(expiresAt)}`);
  await journal.record(id, {
    type: 'ENROLLMENT_CODE_ISSUED',
    details: { audience, by: 'issue-enrollment-code', expiresInMinutes: ENROLLMENT_CODE_MINUTES },
  });
  await clearCodeAttempts(context, account);
}
