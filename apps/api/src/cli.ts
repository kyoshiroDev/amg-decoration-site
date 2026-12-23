// Commandes serveur de comptes (`node dist/cli.js <commande>`, ADR-0024 section 8), lancées par
// deploy/bin/account.sh dans un conteneur ponctuel de l'image de l'API. Même configuration, mêmes
// secrets et mêmes rôles que l'API ; aucune route HTTP n'émet de lien avant le lot 5.
import { readSecretFile } from '@amg/api-db';
import { parseCommand } from './cli/arguments.js';
import { runCommand } from './cli/commands.js';
import { openContext } from './cli/context.js';
import {
  ConcurrentIssuanceError,
  EXIT,
  RefusedCommandError,
  UsageError,
  type ExitCode,
} from './cli/exit-codes.js';
import { openTerminal } from './cli/terminal.js';
import { loadEnv } from './config/load-env.js';
import { API_SECRETS } from './config/secrets.js';

/** Messages fixes ; une erreur inattendue ne donne que son nom (son texte pourrait citer un hôte). */
function outcomeOf(error: unknown): readonly [ExitCode, string] {
  if (error instanceof UsageError) return [EXIT.usage, error.message];
  if (error instanceof RefusedCommandError) return [EXIT.refused, `REFUS : ${error.message}`];
  if (error instanceof ConcurrentIssuanceError) return [EXIT.concurrent, error.message];
  return [EXIT.failure, `ÉCHEC : ${error instanceof Error ? error.name : 'erreur inconnue'}`];
}

async function main(): Promise<ExitCode> {
  const command = parseCommand(process.argv.slice(2));
  const terminal = openTerminal({ input: process.stdin, output: process.stdout });
  const loaded = loadEnv(process.env, readSecretFile, API_SECRETS);
  if (!loaded.ok) {
    process.stderr.write(`Configuration invalide :\n${loaded.errors.join('\n')}\n`);
    return EXIT.failure;
  }
  const { context, close } = await openContext(loaded.config, terminal);
  try {
    return await runCommand(command, context);
  } finally {
    await close();
  }
}

try {
  process.exitCode = await main();
} catch (error: unknown) {
  const [code, message] = outcomeOf(error);
  process.stderr.write(`${message}\n`);
  process.exitCode = code;
}
