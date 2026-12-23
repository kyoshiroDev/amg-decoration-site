// Arguments des commandes serveur (ADR-0024, section 8) : nom de la commande et option `--verified`
// de `reset-mfa`, rien d'autre. Une adresse ou un nom passé en argument est refusé : il resterait dans
// l'historique du shell et la liste des processus.
import { UsageError } from './exit-codes.js';

export const VERIFICATIONS = ['in-person', 'callback'] as const;
export type Verification = (typeof VERIFICATIONS)[number];

const SIMPLE_COMMANDS = [
  'create-admin',
  'issue-enrollment-code',
  'revoke-links',
  'revoke-sessions',
  'rotate-totp-key',
] as const;

export type Command =
  | { readonly name: (typeof SIMPLE_COMMANDS)[number] }
  | { readonly name: 'reset-mfa'; readonly verified: Verification };

export const USAGE = [
  'Commandes :',
  '  create-admin',
  '  reset-mfa --verified in-person|callback',
  '  issue-enrollment-code',
  '  revoke-links',
  '  revoke-sessions',
  '  rotate-totp-key',
  'Adresse et nom sont demandés au terminal, jamais passés en argument.',
].join('\n');

export function parseCommand(args: readonly string[]): Command {
  const [name, ...rest] = args;
  if (name === 'reset-mfa') {
    const verified = VERIFICATIONS.find((value) => value === rest[1]);
    if (rest.length === 2 && rest[0] === '--verified' && verified !== undefined) {
      return { name, verified };
    }
    throw new UsageError(USAGE);
  }
  const simple = SIMPLE_COMMANDS.find((command) => command === name);
  if (simple === undefined || rest.length > 0) throw new UsageError(USAGE);
  return { name: simple };
}
