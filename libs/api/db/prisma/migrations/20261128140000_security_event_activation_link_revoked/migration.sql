-- Nouvel événement du journal : ACTIVATION_LINK_REVOKED (ADR-0024, sections 9 et 11, migration 5),
-- écrit par `revoke-links`, la réémission de `create-admin`, `reset-mfa` et la révocation d'un lien
-- après 5 codes d'enrôlement faux. Ajouté À LA FIN de l'énumération (ni BEFORE ni AFTER) : les valeurs
-- initiales restent une sous-suite ordonnée (contrôle du journal, sql/roles.sql), et la valeur n'est
-- utilisée dans aucune transaction de cette migration. Fenêtre ordinaire : ADD VALUE est admis par le
-- contrôle du journal. sql/roles.sql de ce commit (liste à cliquet `journal_added_labels()`) est
-- installé et rejoué avant et après : une fois la valeur consignée (`amg_guard.journal_labels_seen`),
-- son renommage ou sa place avant une valeur initiale est un écart. schema.prisma mis à jour.
-- Retour arrière : impossible sans fenêtre du journal (une valeur d'énumération ne se supprime pas) ;
-- une version précédente de l'API ignore simplement la valeur.

-- AlterEnum
ALTER TYPE "security_event_type" ADD VALUE 'ACTIVATION_LINK_REVOKED';
