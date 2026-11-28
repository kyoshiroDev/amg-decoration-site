-- Lecture du journal de sécurité retirée au rôle de l'API (ADR-0024, section 10, migration 4) :
-- `amg_app` n'a plus aucun droit sur `security_events`. Le journal ne s'écrit et ne se lit que sur
-- le pool dédié de l'API (`amg_journal`, INSERT et SELECT), où aucun code du propriétaire des
-- tables ne s'exécute ; la lecture future par l'atelier passera par ce pool.
--
-- Ordre imposé : sql/roles.sql de ce commit est installé et rejoué AVANT cette migration (son
-- contrôle du journal admet `amg_app` sans droit tant que le marqueur
-- `amg_guard.journal_reader_split` est absent ; l'ancien roles.sql refuserait le REVOKE). Le rejeu
-- de roles.sql qui suit la fenêtre constate l'état final et pose ce marqueur : rendre SELECT à
-- `amg_app` est ensuite un écart. Aucun changement de schema.prisma (droits seulement). Retour
-- arrière : nouvelle migration et intervention du superutilisateur sur le cliquet
-- (docs/EXPLOITATION.md §11).

REVOKE SELECT ON TABLE "security_events" FROM "amg_app";
