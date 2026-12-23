// Violation d'unicité (`23505`) sous Prisma 7 et l'adaptateur `pg` : nom de la contrainte, lu dans la
// cause structurée de l'adaptateur (`P2002` pour le client, `P2010` pour une requête brute), jamais
// dans le message. Forme relevée sur la version installée et éprouvée par un test d'intégration par
// conflit (ADR-0024, section 7).
import { z } from 'zod';

const uniqueViolationSchema = z.object({
  code: z.enum(['P2002', 'P2010']),
  meta: z.object({
    driverAdapterError: z.object({
      cause: z.object({
        originalCode: z.literal('23505'),
        constraint: z.object({ index: z.string().min(1) }),
      }),
    }),
  }),
});

/** Nom de la contrainte violée ; `null` pour toute autre erreur. */
export function uniqueViolation(error: unknown): string | null {
  const parsed = uniqueViolationSchema.safeParse(error);
  return parsed.success ? parsed.data.meta.driverAdapterError.cause.constraint.index : null;
}
