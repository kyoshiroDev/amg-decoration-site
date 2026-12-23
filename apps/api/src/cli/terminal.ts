// Terminal de l'exploitant (ADR-0024, section 8) : seule sortie du lien et du code. Refus sans vrai
// terminal en entrée ET en sortie (une redirection écrirait un secret dans un fichier ou un journal).
import { createInterface } from 'node:readline/promises';
import { displayNameSchema, emailSchema } from '@amg/shared-schemas';
import { UsageError } from './exit-codes.js';

/** Attente d'une saisie : au-delà, la commande rend le verrou des conteneurs ponctuels du serveur. */
export const ANSWER_TIMEOUT_MS = 2 * 60_000;

export interface Terminal {
  ask(question: string): Promise<string>;
  print(line: string): void;
}

export interface TerminalStreams {
  readonly input: NodeJS.ReadStream;
  readonly output: NodeJS.WriteStream;
}

export function openTerminal({ input, output }: TerminalStreams): Terminal {
  if (!input.isTTY || !output.isTTY) {
    throw new UsageError('Terminal interactif exigé : aucune redirection, aucun tube.');
  }
  return {
    ask: async (question) => {
      const reader = createInterface({ input, output });
      // Ctrl+C ou fin de saisie : la question ne serait jamais résolue.
      const closed = new Promise<never>((_resolve, reject) => {
        reader.once('close', () => {
          reject(new UsageError('Saisie interrompue : rien n’a été modifié.'));
        });
      });
      // La fermeture normale, en fin de question, le rejette aussi.
      closed.catch(() => undefined);
      const timer = setTimeout(() => {
        reader.close();
      }, ANSWER_TIMEOUT_MS);
      try {
        return await Promise.race([reader.question(question), closed]);
      } finally {
        clearTimeout(timer);
        reader.close();
      }
    },
    print: (line) => {
      output.write(`${line}\n`);
    },
  };
}

/** Adresse saisie deux fois, égales après normalisation. */
export async function askEmail(terminal: Terminal): Promise<string> {
  const first = emailSchema.safeParse(await terminal.ask('Adresse email du compte : '));
  if (!first.success) throw new UsageError('Adresse email invalide.');
  const second = emailSchema.safeParse(await terminal.ask('Adresse email, une seconde fois : '));
  if (!second.success || second.data !== first.data) {
    throw new UsageError('Les deux saisies diffèrent : rien n’a été modifié.');
  }
  return first.data;
}

export async function askDisplayName(terminal: Terminal): Promise<string> {
  const name = displayNameSchema.safeParse(await terminal.ask('Nom affiché : '));
  if (!name.success) throw new UsageError('Nom affiché invalide (1 à 120 caractères).');
  return name.data;
}

/** Date et heure de Paris, fuseau affiché : le conteneur est à l'heure UTC. */
export function localTime(date: Date): string {
  return new Intl.DateTimeFormat('fr-FR', {
    dateStyle: 'full',
    timeStyle: 'long',
    timeZone: 'Europe/Paris',
  }).format(date);
}
