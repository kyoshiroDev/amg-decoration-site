// Fabrique du client, sans base : aucune connexion n'est ouverte avant la première requête ; chaque
// nouvelle connexion passe par le contrôle des privilèges de la session.
import { describe, expect, it } from 'vitest';
import type { DatabaseConnection } from '../../src/database-config.js';
import {
  API_CONNECTION_OPTIONS,
  API_SEARCH_PATH,
  DatabaseRoleError,
  JOURNAL_POOL_TIMEOUTS,
  POOL_TIMEOUTS,
  SESSION_PRIVILEGES_SQL,
  assertLeastPrivilegedSession,
  buildPoolConfig,
  createPrismaClient,
  verifyDatabaseRole,
  type CreatePrismaClientOptions,
  type SessionQueryable,
} from '../../src/prisma-client.js';

const PASSWORD = 'mot-de-passe-du-role-amg-app-0123456789';

const connection: DatabaseConnection = {
  host: '127.0.0.1',
  port: 1,
  database: 'amg',
  user: 'amg_app',
  password: { reveal: () => PASSWORD },
};

const options: CreatePrismaClientOptions = {
  connection,
  maxConnections: 5,
  applicationName: 'amg-api',
  onPoolError: () => undefined,
};

describe('buildPoolConfig', () => {
  it('configure le pool champ par champ, avec les délais côté serveur', () => {
    expect(buildPoolConfig(options)).toMatchObject({
      host: '127.0.0.1',
      port: 1,
      database: 'amg',
      user: 'amg_app',
      max: 5,
      application_name: 'amg-api',
      connectionTimeoutMillis: POOL_TIMEOUTS.connectionTimeoutMillis,
      idleTimeoutMillis: POOL_TIMEOUTS.idleTimeoutMillis,
      statement_timeout: POOL_TIMEOUTS.statementTimeoutMillis,
      lock_timeout: POOL_TIMEOUTS.lockTimeoutMillis,
      idle_in_transaction_session_timeout: POOL_TIMEOUTS.idleInTransactionTimeoutMillis,
      options: API_CONNECTION_OPTIONS,
    });
  });

  it('impose à la connexion un chemin de recherche sans public, espace échappé', () => {
    expect(API_SEARCH_PATH).toBe('pg_catalog, pg_temp');
    expect(API_CONNECTION_OPTIONS).toBe('-c search_path=pg_catalog,\\ pg_temp');
  });

  it('ne garde pas le mot de passe en clair dans la configuration', () => {
    const config = buildPoolConfig(options);
    expect(typeof config.password).toBe('function');
    expect(JSON.stringify(config)).not.toContain(PASSWORD);
    expect(config).not.toHaveProperty('connectionString');
  });

  it('contrôle chaque nouvelle connexion avant de la confier au client', async () => {
    const config = buildPoolConfig(options);
    const session = fakeSession([{ ...LEAST_PRIVILEGED, owns_objects: true }]);
    await expect(config.onConnect(session)).rejects.toThrow(DatabaseRoleError);
    expect(session.queries).toEqual([SESSION_PRIVILEGES_SQL]);
  });

  it('ne révèle le mot de passe qu’au moment de la connexion', () => {
    const config = buildPoolConfig(options);
    expect(typeof config.password === 'function' ? config.password() : undefined).toBe(PASSWORD);
  });
});

const LEAST_PRIVILEGED = {
  superuser: false,
  bypass_rls: false,
  create_role: false,
  create_db: false,
  replication: false,
  member_of_roles: false,
  owns_objects: false,
  can_create: false,
  search_path: 'pg_catalog, pg_temp',
  journal_insert: false,
  journal_select: false,
  journal_any: false,
  beyond_journal: true,
};

/** Session du pool du journal : écrit le journal, rien d'autre. */
const JOURNAL_SESSION = {
  ...LEAST_PRIVILEGED,
  journal_insert: true,
  journal_select: true,
  journal_any: true,
  beyond_journal: false,
};

/** Double d'une connexion : renvoie les lignes données et retient les requêtes reçues. */
function fakeSession(rows: readonly unknown[]): SessionQueryable & { readonly queries: string[] } {
  const queries: string[] = [];
  return {
    queries,
    query: (text) => {
      queries.push(text);
      return Promise.resolve({ rows });
    },
  };
}

