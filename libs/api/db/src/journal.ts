// Écriture du journal de sécurité (ADR-0023, lot 3) : sur le pool dédié (`amg_journal`, client créé
// avec `scope: 'journal'`), un seul INSERT paramétré par événement, en autocommit, jamais dans une
// transaction qui toucherait d'autres tables (un déclencheur du propriétaire des tables pourrait la
// faire annuler, événement compris). Table et types qualifiés (`public.`) : aucun nom résolu par le
// chemin de recherche. Date et identifiant sont ceux de la base (déclencheur du journal).
//
// `details` est validé par un schéma strict propre à chaque type d'événement : un type sans schéma
// déclaré ici ne peut pas être écrit (chaque lot ajoute les siens). Aucune donnée de projet, aucun
// secret, aucun jeton : identifiants, motifs et compteurs seulement.
import { z } from 'zod';
import { SecurityEventType, type PrismaClient } from './generated/prisma/client.js';

/** Audience d'une session : atelier (`ADMIN`) ou espace client (`CLIENT`). */
export const journalAudienceSchema = z.enum(['ADMIN', 'CLIENT']);

/** Identifiant public d'une session : 128 bits en base64url (jamais le jeton ni son empreinte). */
export const journalSessionIdSchema = z.string().regex(/^[A-Za-z0-9_-]{22}$/);

/** Usage d'un lien d'activation (énumération `activation_purpose`). */
export const journalActivationPurposeSchema = z.enum([
  'INVITATION',
  'INVITATION_RESEND',
  'PASSWORD_RESET',
  'MFA_RESET',
]);

/** Contrôles CSRF manquants (ADR-0023, « Exposition HTTP »). */
export const CSRF_CHECKS = ['token', 'fetch-site', 'origin'] as const;

/** Événements supprimés par le budget du journal comptés au plus dans une synthèse. */
export const JOURNAL_SUPPRESSED_MAX = 10_000_000;

/** Appareil approximatif (famille de navigateur et de système), jamais l'en-tête brut. */
export const DEVICE_LABEL_MAX_LENGTH = 64;

const common = {
  /** Compte concerné (absent si inconnu). */
  userId: z.uuid().nullable(),
  /** Auteur de l'action quand il diffère du compte concerné (révocation par l'admin, lot 4). */
  actorId: z.uuid().nullable(),
  ip: z.union([z.ipv4(), z.ipv6()]).nullable(),
  device: z.string().min(1).max(DEVICE_LABEL_MAX_LENGTH).nullable(),
};

/** Contexte d'une vérification du second facteur (ADR-0024, section 9). */
const FACTOR_CONTEXTS = ['login', 'reauth', 'enrollment', 'disable', 'regenerate'] as const;

const suppressedCount = z.number().int().max(JOURNAL_SUPPRESSED_MAX);

/** Limiteur dépassé, ou synthèse horaire du budget du journal (ADR-0024, section 9). */
const rateLimitedDetails = z.discriminatedUnion('limiter', [
  z.strictObject({
    limiter: z.enum([
      'login-ip',
      'login-net',
      'login-success',
      'mfa-ip',
      'activation-ip',
      'activation-net',
    ]),
    audience: journalAudienceSchema,
  }),
  z.strictObject({
    limiter: z.literal('journal-budget'),
    /** Type dont des événements n'ont pas été écrits pendant l'heure `hour`. */
    suppressedType: z.enum(SecurityEventType),
    suppressed: suppressedCount.min(1),
    /** Dont ceux qui visaient l'admin. */
    adminSuppressed: suppressedCount.min(0),
    hour: z.iso.datetime(),
  }),
]);

