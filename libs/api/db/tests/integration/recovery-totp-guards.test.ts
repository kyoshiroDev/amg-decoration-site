// Codes de secours et facteur TOTP gardés par la base (ADR-0024, migration
// 20261128110000_recovery_code_and_totp_guards) : consommation définitive d'un code de secours,
// dates forcées, anti-rejeu TOTP qui ne recule jamais sauf au remplacement du facteur. Éprouvé sous le
// rôle de l'API et sous le propriétaire des tables (le déclencheur s'applique à tous les rôles).
// Chaque test est annulé.
import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  APP_ROLE,
  MIGRATOR_ROLE,
  SQLSTATE,
  connectAs,
  digest32,
  expectSqlError,
  inRolledBackTransaction,
  insertUser,
} from './test-database.js';

let app: pg.Client;
let migrator: pg.Client;

beforeAll(async () => {
  app = await connectAs(APP_ROLE);
  migrator = await connectAs(MIGRATOR_ROLE);
});

afterAll(async () => {
  await app.end();
  await migrator.end();
});

/** Code de secours vivant ; renvoie son identifiant. */
async function insertRecoveryCode(client: pg.Client, userId: string): Promise<string> {
  const { rows } = await client.query<{ id: string }>(
    'INSERT INTO public.recovery_codes (user_id, code_hmac) VALUES ($1, $2) RETURNING id',
    [userId, digest32()],
  );
  const row = rows[0];
  if (row === undefined) throw new Error('insertion du code de secours impossible');
  return row.id;
}

/** Facteur TOTP confirmé, de dernier pas `step` (ou sans pas). */
async function insertFactor(client: pg.Client, userId: string, step: string | null): Promise<void> {
  await client.query(
    `INSERT INTO public.totp_factors
       (user_id, secret_ciphertext, secret_iv, secret_auth_tag, key_version, confirmed_at,
        last_used_step, updated_at)
     VALUES ($1, $2, $3, $4, 1, now() - interval '1 day', $5, now())`,
    [userId, randomBytes(20), randomBytes(12), randomBytes(16), step],
  );
}

/** Consommation conditionnelle du lot 4 (code non consommé seulement). */
const CONSUME = `UPDATE public.recovery_codes SET consumed_at = now()
  WHERE id = $1 AND consumed_at IS NULL`;

// Colonnes en TIMESTAMPTZ(3) : la date imposée par la base est now() arrondie à la milliseconde.
describe('recovery_codes : dates de la base et consommation définitive', () => {
  it('ignore une date de création antidatée', async () => {
    await inRolledBackTransaction(app, async () => {
      const userId = await insertUser(app);
      const { rows } = await app.query<{ forced: boolean }>(
        `INSERT INTO public.recovery_codes (user_id, code_hmac, created_at)
         VALUES ($1, $2, '2000-01-01T00:00:00Z') RETURNING created_at = now()::timestamptz(3) AS forced`,
        [userId, digest32()],
      );
      expect(rows).toEqual([{ forced: true }]);
    });
  });

  it('refuse un code créé déjà consommé', async () => {
    await inRolledBackTransaction(app, async () => {
      const userId = await insertUser(app);
      await expectSqlError(
        app,
        'INSERT INTO public.recovery_codes (user_id, code_hmac, consumed_at) VALUES ($1, $2, now())',
        [userId, digest32()],
        SQLSTATE.checkViolation,
        /déjà consommé/,
      );
    });
  });

  it('force la date de consommation à now() et ne consomme qu’une fois', async () => {
    await inRolledBackTransaction(app, async () => {
      const userId = await insertUser(app);
      const id = await insertRecoveryCode(app, userId);
      const first = await app.query<{ forced: boolean }>(
        `UPDATE public.recovery_codes SET consumed_at = '2000-01-01T00:00:00Z'
          WHERE id = $1 AND consumed_at IS NULL RETURNING consumed_at = now()::timestamptz(3) AS forced`,
        [id],
      );
      expect(first.rows).toEqual([{ forced: true }]);
      const second = await app.query(CONSUME, [id]);
      expect(second.rowCount).toBe(0);
    });
  });

  it.each([
    ['ressusciter un code consommé', 'consumed_at = NULL'],
    ['changer la date de consommation', `consumed_at = now() + interval '1 day'`],
  ])('refuse de %s', async (_label, assignment) => {
    await inRolledBackTransaction(app, async () => {
      const userId = await insertUser(app);
      const id = await insertRecoveryCode(app, userId);
      await app.query(CONSUME, [id]);
      await expectSqlError(
        app,
        `UPDATE public.recovery_codes SET ${assignment} WHERE id = $1`,
        [id],
        SQLSTATE.insufficientPrivilege,
        /définitive/,
      );
    });
  });

  it.each([
    ['l’empreinte', 'code_hmac = $2'],
    ['la date de création', `created_at = now() - interval '1 day'`],
  ])('refuse sous le propriétaire de modifier %s', async (_label, assignment) => {
    await inRolledBackTransaction(migrator, async () => {
      const userId = await insertUser(migrator);
      const id = await insertRecoveryCode(migrator, userId);
      const params: unknown[] = assignment.includes('$2') ? [id, digest32()] : [id];
      await expectSqlError(
        migrator,
        `UPDATE public.recovery_codes SET ${assignment} WHERE id = $1`,
        params,
        SQLSTATE.insufficientPrivilege,
        /seule la consommation/,
      );
    });
  });

  it('refuse sous le propriétaire de ressusciter un code consommé', async () => {
    await inRolledBackTransaction(migrator, async () => {
      const userId = await insertUser(migrator);
      const id = await insertRecoveryCode(migrator, userId);
      await migrator.query(CONSUME, [id]);
      await expectSqlError(
        migrator,
        'UPDATE public.recovery_codes SET consumed_at = NULL WHERE id = $1',
        [id],
        SQLSTATE.insufficientPrivilege,
      );
    });
  });

  it('refuse une consommation antérieure à la création (contrainte, déclencheur désactivé)', async () => {
    // Le déclencheur force la date ; la contrainte reste la dernière défense. On l'éprouve par une
    // ligne écrite sous le propriétaire avec le déclencheur désactivé dans la transaction annulée.
    await inRolledBackTransaction(migrator, async () => {
      const userId = await insertUser(migrator);
      const id = await insertRecoveryCode(migrator, userId);
      await migrator.query(
        'ALTER TABLE public.recovery_codes DISABLE TRIGGER recovery_codes_guard',
      );
      await expectSqlError(
        migrator,
        `UPDATE public.recovery_codes SET consumed_at = created_at - interval '1 second' WHERE id = $1`,
        [id],
        SQLSTATE.checkViolation,
        /recovery_codes_consumed_check/,
      );
    });
  });
});

