// Rotation de la clé des secrets TOTP (ADR-0024, sections 3 et 8) : chaque facteur d'une autre version
// est rechiffré sous la clé courante, une transaction par compte. L'ancienne version ne se retire que
// lorsque la commande n'en compte plus aucun.
import type { AuthKeys } from '../auth/keys/auth-keys.js';
import { TotpDecryptionError, decryptTotpSecret, encryptTotpSecret } from '../auth/totp-cipher.js';
import { EXIT, type ExitCode } from './exit-codes.js';
import type { OperatorStore } from './operator.types.js';
import type { Terminal } from './terminal.js';

export interface RotationContext {
  readonly terminal: Terminal;
  readonly accounts: OperatorStore;
  readonly keys: AuthKeys;
}

export async function rotateTotpKey({
  terminal,
  accounts,
  keys,
}: RotationContext): Promise<ExitCode> {
  const { version } = keys.currentTotpKey;
  let done = 0;
  let unreadable = 0;
  for (const userId of await accounts.factorsNotAt(version)) {
    try {
      const changed = await accounts.reencryptFactor(userId, version, (factor) => {
        const secret = decryptTotpSecret(keys, userId, factor);
        return encryptTotpSecret(keys, userId, secret);
      });
      if (changed) done += 1;
    } catch (error: unknown) {
      // Un secret illisible n'arrête pas les autres ; il interdit de retirer l'ancienne clé.
      if (!(error instanceof TotpDecryptionError)) throw error;
      unreadable += 1;
    }
  }
  terminal.print(`Facteurs rechiffrés sous la version ${String(version)} : ${String(done)}.`);
  const versions = await accounts.factorVersions();
  for (const { version: stored, count } of versions) {
    terminal.print(`  version ${String(stored)} : ${String(count)} facteur(s)`);
  }
  const remaining = versions.some(({ version: stored }) => stored !== version);
  if (unreadable > 0) terminal.print(`Secrets illisibles : ${String(unreadable)}.`);
  terminal.print(
    remaining
      ? 'Ne pas retirer les anciennes versions de la clé.'
      : 'Les anciennes versions de la clé peuvent être retirées.',
  );
  return remaining ? EXIT.failure : EXIT.done;
}
