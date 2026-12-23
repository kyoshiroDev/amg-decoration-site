// Volume du journal de sécurité (ADR-0024, section 9), dans deux copies de la base de test (modèle),
// supprimées ensuite : taille d'une ligne index compris (hypothèse du budget de 2 Gio), et empreinte
// par mois civil sur une année au plafond (4,2 millions de lignes). La requête d'empreinte est celle
// des scripts du serveur (amg_journal_fingerprint_sql, deploy/bin/amg-common.sh).
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { JOURNAL_ROLE, SUPERUSER_ROLE, connectAs, testDatabaseEnv } from './test-database.js';

const SIZE_DATABASE = 'amg_test_journal_size';
const YEAR_DATABASE = 'amg_test_journal_year';
const SIZE_ROWS = 100_000;
const YEAR_ROWS = 4_200_000;
const LAST_ID = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
const COMMON_SH = fileURLToPath(
  new URL('../../../../../deploy/bin/amg-common.sh', import.meta.url),
);

/** Instructions SQL rendues par la fonction du script, sans ligne vide. */
function fingerprintStatements(...args: readonly string[]): string[] {
  const sql = execFileSync(
    'bash',
    [
      '-c',
      'set -euo pipefail; source "$1"; shift; amg_journal_fingerprint_sql "$@"',
      'bash',
      COMMON_SH,
      ...args,
    ],
    { encoding: 'utf8' },
  );
  return sql
    .split(/;\s*$/m)
    .map((statement) => statement.trim())
    .filter((statement) => statement !== '');
}

/** Joue la requête comme psql : une instruction après l'autre, dans la session donnée. */
async function fingerprint(client: pg.Client, ...args: readonly string[]): Promise<string> {
  let last = '';
  for (const statement of fingerprintStatements(...args)) {
    const { rows } = await client.query<Record<string, string>>(statement);
    last = Object.values(rows[0] ?? {})[0] ?? '';
  }
  return last;
}

/** Événements représentatifs : types, IPv4 et IPv6, appareils et `details` de l'ADR. */
const REPRESENTATIVE_COLUMNS = `
  (ARRAY['LOGIN_FAILED','LOGIN_FAILED','LOGIN_FAILED','LOGIN_SUCCEEDED','SESSION_REVOKED',
         'ACCOUNT_LOCKED','MFA_FAILED','RATE_LIMITED'])[1 + i % 8]::public.security_event_type,
  CASE WHEN i % 4 = 0 THEN NULL ELSE pg_catalog.gen_random_uuid() END,
  CASE WHEN i % 3 = 0 THEN ('2001:db8:' || pg_catalog.to_hex(i % 65536) || '::1')::inet
       ELSE ('198.51.' || i % 250 || '.' || i % 199)::inet END,
  (ARRAY['Firefox sur Linux','Chrome sur Android','Safari sur iOS',
         'Navigateur inconnu sur système inconnu'])[1 + i % 4],
  (ARRAY[
    '{"audience":"CLIENT","reason":"unknown-account","knownDevice":false}',
    '{"audience":"ADMIN","reason":"wrong-password","knownDevice":true}',
    '{"audience":"CLIENT","reason":"locked","knownDevice":false}',
    '{"audience":"CLIENT","sessionId":"AAAAAAAAAAAAAAAAAAAAAA","via":"password","secondFactor":"totp","knownDevice":true}',
    '{"audience":"CLIENT","reason":"limit","sessionId":"AAAAAAAAAAAAAAAAAAAAAA"}',
    '{"audience":"CLIENT","factor":"password","scope":"ip-account","attempts":12,"lockSeconds":3600}',
    '{"audience":"ADMIN","method":"recovery","context":"regenerate","reason":"invalid"}',
    '{"limiter":"journal-budget","suppressedType":"LOGIN_FAILED","suppressed":123456,"adminSuppressed":12,"hour":"2026-11-27T10:00:00.000Z"}'
  ])[1 + i % 8]::jsonb`;

let superuser: pg.Client;

beforeAll(async () => {
  superuser = await connectAs(SUPERUSER_ROLE);
  const { DB_NAME } = testDatabaseEnv();
  for (const database of [SIZE_DATABASE, YEAR_DATABASE]) {
    await superuser.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
  }
  // Le modèle ne doit avoir aucune connexion : copie lancée depuis `postgres`.
  await superuser.end();
  superuser = await connectAs(SUPERUSER_ROLE, { database: 'postgres' });
  for (const database of [SIZE_DATABASE, YEAR_DATABASE]) {
    await superuser.query(`CREATE DATABASE ${database} TEMPLATE ${DB_NAME}`);
    await superuser.query(`GRANT CONNECT ON DATABASE ${database} TO ${JOURNAL_ROLE}`);
  }
}, 120_000);

afterAll(async () => {
  for (const database of [SIZE_DATABASE, YEAR_DATABASE]) {
    await superuser.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
  }
  await superuser.end();
}, 120_000);

