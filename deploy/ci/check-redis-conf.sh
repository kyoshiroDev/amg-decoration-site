#!/usr/bin/env bash
# Modèle de configuration Redis du serveur (deploy/env/redis.conf.example) éprouvé sur l'image du
# serveur, au digest de deploy/compose.yaml, lancée comme sur le serveur (configuration lue sur
# l'entrée standard après setpriv, racine en lecture seule, capacités réduites). Lancé par ci.yml
# (job « Budget mémoire AMG ») ; jamais sur le poste (Docker requis) ni sur le serveur.
# Vérifie : le fichier rempli est accepté par Redis ; `default` désactivé (NOAUTH sans
# authentification, connexion refusée sous default) ; amg_api authentifié par l'empreinte SHA-256
# de son mot de passe, limité aux clés amg:<env>:* (y compris dans un script), sans commande
# d'administration ; amg_watch (surveillance) limité à INFO, lu par la fonction même de watch.sh ;
# aucun fichier de persistance écrit dans /data.
set -Eeuo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
MODEL=$ROOT/deploy/env/redis.conf.example
IMAGE=$(grep -Eo 'redis:[0-9A-Za-z._-]+@sha256:[0-9a-f]{64}' "$ROOT/deploy/compose.yaml" | sort -u)
[ "$(wc -l <<<"$IMAGE")" = 1 ] || { echo "::error::image redis introuvable ou multiple dans deploy/compose.yaml" >&2; exit 1; }
ENV_NAME=staging
NAME=amg-redis-conf-check-$$
WORK=$(mktemp -d)
cleanup() {
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  rm -rf -- "$WORK"
}
trap cleanup EXIT

fail() {
  echo "::error::redis.conf.example : $*" >&2
  docker logs "$NAME" >&2 2>&1 || true
  exit 1
}

# Mot de passe jetable, propre à ce contrôle (jamais réutilisé) ; seule son empreinte va dans le fichier.
password=$(openssl rand -base64 32 | tr -d '\n')
hash=$(printf '%s' "$password" | sha256sum | cut -d' ' -f1)
watch_password=$(openssl rand -base64 32 | tr -d '\n')
watch_hash=$(printf '%s' "$watch_password" | sha256sum | cut -d' ' -f1)
printf '%s' "$watch_password" >"$WORK/redis_watch_password"
sed -e "s/<ENV>/$ENV_NAME/g" -e "s/<EMPREINTE_SHA256>/$hash/" \
  -e "s/<EMPREINTE_SHA256_SURVEILLANCE>/$watch_hash/" -e "s/<MAXMEMORY>/48mb/" "$MODEL" >"$WORK/redis.conf"
! grep -v '^#' "$WORK/redis.conf" | grep -q '<' || fail "repère non remplacé après remplissage"
chmod 644 "$WORK/redis.conf"

docker run -d --name "$NAME" --read-only --cap-drop ALL --cap-add SETGID --cap-add SETUID --cap-add DAC_OVERRIDE \
  --security-opt no-new-privileges:true --memory 64m --memory-swap 64m --network none \
  --tmpfs /data:size=8m,mode=0777 -v "$WORK/redis.conf:/run/secrets/redis_conf:ro" \
  --entrypoint /bin/sh "$IMAGE" \
  -c 'exec /bin/setpriv --reuid redis --regid redis --clear-groups redis-server - < /run/secrets/redis_conf' >/dev/null

anon() { docker exec "$NAME" redis-cli -h 127.0.0.1 "$@" 2>&1 || true; }
api() { docker exec -e REDISCLI_AUTH="$password" "$NAME" redis-cli -h 127.0.0.1 --user amg_api "$@" 2>&1 || true; }

for _ in $(seq 30); do
  [ "$(docker inspect -f '{{.State.Running}}' "$NAME" 2>/dev/null)" = true ] || fail "Redis s'est arrêté (configuration refusée ?)"
  grep -q NOAUTH <<<"$(anon ping)" && break
  sleep 1
done
grep -q NOAUTH <<<"$(anon ping)" || fail "PING sans authentification : NOAUTH attendu ($(anon ping))"
out=$(docker exec -e REDISCLI_AUTH=x "$NAME" redis-cli -h 127.0.0.1 --user default ping 2>&1 || true)
! grep -q PONG <<<"$out" || fail "connexion acceptée sous default"
[ "$(api ping)" != PONG ] || fail "PING permis à amg_api (hors de sa liste de commandes)"

