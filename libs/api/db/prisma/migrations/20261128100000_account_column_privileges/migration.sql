-- Droits d'UPDATE du rôle de l'API restreints par colonnes (ADR-0024, section 11, migration 1).
-- Jusqu'ici, `amg_app` pouvait modifier toute colonne de `users`, `totp_factors` et
-- `recovery_codes` : une requête erronée ou injectée pouvait changer un email, un rôle, un
-- identifiant de compte ou réécrire l'empreinte d'un code de secours. Le lot 4 n'écrit que les
-- colonnes ci-dessous ; l'email et le nom affiché le seront aux lots suivants, par une nouvelle
-- migration. Un droit d'UPDATE sur au moins une colonne suffit à `SELECT … FOR UPDATE`
-- (transactions verrouillées du lot 4).
--
-- `users` : `failed_login_count` et `locked_until` ne reçoivent aucun droit (blocage dans Redis,
-- colonnes supprimées par la migration 3). `totp_factors` : toutes les colonnes sauf `user_id` et
-- `created_at` (remplacement, rechiffrement, anti-rejeu). `recovery_codes` : `consumed_at` seule.
-- Aucun changement de schema.prisma (droits seulement). Retour arrière : nouvelle migration qui
-- rend l'UPDATE de table.

REVOKE UPDATE ON TABLE "users", "totp_factors", "recovery_codes" FROM "amg_app";

GRANT UPDATE ("password_hash", "password_changed_at", "status", "last_login_at", "updated_at")
  ON TABLE "users" TO "amg_app";

GRANT UPDATE ("secret_ciphertext", "secret_iv", "secret_auth_tag", "key_version", "confirmed_at",
              "last_used_step", "updated_at")
  ON TABLE "totp_factors" TO "amg_app";

GRANT UPDATE ("consumed_at") ON TABLE "recovery_codes" TO "amg_app";