describe('taille du journal', () => {
  it('100 000 lignes représentatives : moins de 512 octets chacune, index compris', async () => {
    const owner = await connectAs(SUPERUSER_ROLE, { database: SIZE_DATABASE });
    try {
      // Par lots, comme des écritures étalées : identifiants et dates croissants.
      for (let from = 0; from < SIZE_ROWS; from += 10_000) {
        await owner.query(
          `INSERT INTO public.security_events (type, user_id, ip, device, details)
           SELECT ${REPRESENTATIVE_COLUMNS} FROM pg_catalog.generate_series($1::int, $2::int) AS g(i)`,
          [from + 1, from + 10_000],
        );
      }
      const { rows } = await owner.query<{ bytes: number }>(
        `SELECT (pg_catalog.pg_total_relation_size('public.security_events')
                 / pg_catalog.count(*))::float8 AS bytes FROM public.security_events`,
      );
      const bytes = rows[0]?.bytes ?? Number.POSITIVE_INFINITY;
      expect(bytes, `${String(bytes)} octets par ligne`).toBeLessThan(512);
      expect(bytes).toBeGreaterThan(100);
    } finally {
      await owner.end();
    }
  }, 120_000);
});

const planSchema = z.array(z.object({ 'QUERY PLAN': z.array(z.object({ Plan: z.unknown() })) }));

/** Tris du plan exécuté : méthode et place en Kio. */
function sorts(node: unknown): { type: unknown; kib: unknown }[] {
  if (Array.isArray(node)) return node.flatMap(sorts);
  if (typeof node !== 'object' || node === null) return [];
  const own =
    'Sort Space Type' in node && 'Sort Space Used' in node
      ? [{ type: node['Sort Space Type'], kib: node['Sort Space Used'] }]
      : [];
  return [...own, ...Object.values(node).flatMap(sorts)];
}

describe('empreinte du journal par mois civil', () => {
  let journal: pg.Client;
  /** Lignes attendues : celles du modèle (laissées par les autres fichiers de tests) et l'année. */
  let expectedRows = Number.NaN;

  beforeAll(async () => {
    const owner = await connectAs(SUPERUSER_ROLE, { database: YEAR_DATABASE });
    try {
      const { rows } = await owner.query<{ n: number }>(
        'SELECT pg_catalog.count(*)::int4 AS n FROM public.security_events',
      );
      expectedRows = (rows[0]?.n ?? Number.NaN) + YEAR_ROWS;
      // Superutilisateur en mode réplique : seul moyen de dater des événements dans le passé.
      await owner.query(`SET session_replication_role = 'replica'`);
      await owner.query(
        `INSERT INTO public.security_events (id, occurred_at, type, user_id, ip, device, details)
         SELECT pg_catalog.uuidv7(s.at - pg_catalog.now()), s.at, ${REPRESENTATIVE_COLUMNS}
           FROM pg_catalog.generate_series(1, ${String(YEAR_ROWS)}) AS g(i),
                LATERAL (SELECT pg_catalog.now() - interval '360 days'
                                + g.i * interval '7.4 seconds' AS at) AS s`,
      );
      await owner.query('ANALYZE public.security_events');
    } finally {
      await owner.end();
    }
    journal = await connectAs(JOURNAL_ROLE, { database: YEAR_DATABASE });
  }, 900_000);

  afterAll(async () => {
    await journal.end();
  });

  it('stable, sous amg_journal, délai allongé par la session seule', async () => {
    const timeout = async (client: pg.Client) =>
      (await client.query<{ statement_timeout: string }>('SHOW statement_timeout')).rows[0]
        ?.statement_timeout;
    expect(await timeout(journal)).toBe('5s');
    const first = await fingerprint(journal);
    expect(first).toMatch(new RegExp(`^${String(expectedRows)} [0-9a-f-]{36} [0-9a-f]{32}$`));
    expect(await timeout(journal)).toBe('30min');
    const other = await connectAs(JOURNAL_ROLE, { database: YEAR_DATABASE });
    try {
      expect(await timeout(other)).toBe('5s');
      // Fuseau et format de date de la session : sans effet sur l'empreinte.
      await other.query(`SET TimeZone = 'Pacific/Auckland'`);
      await other.query(`SET DateStyle = 'SQL, DMY'`);
      expect(await fingerprint(other)).toBe(first);
    } finally {
      await other.end();
    }
  }, 900_000);

  it('mémoire bornée : tris sur disque, aucune chaîne d’un mois au-delà de 64 Mo', async () => {
    const statements = fingerprintStatements();
    for (const statement of statements.slice(0, -1)) await journal.query(statement);
    const plan = await journal.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${statements.at(-1) ?? ''}`);
    const found = sorts(planSchema.parse(plan.rows));
    expect(found.length).toBeGreaterThan(0);
    for (const { type, kib } of found) {
      // work_mem : 4 Mio par défaut ; au-delà, le tri passe sur disque.
      if (type === 'Memory') expect(kib).toBeLessThanOrEqual(8 * 1024);
      else expect(type).toBe('Disk');
    }
    const { rows } = await journal.query<{ longest: number }>(
      `SELECT pg_catalog.max(m.n)::float8 * 32 AS longest FROM (
         SELECT pg_catalog.count(*) AS n FROM public.security_events e
          GROUP BY pg_catalog.date_trunc('month', e.occurred_at, 'UTC')) AS m`,
    );
    expect(rows[0]?.longest).toBeLessThan(64_000_000);
  }, 900_000);

  it('limitée au dernier identifiant d’avant ; refuse un identifiant mal formé', async () => {
    const { rows } = await journal.query<{ id: string }>(
      'SELECT e.id FROM public.security_events e ORDER BY e.id LIMIT 1 OFFSET 999',
    );
    const id = rows[0]?.id ?? '';
    expect(await fingerprint(journal, id)).toMatch(new RegExp(`^1000 ${id} [0-9a-f]{32}$`));
    expect(fingerprintStatements(LAST_ID).at(-1)).toContain(LAST_ID);
    expect(() => fingerprintStatements("x' or true --")).toThrow();
  }, 900_000);
});