describe('assertLeastPrivilegedSession', () => {
  it('lit chaque attribut contrôlé dans la requête sur les catalogues', () => {
    for (const column of Object.keys(LEAST_PRIVILEGED)) {
      expect(SESSION_PRIVILEGES_SQL).toContain(` AS ${column}`);
    }
    expect(SESSION_PRIVILEGES_SQL).toContain('pg_catalog.pg_auth_members');
  });

  it('accepte un rôle sans privilège, après une seule requête sur les catalogues', async () => {
    const session = fakeSession([LEAST_PRIVILEGED]);
    await expect(assertLeastPrivilegedSession(session)).resolves.toBeUndefined();
    expect(session.queries).toEqual([SESSION_PRIVILEGES_SQL]);
  });

  it.each([
    [
      'un superutilisateur',
      { superuser: true, owns_objects: true, can_create: true },
      'superutilisateur',
    ],
    [
      'le propriétaire des tables',
      { owns_objects: true, can_create: true },
      'propriétaire des tables',
    ],
    ['un rôle qui crée dans public', { can_create: true }, 'création dans le schéma public'],
    ['un rôle qui contourne la RLS', { bypass_rls: true }, 'contournement de la RLS'],
    ['un rôle qui crée des rôles', { create_role: true }, 'création de rôles'],
    ['un rôle qui crée des bases', { create_db: true }, 'création de bases'],
    ['un rôle de réplication', { replication: true }, 'réplication'],
    [
      'un membre d’un autre rôle (pg_read_all_data…)',
      { member_of_roles: true },
      'membre d’un autre rôle',
    ],
    [
      'une session dont le chemin contient public',
      { search_path: '"$user", public' },
      'chemin de recherche',
    ],
    [
      'une session dont le chemin met public après pg_catalog',
      { search_path: 'pg_catalog, public' },
      'chemin de recherche',
    ],
    ['un chemin écrit autrement', { search_path: 'pg_catalog,pg_temp' }, 'chemin de recherche'],
    [
      'un rôle qui écrit le journal (réservé à son pool)',
      { journal_insert: true, journal_any: true },
      'écriture du journal hors de son pool',
    ],
    [
      'un rôle qui lit le journal (réservé à son pool, lot 4)',
      { journal_select: true, journal_any: true },
      'droit sur le journal hors de son pool',
    ],
    [
      'un rôle qui a un droit de colonne sur le journal',
      { journal_any: true },
      'droit sur le journal hors de son pool',
    ],
  ])('refuse %s', async (_label, overrides, reason) => {
    const session = fakeSession([{ ...LEAST_PRIVILEGED, ...overrides }]);
    const error: unknown = await assertLeastPrivilegedSession(session).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DatabaseRoleError);
    expect(error instanceof DatabaseRoleError ? error.reasons : []).toContain(reason);
  });

  it.each([
    ['aucune ligne', []],
    ['deux lignes', [LEAST_PRIVILEGED, LEAST_PRIVILEGED]],
    ['un champ inattendu', [{ ...LEAST_PRIVILEGED, extra: true }]],
    ['un booléen absent', [{ ...LEAST_PRIVILEGED, member_of_roles: undefined }]],
    [
      'l’ancien format sans attributs système',
      [{ superuser: false, bypass_rls: false, owns_objects: false, can_create: false }],
    ],
    ['une valeur non booléenne', [{ ...LEAST_PRIVILEGED, superuser: 'f' }]],
    ['un chemin de recherche absent', [{ ...LEAST_PRIVILEGED, search_path: undefined }]],
  ])('refuse une réponse inattendue : %s', async (_label, rows) => {
    await expect(assertLeastPrivilegedSession(fakeSession(rows))).rejects.toThrow(
      DatabaseRoleError,
    );
  });

  it('pool du journal : accepte un rôle qui n’écrit que le journal', async () => {
    const session = fakeSession([JOURNAL_SESSION]);
    await expect(assertLeastPrivilegedSession(session, 'journal')).resolves.toBeUndefined();
    expect(session.queries).toEqual([SESSION_PRIVILEGES_SQL]);
  });

  it.each([
    [
      'sans droit d’écriture du journal',
      { journal_insert: false },
      'écriture du journal impossible',
    ],
    [
      'sans droit de lecture du journal',
      { journal_select: false },
      'lecture du journal impossible',
    ],
    ['avec des droits hors du journal', { beyond_journal: true }, 'droits hors du journal'],
    ['propriétaire des tables', { owns_objects: true }, 'propriétaire des tables'],
    ['superutilisateur', { superuser: true }, 'superutilisateur'],
    ['sous un autre chemin', { search_path: 'public' }, 'chemin de recherche'],
  ])('pool du journal : refuse un rôle %s', async (_label, overrides, reason) => {
    const session = fakeSession([{ ...JOURNAL_SESSION, ...overrides }]);
    const error: unknown = await assertLeastPrivilegedSession(session, 'journal').catch(
      (e: unknown) => e,
    );
    expect(error instanceof DatabaseRoleError ? error.reasons : []).toContain(reason);
  });

  it('le pool du journal a ses propres délais, courts', () => {
    expect(buildPoolConfig({ ...options, scope: 'journal' })).toMatchObject({
      connectionTimeoutMillis: 2_000,
      statement_timeout: 5_000,
      lock_timeout: 5_000,
      idle_in_transaction_session_timeout: 5_000,
    });
    expect(JOURNAL_POOL_TIMEOUTS.statementTimeoutMillis).toBeLessThan(
      POOL_TIMEOUTS.statementTimeoutMillis,
    );
  });

  it('le pool du journal contrôle chaque connexion avec son périmètre', async () => {
    const config = buildPoolConfig({ ...options, scope: 'journal' });
    await expect(config.onConnect(fakeSession([JOURNAL_SESSION]))).resolves.toBeUndefined();
    await expect(config.onConnect(fakeSession([LEAST_PRIVILEGED]))).rejects.toThrow(
      DatabaseRoleError,
    );
  });

  it('ne cite ni hôte ni rôle dans son message', () => {
    const error = new DatabaseRoleError(['superutilisateur']);
    expect(error.message).not.toMatch(/amg|127\.0\.0\.1/);
  });
});

describe('createPrismaClient', () => {
  it('crée le client sans se connecter, puis se ferme proprement', async () => {
    const client = createPrismaClient(options);
    await expect(client.$disconnect()).resolves.toBeUndefined();
  });

  it.each([0, -1, 1.5, Number.NaN])('refuse maxConnections=%s', (maxConnections) => {
    expect(() => createPrismaClient({ ...options, maxConnections })).toThrow(RangeError);
  });
});

describe('verifyDatabaseRole', () => {
  it('base injoignable : « unreachable », sans lever d’erreur ni attendre', async () => {
    const started = Date.now();
    await expect(verifyDatabaseRole(options)).resolves.toBe('unreachable');
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});
