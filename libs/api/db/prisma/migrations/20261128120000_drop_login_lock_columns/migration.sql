-- Colonnes de blocage retirées de `users` (ADR-0024, section 11, migration 3) : le blocage
-- progressif vit dans Redis (compteurs `lock:*` et témoin d'appareil, section 4), appliqué à
-- l'identique aux adresses inconnues. Un compteur en base ne s'appliquait qu'aux comptes existants
-- (oracle d'énumération) et permettait de bloquer un compte à distance. Contraction : aucun code ne
-- lit ni n'écrit ces colonnes (aucune version déployée de l'API ne les sélectionne explicitement ;
-- le client Prisma de la version précédente ne lit pas `users`). `amg_app` n'avait aucun droit
-- d'UPDATE sur elles depuis la migration 1. schema.prisma mis à jour dans le même commit.
-- Retour arrière : nouvelle migration qui les recrée (valeurs perdues, sans conséquence : elles
-- n'ont jamais été écrites).

-- Contrainte de la migration initiale (partie 2a), hors du modèle Prisma.
ALTER TABLE "users" DROP CONSTRAINT "users_failed_login_count_check";

-- AlterTable
ALTER TABLE "users" DROP COLUMN "failed_login_count",
DROP COLUMN "locked_until";