describe('totp_factors : anti-rejeu et dates', () => {
  it('ignore une date de création antidatée', async () => {
    await inRolledBackTransaction(app, async () => {
      const userId = await insertUser(app);
      const { rows } = await app.query<{ forced: boolean }>(
        `INSERT INTO public.totp_factors
           (user_id, secret_ciphertext, secret_iv, secret_auth_tag, key_version, created_at, updated_at)
         VALUES ($1, $2, $3, $4, 1, '2000-01-01T00:00:00Z', now())
         RETURNING created_at = now()::timestamptz(3) AS forced`,
        [userId, randomBytes(20), randomBytes(12), randomBytes(16)],
      );
      expect(rows).toEqual([{ forced: true }]);
    });
  });

  it('admet un pas croissant, puis égal', async () => {
    await inRolledBackTransaction(app, async () => {
      const userId = await insertUser(app);
      await insertFactor(app, userId, '100');
      const raised = await app.query(
        'UPDATE public.totp_factors SET last_used_step = 101 WHERE user_id = $1',
        [userId],
      );
      expect(raised.rowCount).toBe(1);
      const same = await app.query(
        'UPDATE public.totp_factors SET last_used_step = 101 WHERE user_id = $1',
        [userId],
      );
      expect(same.rowCount).toBe(1);
    });
  });

  it.each([
    ['décroissant', '99'],
    ['remis à NULL', null],
  ])('refuse un pas %s sans changement de confirmed_at', async (_label, step) => {
    await inRolledBackTransaction(app, async () => {
      const userId = await insertUser(app);
      await insertFactor(app, userId, '100');
      await expectSqlError(
        app,
        'UPDATE public.totp_factors SET last_used_step = $2 WHERE user_id = $1',
        [userId, step],
        SQLSTATE.insufficientPrivilege,
        /ne recule jamais/,
      );
    });
  });

  it('refuse sous le propriétaire un pas décroissant', async () => {
    await inRolledBackTransaction(migrator, async () => {
      const userId = await insertUser(migrator);
      await insertFactor(migrator, userId, '100');
      await expectSqlError(
        migrator,
        'UPDATE public.totp_factors SET last_used_step = 1 WHERE user_id = $1',
        [userId],
        SQLSTATE.insufficientPrivilege,
      );
    });
  });

  it('admet le remplacement du facteur : nouveau secret, nouvelle confirmation, pas plus bas', async () => {
    await inRolledBackTransaction(app, async () => {
      const userId = await insertUser(app);
      await insertFactor(app, userId, '100');
      const { rowCount } = await app.query(
        `UPDATE public.totp_factors
            SET secret_ciphertext = $2, secret_iv = $3, secret_auth_tag = $4, key_version = 1,
                confirmed_at = now(), last_used_step = 50, updated_at = now()
          WHERE user_id = $1`,
        [userId, randomBytes(20), randomBytes(12), randomBytes(16)],
      );
      expect(rowCount).toBe(1);
    });
  });

  it('admet un rechiffrement qui garde confirmed_at et last_used_step', async () => {
    await inRolledBackTransaction(app, async () => {
      const userId = await insertUser(app);
      await insertFactor(app, userId, '100');
      const { rows } = await app.query<{ step: string }>(
        `UPDATE public.totp_factors
            SET secret_ciphertext = $2, secret_iv = $3, secret_auth_tag = $4, key_version = 2,
                updated_at = now()
          WHERE user_id = $1 AND key_version = 1
          RETURNING last_used_step::text AS step`,
        [userId, randomBytes(20), randomBytes(12), randomBytes(16)],
      );
      expect(rows).toEqual([{ step: '100' }]);
    });
  });

  it('refuse de modifier la date de création d’un facteur (propriétaire)', async () => {
    await inRolledBackTransaction(migrator, async () => {
      const userId = await insertUser(migrator);
      await insertFactor(migrator, userId, null);
      await expectSqlError(
        migrator,
        `UPDATE public.totp_factors SET created_at = now() - interval '1 day' WHERE user_id = $1`,
        [userId],
        SQLSTATE.insufficientPrivilege,
        /date de création figée/,
      );
    });
  });

  it('les fonctions des déclencheurs ne sont exécutables par personne d’autre que leur propriétaire', async () => {
    const { rows } = await app.query<{ name: string; app: boolean }>(
      `SELECT p.proname::text AS name,
              pg_catalog.has_function_privilege('amg_app', p.oid, 'EXECUTE') AS app
         FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.proname IN ('recovery_code_guard', 'totp_factor_guard')
        ORDER BY 1`,
    );
    expect(rows).toEqual([
      { name: 'recovery_code_guard', app: false },
      { name: 'totp_factor_guard', app: false },
    ]);
  });
});
