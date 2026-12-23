#!/usr/bin/env bash
# Commandes de comptes de l'atelier et de l'espace client (ADR-0024, section 8 ; EXPLOITATION.md, §11) :
#   account.sh <prod|staging> create-admin
#   account.sh <prod|staging> reset-mfa --verified in-person|callback
#   account.sh <prod|staging> issue-enrollment-code | revoke-links | revoke-sessions | rotate-totp-key
#
# Lancé par l'exploitant depuis son compte d'administration, dans un terminal (sudo -u du compte qui
# possède amg.env et secrets/, comme deploy.sh). Jamais accessible à la clé de
# déploiement : deploy-gate.sh n'admet que deploy, rollback et status. Adresse et nom sont demandés
# par la commande, jamais passés en argument (historique du shell, liste des processus).
#
# Conteneur ponctuel de l'image de l'API en service (API_IMAGE@API_DIGEST de amg.env), lancé par
# amg_run (rôle cli) : supprimé à la sortie, journal Docker `none` (le lien et le code affichés ne
# sont écrits nulle part), réseau de données seul (sans sortie), secrets de l'API en lecture seule,
# utilisateur 65532, racine en lecture seule, aucune capacité.
# Ne jamais lancer sous un enregistreur de terminal (script, journalisation de tmux…).
# Codes de sortie : 0 fait, 2 saisie ou argument invalide, 3 refus, 75 émission concurrente, 1 autre.
set -euo pipefail

usage() {
  sed -n '3,5s/^#   //p' "${BASH_SOURCE[0]}" >&2
  exit 2
}

ENV_NAME=${1:-}
COMMAND=${2:-}
case "$ENV_NAME" in prod | staging) ;; *) usage ;; esac
case "$COMMAND" in
  create-admin | issue-enrollment-code | revoke-links | revoke-sessions | rotate-totp-key)
    [ "$#" -eq 2 ] || usage
    ;;
  reset-mfa)
    [ "$#" -eq 4 ] && [ "$3" = --verified ] || usage
    case "$4" in in-person | callback) ;; *) usage ;; esac
    ;;
  *) usage ;;
esac
[ -t 0 ] && [ -t 1 ] || { echo "REFUS : terminal interactif exigé (aucune redirection)" >&2; exit 2; }

AMG_ROOT=${AMG_ROOT:-/opt/amg}
# shellcheck source=deploy/bin/amg-common.sh
source "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/amg-common.sh"
ENV_FILE=$AMG_ROOT/$ENV_NAME/amg.env
SECRETS=$AMG_ROOT/$ENV_NAME/secrets
[ -r "$ENV_FILE" ] || { echo "REFUS : $ENV_FILE illisible" >&2; exit 1; }
env_value() { sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1; }
if [ "$(env_value AMG_ENV)" != "$ENV_NAME" ]; then
  echo "REFUS : $ENV_FILE n'est pas celui de $ENV_NAME" >&2
  exit 1
fi
IMAGE=$(env_value API_IMAGE)@$(env_value API_DIGEST)

# Un autre conteneur ponctuel (sauvegarde, migrations) en cours : attente courte, puis à relancer.
AMG_ONEOFF_WAIT=60

amg_run "$ENV_NAME" cli 192m -i -t --log-driver none --read-only --cap-drop ALL \
  --security-opt no-new-privileges:true --cpus 1 --pids-limit 64 \
  --tmpfs /tmp:rw,noexec,nosuid,nodev,size=8m --network "amg-${ENV_NAME}_data" --user 65532:65532 \
  -e "AMG_ENV=$ENV_NAME" -e DB_HOST=postgres -e DB_PORT=5432 -e DB_NAME=amg -e DB_USER=amg_app \
  -e DB_PASSWORD_FILE=/run/secrets/pg_app_password -e DB_JOURNAL_USER=amg_journal \
  -e DB_JOURNAL_PASSWORD_FILE=/run/secrets/pg_journal_password \
  -e "ADMIN_ORIGIN=$(env_value ADMIN_ORIGIN)" -e "CLIENT_ORIGIN=$(env_value CLIENT_ORIGIN)" \
  -e "TRUSTED_PROXY=$(env_value TRUSTED_PROXY)" \
  -e REDIS_HOST=redis -e REDIS_PORT=6379 -e REDIS_USER=amg_api \
  -e REDIS_PASSWORD_FILE=/run/secrets/redis_api_password \
  -e TOTP_KEYS_FILE=/run/secrets/totp_keys -e RECOVERY_PEPPER_FILE=/run/secrets/recovery_pepper \
  -v "$SECRETS/pg_app_password:/run/secrets/pg_app_password:ro" \
  -v "$SECRETS/pg_journal_password:/run/secrets/pg_journal_password:ro" \
  -v "$SECRETS/redis_api_password:/run/secrets/redis_api_password:ro" \
  -v "$SECRETS/totp_keys:/run/secrets/totp_keys:ro" \
  -v "$SECRETS/recovery_pepper:/run/secrets/recovery_pepper:ro" \
  -- "$IMAGE" apps/api/dist/cli.js "${@:2}"