[ "$(api set "amg:$ENV_NAME:once:x" 1 PX 60000 NX)" = OK ] || fail "SET dans le préfixe refusé à amg_api"
[ "$(api get "amg:$ENV_NAME:once:x")" = 1 ] || fail "GET dans le préfixe refusé à amg_api"
[ "$(api eval "return redis.call('INCR', KEYS[1])" 1 "amg:$ENV_NAME:rl:x")" = 1 ] || fail "EVAL (INCR) dans le préfixe refusé"
# Refus attendus, réponse affichée en cas d'écart (journal de la CI lisible).
expect_denied() { # $1 motif ERE de la réponse attendue, $2 description, puis la commande de amg_api
  local pattern=$1 what=$2 out
  shift 2
  out=$(api "$@")
  grep -qE -- "$pattern" <<<"$out" || fail "$what (réponse : $(head -c 300 <<<"$out"))"
}
for denied in "get amg:prod:x" "set autre:x 1" "config get maxmemory" "keys *" "info" "flushall" "acl list" \
  "client list" "select 1" "scan 0" "debug sleep 0" "module list" "publish amg:$ENV_NAME:c 1"; do
  read -r -a args <<<"$denied" # découpage sans expansion de motifs (« keys * »)
  # NOPERM (ACL), ou « not allowed » pour DEBUG et MODULE (enable-*-command no, contrôlé avant l'ACL).
  expect_denied 'NOPERM|not allowed' "« $denied » permis à amg_api" "${args[@]}"
done
# Clé déclarée à EVAL (KEYS[1]) hors du préfixe : refusée par l'ACL avant le script, en NOPERM.
expect_denied 'NOPERM ' "clé hors du préfixe déclarée à un script" \
  eval "return redis.call('GET', KEYS[1])" 1 "amg:prod:x"
# Dans un script, Redis ne répond pas NOPERM : scriptVerifyACL (src/script.c, Redis 8.12) préfixe le
# message de getAclErrorMessage (src/acl.c) par « ACL failure in script: », et luaPushErrorBuff
# (src/script_lua.c) ajoute le code générique ERR à une erreur sans code. (CONFIG n'est pas testé
# ici : commande « noscript », refusée dans un script avant toute ACL.)
expect_denied "ERR ACL failure in script: User amg_api has no permissions to run the 'keys' command" \
  "KEYS permis dans un script" eval "return redis.call('KEYS', '*')" 0
expect_denied 'ERR ACL failure in script: No permissions to access a key' \
  "clé hors du préfixe non déclarée lue par un script" eval "return redis.call('GET', 'amg:prod:x')" 0

# Surveillance : lecture par la fonction de watch.sh elle-même (mot de passe sur l'entrée standard).
eval "$(sed -n '/^redis_memory_info() {/,/^}/p' "$ROOT/deploy/bin/watch.sh")"
declare -F redis_memory_info >/dev/null || fail "redis_memory_info introuvable dans watch.sh"
info=$(redis_memory_info "$NAME" "$WORK/redis_watch_password") || fail "INFO memory impossible sous amg_watch"
grep -qE '^used_memory:[1-9][0-9]*$' <<<"$info" || fail "used_memory illisible sous amg_watch"
grep -qx "maxmemory:$((48 * 1024 * 1024))" <<<"$info" || fail "maxmemory différent de 48 Mio sous amg_watch"
printf '%s' "$password" >"$WORK/wrong_password"
info=$(redis_memory_info "$NAME" "$WORK/wrong_password") || true
! grep -q '^used_memory:' <<<"$info" || fail "INFO accepté sous amg_watch avec un autre mot de passe"
watcher() { docker exec -e REDISCLI_AUTH="$watch_password" "$NAME" redis-cli -h 127.0.0.1 --user amg_watch "$@" 2>&1 || true; }
for denied in "get amg:$ENV_NAME:once:x" "set amg:$ENV_NAME:x 1" "ping" "keys *" "scan 0" "dbsize" "config get maxmemory" \
  "acl whoami" "client list" "memory stats" "flushall" "eval return(1) 0" "publish c 1" "subscribe c"; do
  read -r -a args <<<"$denied"
  out=$(watcher "${args[@]}")
  grep -q 'NOPERM' <<<"$out" || fail "« $denied » permis à amg_watch (réponse : $(head -c 300 <<<"$out"))"
done

files=$(docker exec "$NAME" ls -A /data)
[ -z "$files" ] || fail "fichiers de persistance écrits dans /data : $files"
echo "redis.conf.example accepté par $IMAGE : default désactivé, amg_api limité à amg:$ENV_NAME:*, amg_watch limité à INFO, sans persistance"
