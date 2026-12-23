-- Codes de secours et facteur TOTP gardés par la base (ADR-0024, section 11, migration 2). Comme
-- pour les liens d'activation (migration initiale, partie 2b), les invariants de sécurité ne
-- dépendent pas de la seule application : une requête erronée ou injectée sous `amg_app` (ou sous le
-- propriétaire des tables) ne peut ni ressusciter un code consommé, ni rejouer un code TOTP en
-- faisant reculer l'anti-rejeu.
--
-- Codes de secours :
--   INSERT : `created_at` := now() ; un code ne peut pas naître consommé.
--   UPDATE : seule `consumed_at` change, de NULL à now(), une seule fois ; définitive ensuite ;
--            toute autre colonne est figée (comparaison de toute la ligne, comme
--            `single_use_credential_guard`).
--   CHECK  : `consumed_at >= created_at`.
-- Facteur TOTP :
--   INSERT : `created_at` := now().
--   UPDATE : `created_at` figée ; `last_used_step` ne décroît jamais ni ne redevient NULL, SAUF dans
--            le même UPDATE qu'un changement de `confirmed_at` (remplacement du facteur : nouveau
--            secret, nouveau premier pas). Un rechiffrement (rotate-totp-key), qui ne change ni
--            `confirmed_at` ni `last_used_step`, est admis.
-- Aucun changement de schema.prisma (déclencheurs et contrainte hors du modèle). Fonctions
-- possédées par `amg_migrator`, non exécutables par PUBLIC (droits par défaut de roles.sql, et
-- REVOKE explicite ci-dessous). Retour arrière : nouvelle migration qui supprime les déclencheurs.

ALTER TABLE "recovery_codes"
  ADD CONSTRAINT "recovery_codes_consumed_check" CHECK ("consumed_at" IS NULL OR "consumed_at" >= "created_at");

CREATE FUNCTION "recovery_code_guard"() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."consumed_at" IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = 'recovery_codes : un code ne peut être créé déjà consommé';
    END IF;
    NEW."created_at" := now();
    RETURN NEW;
  END IF;

  IF (to_jsonb(NEW) - 'consumed_at') IS DISTINCT FROM (to_jsonb(OLD) - 'consumed_at') THEN
    RAISE EXCEPTION USING ERRCODE = 'insufficient_privilege',
      MESSAGE = 'recovery_codes : seule la consommation est modifiable';
  END IF;

  IF OLD."consumed_at" IS NOT NULL AND NEW."consumed_at" IS DISTINCT FROM OLD."consumed_at" THEN
    RAISE EXCEPTION USING ERRCODE = 'insufficient_privilege',
      MESSAGE = 'recovery_codes : consommation définitive';
  END IF;

  IF OLD."consumed_at" IS NULL AND NEW."consumed_at" IS NOT NULL THEN
    NEW."consumed_at" := now();
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION "recovery_code_guard"() FROM PUBLIC;

CREATE TRIGGER "recovery_codes_guard"
  BEFORE INSERT OR UPDATE ON "recovery_codes"
  FOR EACH ROW EXECUTE FUNCTION "recovery_code_guard"();

CREATE FUNCTION "totp_factor_guard"() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW."created_at" := now();
    RETURN NEW;
  END IF;

  IF NEW."created_at" IS DISTINCT FROM OLD."created_at" THEN
    RAISE EXCEPTION USING ERRCODE = 'insufficient_privilege',
      MESSAGE = 'totp_factors : date de création figée';
  END IF;

  IF OLD."last_used_step" IS NOT NULL
     AND (NEW."last_used_step" IS NULL OR NEW."last_used_step" < OLD."last_used_step")
     AND NEW."confirmed_at" IS NOT DISTINCT FROM OLD."confirmed_at" THEN
    RAISE EXCEPTION USING ERRCODE = 'insufficient_privilege',
      MESSAGE = 'totp_factors : le dernier pas accepté ne recule jamais (anti-rejeu)';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION "totp_factor_guard"() FROM PUBLIC;

CREATE TRIGGER "totp_factors_guard"
  BEFORE INSERT OR UPDATE ON "totp_factors"
  FOR EACH ROW EXECUTE FUNCTION "totp_factor_guard"();
