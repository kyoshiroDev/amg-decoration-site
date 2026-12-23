// Création du compte de l'atelier (ADR-0024, section 8) : un seul admin. Compte encore `INVITED` à la
// même adresse : lien et code réémis, sans second compte. Verrou consultatif de la transaction : deux
// commandes simultanées ne peuvent pas créer deux admins sous deux adresses.
import type { PrismaClient } from '@amg/api-db';
import { issueCredentials } from './credential-issuance.js';
import { RefusedCommandError } from './exit-codes.js';
import type { IssuedCredentials, NewAdmin } from './operator.types.js';

/** Clé du verrou consultatif (« AMG1 »), propre à cette commande. */
const CREATE_ADMIN_LOCK = 0x414d4731;

export function createAdmin(prisma: PrismaClient, admin: NewAdmin): Promise<IssuedCredentials> {
  const { email, displayName } = admin;
  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(CAST(${CREATE_ADMIN_LOCK} AS bigint))`;
      const [clock] = await tx.$queryRaw<{ now: Date }[]>`
        SELECT CAST(now() AS timestamptz(3)) AS "now"`;
      if (clock === undefined) throw new Error('Heure de la base illisible');
      const admins = await tx.$queryRaw<{ id: string; email: string; status: string }[]>`
        SELECT id::text AS "id", email AS "email", status::text AS "status" FROM public.users
         WHERE role = 'ADMIN' AND status <> 'DISABLED' ORDER BY id FOR UPDATE`;
      if (admins.some(({ status }) => status === 'ACTIVE')) {
        throw new RefusedCommandError('Un compte admin actif existe déjà.');
      }
      if (admins.some((other) => other.email !== email)) {
        throw new RefusedCommandError('Un compte admin invité existe sous une autre adresse.');
      }
      const [invited] = admins;
      if (invited === undefined && displayName === null) {
        throw new RefusedCommandError('Le compte invité n’existe plus : relancez la commande.');
      }
      const id =
        invited?.id ??
        (
          await tx.user.create({
            data: { email, role: 'ADMIN', status: 'INVITED', displayName: displayName ?? '' },
            select: { id: true },
          })
        ).id;
      const purpose = invited === undefined ? 'INVITATION' : 'INVITATION_RESEND';
      const issued = await issueCredentials(tx, id, purpose, admin, clock.now);
      return { ...issued, account: { id, role: 'ADMIN', status: 'INVITED' } };
    },
    { isolationLevel: 'ReadCommitted', timeout: 5_000 },
  );
}