/** Événements que l'API sait écrire, avec le contenu exact de `details`. */
export const securityEventSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('LOGIN_SUCCEEDED'),
    ...common,
    details: z.strictObject({
      audience: journalAudienceSchema,
      sessionId: journalSessionIdSchema,
      via: z.enum(['password', 'activation']),
      secondFactor: z.enum(['none', 'totp', 'recovery', 'enrollment']),
      knownDevice: z.boolean(),
    }),
  }),
  z.strictObject({
    type: z.literal('LOGIN_FAILED'),
    ...common,
    details: z.strictObject({
      audience: journalAudienceSchema,
      reason: z.enum([
        'unknown-account',
        'wrong-password',
        'no-password',
        'disabled',
        'wrong-audience',
        'locked',
      ]),
      /** Témoin d'appareil valide pour ce compte. */
      knownDevice: z.boolean(),
    }),
  }),
  z.strictObject({
    type: z.literal('ACCOUNT_LOCKED'),
    ...common,
    details: z.strictObject({
      audience: journalAudienceSchema,
      factor: z.enum(['password', 'totp', 'recovery', 'enrollment']),
      scope: z.enum(['account', 'device', 'ip-account', 'link']),
      attempts: z.number().int().min(1).max(10_000),
      lockSeconds: z.number().int().min(0).max(86_400),
    }),
  }),
  z.strictObject({
    type: z.literal('MFA_SUCCEEDED'),
    ...common,
    details: z.strictObject({
      audience: journalAudienceSchema,
      method: z.enum(['totp', 'recovery']),
      context: z.enum(FACTOR_CONTEXTS),
    }),
  }),
  z.strictObject({
    type: z.literal('MFA_FAILED'),
    ...common,
    details: z.strictObject({
      audience: journalAudienceSchema,
      method: z.enum(['totp', 'recovery', 'enrollment']),
      context: z.enum([...FACTOR_CONTEXTS, 'activation']),
      /** `replay` : code déjà accepté ; `locked` : compteur bloqué, code non vérifié. */
      reason: z.enum(['invalid', 'replay', 'locked']),
    }),
  }),
  z.strictObject({
    type: z.literal('MFA_ENROLLED'),
    ...common,
    details: z.strictObject({
      audience: journalAudienceSchema,
      replaced: z.boolean(),
      context: z.enum(['login', 'activation', 'settings']),
    }),
  }),
  z.strictObject({
    type: z.literal('MFA_RESET'),
    ...common,
    // `self` : retiré par le client ; `operator` : commande serveur, après vérification d'identité.
    details: z.union([
      z.strictObject({
        audience: journalAudienceSchema,
        by: z.literal('self'),
        verified: z.null(),
      }),
      z.strictObject({
        audience: journalAudienceSchema,
        by: z.literal('operator'),
        verified: z.enum(['in-person', 'callback']),
      }),
    ]),
  }),
  z.strictObject({
    type: z.literal('RECOVERY_CODES_REGENERATED'),
    ...common,
    details: z.strictObject({
      audience: journalAudienceSchema,
      count: z.literal(10),
      reason: z.enum(['enrollment', 'regenerate']),
    }),
  }),
  z.strictObject({
    type: z.literal('RECOVERY_CODE_USED'),
    ...common,
    details: z.strictObject({
      audience: journalAudienceSchema,
      /** Codes encore utilisables après celui-ci. */
      remaining: z.number().int().min(0).max(10),
      context: z.enum(FACTOR_CONTEXTS),
    }),
  }),
  z.strictObject({
    type: z.literal('RATE_LIMITED'),
    ...common,
    details: rateLimitedDetails,
  }),
  z.strictObject({
    type: z.literal('LOGOUT'),
    ...common,
    details: z.strictObject({ audience: journalAudienceSchema }),
  }),
  z.strictObject({
    type: z.literal('SESSION_REVOKED'),
    ...common,
    details: z.strictObject({
      audience: journalAudienceSchema,
      /**
       * `self` : fermée par son titulaire ; `limit` : la plus ancienne, au-delà de la limite ;
       * `reauth-failures` : 5 ré-authentifications ou preuves du facteur manquées.
       */
      reason: z.enum(['self', 'limit', 'reauth-failures']),
      sessionId: journalSessionIdSchema,
    }),
  }),
  z.strictObject({
    type: z.literal('PASSWORD_CHANGED'),
    ...common,
    details: z.strictObject({
      audience: journalAudienceSchema,
      via: z.enum(['settings', 'activation']),
    }),
  }),
  z.strictObject({
    type: z.literal('SESSIONS_REVOKED_ALL'),
    ...common,
    details: z.strictObject({
      audience: journalAudienceSchema,
      reason: z.enum(['others', 'password', 'activation', 'mfa', 'operator']),
      count: z.number().int().min(0).max(20),
      /** Session gardée ou ouverte par l'opération ; `null` : aucune. */
      keptSessionId: journalSessionIdSchema.nullable(),
    }),
  }),
  z.strictObject({
    type: z.literal('ACCESS_DENIED'),
    ...common,
    details: z.strictObject({
      /** Audience de l'hôte servi. */
      audience: journalAudienceSchema,
      /**
       * `audience` : session d'une autre audience présentée à cet hôte ; `activation-token` : lien
       * d'activation inconnu, expiré, révoqué ou déjà consommé.
       */
      reason: z.enum(['audience', 'activation-token']),
    }),
  }),
  z.strictObject({
    type: z.literal('CSRF_REJECTED'),
    ...common,
    details: z.strictObject({
      audience: journalAudienceSchema,
      failed: z.array(z.enum(CSRF_CHECKS)).min(1).max(CSRF_CHECKS.length),
    }),
  }),
  z.strictObject({
    type: z.literal('ENROLLMENT_CODE_ISSUED'),
    ...common,
    details: z.strictObject({
      audience: journalAudienceSchema,
      by: z.enum(['create-admin', 'reset-mfa', 'issue-enrollment-code']),
      expiresInMinutes: z.number().int().min(1).max(30),
    }),
  }),
  z.strictObject({
    type: z.literal('ACTIVATION_LINK_ISSUED'),
    ...common,
    details: z.strictObject({
      audience: journalAudienceSchema,
      purpose: journalActivationPurposeSchema,
      by: z.enum(['create-admin', 'reset-mfa', 'admin']),
      expiresInHours: z.number().int().min(1).max(168),
    }),
  }),
  z.strictObject({
    type: z.literal('ACTIVATION_LINK_CONSUMED'),
    ...common,
    details: z.strictObject({
      audience: journalAudienceSchema,
      purpose: journalActivationPurposeSchema,
      /** Code d'enrôlement exigé, et consommé avec le lien. */
      enrollmentCode: z.boolean(),
    }),
  }),
  z.strictObject({
    type: z.literal('ACTIVATION_LINK_REVOKED'),
    ...common,
    details: z.strictObject({
      audience: journalAudienceSchema,
      purpose: journalActivationPurposeSchema,
      /** Commande serveur qui révoque, ou 5 codes d'enrôlement faux à l'activation (ADR-0024). */
      by: z.enum(['revoke-links', 'create-admin', 'reset-mfa', 'enrollment-attempts']),
    }),
  }),
]);

