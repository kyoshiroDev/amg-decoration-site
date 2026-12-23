// Lecture stricte des réponses des scripts du magasin de sessions : toute réponse inattendue lève une
// erreur, traduite en 503 par le magasin (jamais d'accès accordé sur une réponse mal comprise).
import { z } from 'zod';
import {
  ATTEMPT_RESERVATIONS,
  ATTEMPT_SETTLEMENTS,
  STORED_FIELDS,
  storedSessionSchema,
  type AttemptReservation,
  type AttemptSettlement,
  type SessionLookup,
  type SessionRecord,
} from './session.types.js';

const publicId = z.string().regex(/^[A-Za-z0-9_-]{22}$/);
const count = z.number().int().min(0);

/** Champs d'une session, dans l'ordre de STORED_FIELDS. */
const record = z
  .array(z.string())
  .length(STORED_FIELDS.length)
  .transform((fields): SessionRecord => {
    const entries = STORED_FIELDS.map((name, index) => [name, fields[index]] as const);
    return storedSessionSchema.parse(Object.fromEntries(entries));
  });
const tagged = <T extends string>(tag: T) => z.tuple([z.literal(tag)], z.string());
const evicted = z.array(publicId).max(16);

const creation = z.union([
  z.tuple([z.literal('stale')]),
  z.tuple([z.literal('full'), z.number().int()]),
  z.tuple([z.literal('created'), evicted]),
]);
const lookup = z.union([
  z.null(),
  z.tuple([z.literal('audience'), z.uuid(), publicId]),
  tagged('valid'),
]);
const rotation = z.union([z.null(), tagged('valid')]);
const promotion = z.union([z.null(), z.tuple([z.literal('promoted'), evicted, count, record])]);
const rotatedAlone = z.union([
  z.null(),
  z.tuple([z.literal('rotated'), count, z.union([z.literal(0), z.literal(1)]), record]),
]);
const attemptReservation = z.enum(ATTEMPT_RESERVATIONS);
const attemptSettlement = z.enum(ATTEMPT_SETTLEMENTS);

export const parseCount = (reply: unknown): number => count.parse(reply);

/** Clé `gen` : entier décimal, absente = 0. */
export function parseGeneration(reply: unknown): number {
  const value = z
    .string()
    .regex(/^\d{1,15}$/)
    .nullable()
    .parse(reply);
  return value === null ? 0 : Number(value);
}

export function parseCreation(
  reply: unknown,
):
  | { status: 'created'; evicted: string[] }
  | { status: 'stale' }
  | { status: 'full'; retryAfterMs: number } {
  const parsed = creation.parse(reply);
  if (parsed[0] === 'stale') return { status: 'stale' };
  if (parsed[0] === 'full') return { status: 'full', retryAfterMs: Math.max(1, parsed[1]) };
  return { status: 'created', evicted: parsed[1] };
}

export function parseLookup(reply: unknown): SessionLookup {
  const parsed = lookup.parse(reply);
  if (parsed === null) return { status: 'absent' };
  if (parsed[0] === 'audience') {
    return { status: 'audience', userId: parsed[1], publicId: parsed[2] };
  }
  return { status: 'valid', record: record.parse(parsed.slice(1)) };
}

export function parseRotation(reply: unknown): SessionRecord | null {
  const parsed = rotation.parse(reply);
  return parsed === null ? null : record.parse(parsed.slice(1));
}

export function parsePromotion(
  reply: unknown,
): { evicted: string[]; revoked: number; record: SessionRecord } | null {
  const parsed = promotion.parse(reply);
  if (parsed === null) return null;
  return { evicted: parsed[1], revoked: parsed[2], record: parsed[3] };
}

export function parseRotatedAlone(
  reply: unknown,
): { revoked: number; deviceReissued: boolean; record: SessionRecord } | null {
  const parsed = rotatedAlone.parse(reply);
  if (parsed === null) return null;
  return { revoked: parsed[1], deviceReissued: parsed[2] === 1, record: parsed[3] };
}

export const parseReservation = (reply: unknown): AttemptReservation =>
  attemptReservation.parse(reply);
export const parseSettlement = (reply: unknown): AttemptSettlement =>
  attemptSettlement.parse(reply);

export function parseRevoked(reply: unknown): SessionRecord | null {
  return reply === null ? null : record.parse(reply);
}

export function parseList(reply: unknown): SessionRecord[] {
  return z.array(record).max(16).parse(reply);
}
