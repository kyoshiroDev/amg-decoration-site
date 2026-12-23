// Aiguillage des commandes serveur de comptes (ADR-0024, section 8).
import type { Command } from './arguments.js';
import { existing, recordRevokedLinks, revokeAll, type CommandContext } from './command-context.js';
import { EXIT, type ExitCode } from './exit-codes.js';
import { createAdmin, issueEnrollmentCode, resetMfa } from './issuing-commands.js';
import { rotateTotpKey } from './key-rotation.js';

async function revokeLinks(context: CommandContext): Promise<void> {
  const account = await existing(context);
  const { links, codes } = await context.accounts.revokeLinks(account.id);
  context.terminal.print(
    `Révoqués : ${String(links.length)} lien(s), ${String(codes)} code(s) d'enrôlement.`,
  );
  await recordRevokedLinks(context, account, links, 'revoke-links');
}

async function run(command: Command, context: CommandContext): Promise<ExitCode> {
  switch (command.name) {
    case 'create-admin':
      await createAdmin(context);
      return EXIT.done;
    case 'reset-mfa':
      await resetMfa(context, command.verified);
      return EXIT.done;
    case 'issue-enrollment-code':
      await issueEnrollmentCode(context);
      return EXIT.done;
    case 'revoke-links':
      await revokeLinks(context);
      return EXIT.done;
    case 'revoke-sessions':
      await revokeAll(context, await existing(context));
      return EXIT.done;
    case 'rotate-totp-key':
      return rotateTotpKey(context);
  }
}

/** Exécute la commande ; un événement non écrit au journal est une erreur, jamais un silence. */
export async function runCommand(command: Command, context: CommandContext): Promise<ExitCode> {
  const code = await run(command, context);
  const { failed } = context.journal;
  if (failed === 0) return code;
  context.terminal.print(
    `ATTENTION : opération faite, mais ${String(failed)} événement(s) absent(s) du journal de sécurité.`,
  );
  return EXIT.failure;
}