export type SecurityEventInput = z.input<typeof securityEventSchema>;

/** Types écrits par ce module : tous doivent exister dans l'énumération de la base. */
export type JournaledEventType = SecurityEventInput['type'];
export const JOURNALED_EVENT_TYPES = securityEventSchema.options.map(
  (option) => option.shape.type.value,
) satisfies readonly SecurityEventType[];

/** Ce dont l'écriture a besoin d'un client Prisma (le vrai, ou un double de test). */
export type JournalWriter = Pick<PrismaClient, '$executeRaw'>;

/**
 * Valide puis écrit un événement. Lève une `ZodError` (événement mal formé, rien n'est écrit) ou
 * l'erreur de la base ; l'appelant journalise l'échec sans donnée personnelle.
 */
export async function writeSecurityEvent(
  client: JournalWriter,
  event: SecurityEventInput,
): Promise<void> {
  const parsed = securityEventSchema.parse(event);
  const details = JSON.stringify(parsed.details);
  await client.$executeRaw`INSERT INTO public.security_events (type, user_id, actor_id, ip, device, details)
    VALUES (CAST(${parsed.type} AS public.security_event_type), CAST(${parsed.userId} AS uuid),
            CAST(${parsed.actorId} AS uuid), CAST(${parsed.ip} AS inet), ${parsed.device},
            CAST(${details} AS jsonb))`;
}
