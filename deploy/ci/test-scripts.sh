#!/usr/bin/env bash
# Tests hors ligne des scripts du serveur (deploy/bin), SANS Docker : `docker`, `systemctl` et
# `sleep` sont remplacés par des doubles (dossier temporaire en tête du PATH) qui journalisent leurs
# appels et rejouent des réponses choisies par chaque cas. Lancé par ci.yml (job « Budget mémoire
# AMG ») et deploy.yml (job `build`), et à la main depuis la racine du dépôt :
#   deploy/ci/test-scripts.sh
# Couvre : liste blanche de amg_run (règles des rôles migrate et cli, mode et groupe des secrets), account.sh, règles de
# routeur Traefik admises par watch.sh, filtre de la liste de restauration, alertes de watch.sh sur
# un LOGIN d'amg_migrator hors fenêtre, sur la mémoire de Redis et sur un TRUSTED_PROXY qui n'est pas le sous-réseau d'entrée,
# le refus (code 7) de restore-gate.sh avant toute écriture quand la fenêtre est déjà ouverte,
# les utilisateurs ACL Redis de l'API et de la surveillance (modèle du serveur identique à la CI), le refus de deploy.sh
# quand TRUSTED_PROXY diffère du sous-réseau d'entrée, et la fenêtre de migration de deploy.sh (ouverture seulement
# si roles.sql rejoué, journal conforme et roles.sql à jour, fermeture même en cas d'échec, d'erreur
# de fermeture, d'interruption ou de second signal, aucune bascule sans migrations réussies et
# journal vérifié, amg.env écrit seulement après la bascule, détail gardé dans le journal du
# serveur et seule une ligne de statut sur la sortie renvoyée par SSH).
set -uo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
BIN=$ROOT/deploy/bin
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
T=$(readlink -f "$T")
failures=0
passed=0

ok() { passed=$((passed + 1)); }
ko() {
  failures=$((failures + 1))
  printf 'ÉCHEC : %s\n' "$*" >&2
}
check() { # $1 description, puis la commande à évaluer
  local what=$1
  shift
  if "$@"; then ok; else ko "$what"; fi
}
refute() { # $1 description, puis une commande qui doit échouer
  local what=$1
  shift
  if "$@"; then ko "$what"; else ok; fi
}

# Double de `stat` : mode et groupe du secret des migrations simulés (le groupe 65532 de l'image
# n'existe pas sur le poste ni sur le runner) ; tout autre appel va au vrai stat.
STUB=$T/stub
mkdir -p "$STUB/bin"
cat >"$STUB/bin/stat" <<'EOF'
#!/usr/bin/env bash
case "${*: -1}" in
  *pg_migrator_password | */secrets/pg_app_password | */secrets/pg_journal_password | */secrets/redis_api_password \
    | */secrets/totp_keys | */secrets/recovery_pepper) echo "${STUB_STAT:-640 65532}" ;;
  *) exec /usr/bin/stat "$@" ;;
esac
EOF
chmod +x "$STUB/bin/stat"
export PATH="$STUB/bin:$PATH"

# --- amg_run : liste blanche des options -------------------------------------------------------
(
  # shellcheck source=deploy/bin/amg-common.sh
  source "$BIN/amg-common.sh"
  export AMG_ROOT=$T/root
  mkdir -p "$AMG_ROOT/staging/secrets" "$AMG_ROOT/prod/secrets" "$AMG_ROOT/backups/prod"
  secret=$AMG_ROOT/staging/secrets/pg_migrator_password
  printf 'x%.0s' {1..44} >"$secret"
  chmod 640 "$secret"
  mount_ok="$secret:/run/secrets/pg_migrator_password:ro"

  as() { # $1 rôle, $2 env, $3 option, $4 valeur
    local AMG_RUN_ROLE=$1 AMG_RUN_ENV=$2
    amg_run_value_ok "$3" "$4"
  }
  check "réseau de données admis pour migrate" as migrate staging --network amg-staging_data
  refute "réseau de données refusé hors migrate" as backup staging --network amg-staging_data
  refute "réseau de données d'un autre environnement refusé" as migrate staging --network amg-prod_data
  refute "réseau host refusé" as migrate staging --network host
  check "réseau none toujours admis" as backup prod --network none
  check "secret des migrations admis pour migrate" as migrate staging -v "$mount_ok"
  refute "secret refusé hors migrate" as backup staging -v "$mount_ok"
  refute "secret refusé en écriture" as migrate staging -v "$secret:/run/secrets/pg_migrator_password"
  refute "secret refusé ailleurs dans le conteneur" as migrate staging -v "$secret:/tmp/p:ro"
  refute "secret d'un autre environnement refusé" as migrate prod -v "$mount_ok"
  refute "autre fichier de secrets refusé" as migrate staging \
    -v "$AMG_ROOT/staging/secrets/pg_app_password:/run/secrets/pg_migrator_password:ro"
  check "secret 440 groupe 65532 admis" env STUB_STAT='440 65532' bash -c "source '$BIN/amg-common.sh'; AMG_ROOT='$AMG_ROOT' AMG_RUN_ROLE=migrate AMG_RUN_ENV=staging amg_run_value_ok -v '$mount_ok'"
  for bad in '644 65532' '600 65532' '660 65532' '640 0' '640 1000'; do
    refute "secret « $bad » refusé" env STUB_STAT="$bad" bash -c "source '$BIN/amg-common.sh'; AMG_ROOT='$AMG_ROOT' AMG_RUN_ROLE=migrate AMG_RUN_ENV=staging amg_run_value_ok -v '$mount_ok'"
  done

  # Rôle cli (account.sh) : ses cinq secrets, le réseau de données, le journal none ; rien d'autre.
  for name in pg_app_password pg_journal_password redis_api_password totp_keys recovery_pepper; do
    file=$AMG_ROOT/staging/secrets/$name
    printf 'x' >"$file"
    check "secret $name admis pour cli" as cli staging -v "$file:/run/secrets/$name:ro"
    refute "secret $name refusé en écriture" as cli staging -v "$file:/run/secrets/$name"
    refute "secret $name refusé pour migrate" as migrate staging -v "$file:/run/secrets/$name:ro"
    refute "secret $name refusé pour backup" as backup staging -v "$file:/run/secrets/$name:ro"
    refute "secret $name d'un autre environnement refusé" as cli prod -v "$file:/run/secrets/$name:ro"
  done
  refute "secret monté sous un autre nom refusé" as cli staging \
    -v "$AMG_ROOT/staging/secrets/totp_keys:/run/secrets/recovery_pepper:ro"
  refute "secret des migrations refusé pour cli" as cli staging -v "$mount_ok"
  printf 'x' >"$AMG_ROOT/staging/secrets/pg_password"
  refute "mot de passe du superutilisateur refusé pour cli" as cli staging \
    -v "$AMG_ROOT/staging/secrets/pg_password:/run/secrets/pg_password:ro"
  check "réseau de données admis pour cli" as cli staging --network amg-staging_data
  refute "réseau de données d'un autre environnement refusé pour cli" as cli staging --network amg-prod_data
  check "journal none admis pour cli" as cli staging --log-driver none
  refute "autre pilote de journal refusé" as cli staging --log-driver json-file
  refute "journal none refusé hors cli" as backup staging --log-driver none
  digest=exemple/image@sha256:$(printf '0%.0s' {1..64})
  refute "-t refusé hors cli" amg_run staging backup 64m -t -- "$digest" 2>/dev/null
  refute "rôle cli sans journal none refusé" amg_run staging cli 64m -i -t -- "$digest" 2>/dev/null

  mv "$secret" "$secret.real"
  ln -s "$secret.real" "$secret"
  refute "secret par lien symbolique refusé" as migrate staging -v "$mount_ok"
  refute "dossier secrets toujours refusé en montage ordinaire" as backup prod \
    -v "$AMG_ROOT/prod/secrets:/s:ro"
  check "dossier des sauvegardes admis" as backup prod -v "$AMG_ROOT/backups/prod:/backup/db:ro"
  echo "$passed" >>"$T/passed"
  exit "$failures"
) || failures=$((failures + $?))

# --- account.sh : arguments, terminal, options du conteneur --------------------------------------
(
  A=$T/account
  mkdir -p "$A/bin" "$A/root/staging/secrets"
  cp "$BIN/account.sh" "$A/bin/"
  # Double d'amg-common.sh : retient les arguments de amg_run, un par ligne.
  cat >"$A/bin/amg-common.sh" <<'EOF'
amg_run() { printf '%s\n' "wait=$AMG_ONEOFF_WAIT" "$@" >"$AMG_ROOT/args"; }
EOF
  cat >"$A/root/staging/amg.env" <<'EOF'
AMG_ENV=staging
API_IMAGE=ghcr.io/exemple/amg-api
API_DIGEST=sha256:abc
ADMIN_ORIGIN=https://admin.exemple.test
CLIENT_ORIGIN=https://espace.exemple.test
TRUSTED_PROXY=198.51.100.0/24
EOF
  run() { AMG_ROOT=$A/root bash "$A/bin/account.sh" "$@" >/dev/null 2>&1; }
  # Pseudo-terminal (util-linux) : `script` transmet le code de sortie avec -e.
  run_tty() { AMG_ROOT=$A/root script -qec "$(printf '%q ' bash "$A/bin/account.sh" "$@")" /dev/null >/dev/null 2>&1 </dev/null; }
  code() { local want=$1; shift; "$@"; [ "$?" = "$want" ]; }
  check "sans argument : usage" code 2 run_tty
  check "environnement inconnu refusé" code 2 run_tty autre create-admin
  check "commande inconnue refusée" code 2 run_tty staging deploy
  check "adresse en argument refusée" code 2 run_tty staging create-admin titulaire@exemple.test
  check "reset-mfa sans vérification refusé" code 2 run_tty staging reset-mfa
  check "vérification inconnue refusée" code 2 run_tty staging reset-mfa --verified email
  check "sans terminal : refus" code 2 run staging create-admin
  check "environnement absent : refus" code 1 run_tty prod create-admin
  refute "aucun conteneur après un refus" test -e "$A/root/args"
  check "commande admise dans un terminal" run_tty staging reset-mfa --verified callback
  args=$(cat "$A/root/args" 2>/dev/null)
  check "commande transmise à l'image en service" test "$(tail -n 6 <<<"$args" | tr '\n' ' ')" \
    = "-- ghcr.io/exemple/amg-api@sha256:abc apps/api/dist/cli.js reset-mfa --verified callback "
  check "attente courte du verrou, rôle cli" test "$(head -n 4 <<<"$args" | tr '\n' ' ')" = "wait=60 staging cli 192m "
  for option in '-i' '-t' '--log-driver none' '--read-only' '--cap-drop ALL' '--user 65532:65532' \
    '--network amg-staging_data' '--security-opt no-new-privileges:true'; do
    check "option $option présente" grep -qF -- " $option " <<<" ${args//$'\n'/ } "
  done
  refute "commandes de comptes fermées à la clé de déploiement" grep -q account "$BIN/deploy-gate.sh"
  # Même configuration que le service api de Compose : une variable ajoutée là-bas doit l'être ici.
  for name in $(sed -n '/^  api:/,/^  [a-z]/s/^      \([A-Z_]*\):.*/\1/p' "$ROOT/deploy/compose.yaml"); do
    case "$name" in NODE_ENV | HOST | PORT) continue ;; esac
    check "variable $name de l'API transmise" grep -qE "^$name=" <<<"$args"
  done
  echo "$passed" >>"$T/passed"
  exit "$failures"
) || failures=$((failures + $?))

# --- watch.sh : règles de routeur Traefik ------------------------------------------------------
(
  # shellcheck source=deploy/bin/amg-common.sh
  source "$BIN/amg-common.sh"
  bt=$'\x60'
  h() { printf 'Host(%s%s%s)' "$bt" "$1" "$bt"; }
  # $1 env, $2 règle, $3 routeur (défaut : <projet>-api)
  clean() { [ -z "$(amg_traefik_rule_problems "$1" "$2" "${3:-amg-$1-api}" "amg-$1")" ]; }
  api="($(h admin.staging.amgdecorationdinterieur.com) || $(h espace.staging.amgdecorationdinterieur.com)) && PathPrefix(${bt}/api/${bt})"
  check "règle du site admise" clean prod "$(h amgdecorationdinterieur.com) || $(h www.amgdecorationdinterieur.com)" amg-prod-site
  check "règle de l'API admise" clean staging "$api"
  refute "forme API refusée hors du routeur <projet>-api" clean staging "$api" amg-staging-site
  refute "forme API refusée pour le routeur api d'un autre projet" clean staging "$api" amg-prod-api
  refute "règle piège (Host(www)) || (Host(admin)) && PathPrefix(/api/) refusée" clean prod \
    "($(h www.amgdecorationdinterieur.com)) || ($(h admin.amgdecorationdinterieur.com)) && PathPrefix(${bt}/api/${bt})"
  refute "parenthèses internes du groupe API refusées" clean prod \
    "(($(h admin.amgdecorationdinterieur.com))) && PathPrefix(${bt}/api/${bt})"
  refute "&& interne au groupe API refusé" clean prod \
    "($(h admin.amgdecorationdinterieur.com) && $(h espace.amgdecorationdinterieur.com)) && PathPrefix(${bt}/api/${bt})"
  refute "hôte du voisin refusé" clean prod "$(h exemple.org)"
  refute "PathPrefix seul refusé" clean prod "PathPrefix(${bt}/api/${bt})"
  refute "PathPrefix joint par || refusé" clean prod "$(h admin.amgdecorationdinterieur.com) || PathPrefix(${bt}/api/${bt})"
  refute "PathPrefix sans parenthèses refusé" clean prod "$(h admin.amgdecorationdinterieur.com) && PathPrefix(${bt}/api/${bt})"
  refute "autre préfixe refusé" clean prod "($(h admin.amgdecorationdinterieur.com)) && PathPrefix(${bt}/${bt})"
  check "groupe API d'un seul hôte admis" clean prod "($(h admin.amgdecorationdinterieur.com)) && PathPrefix(${bt}/api/${bt})"
  refute "hôte de production refusé en préproduction" clean staging "($(h admin.amgdecorationdinterieur.com)) && PathPrefix(${bt}/api/${bt})"
  refute "HostRegexp refusé" clean prod "HostRegexp(${bt}.*${bt})"
  refute "hôte admin. refusé pour le routeur du site" clean prod "$(h admin.amgdecorationdinterieur.com)" amg-prod-site
  refute "hôte espace. refusé pour le routeur du site" clean staging "$(h espace.staging.amgdecorationdinterieur.com)" amg-staging-site
  check "hôte admin. admis pour le routeur admin (CRM 4)" clean prod "$(h admin.amgdecorationdinterieur.com)" amg-prod-admin
  refute "hôte espace. refusé pour le routeur admin" clean prod "$(h espace.amgdecorationdinterieur.com)" amg-prod-admin
  check "hôte espace. admis pour le routeur espace-client (CRM 5)" clean prod "$(h espace.amgdecorationdinterieur.com)" amg-prod-espace-client
  echo "$passed" >>"$T/passed"
  exit "$failures"
) || failures=$((failures + $?))

# --- Liste de restauration filtrée -------------------------------------------------------------
(
  # shellcheck source=deploy/bin/amg-common.sh
  source "$BIN/amg-common.sh"
  cat >"$T/list.raw" <<'EOF'
;
; Archive created at 2026-11-27 04:15:00 UTC
;
6; 2615 2200 SCHEMA - public pg_database_owner
3600; 0 0 COMMENT - SCHEMA public pg_database_owner
7; 2615 16390 SCHEMA - amg_guard amg
230; 1255 16391 FUNCTION amg_guard security_events_append_only() amg
240; 1259 16392 TABLE amg_guard journal_sealed amg
3601; 0 16392 TABLE DATA amg_guard journal_sealed amg
3602; 0 0 ACL - SCHEMA public pg_database_owner
3603; 0 0 ACL amg_guard FUNCTION security_events_violation() amg
232; 1255 16393 FUNCTION amg_guard security_events_settled_violation() amg
3609; 0 0 ACL amg_guard FUNCTION security_events_settled_violation() amg
2100; 826 16420 DEFAULT ACL - DEFAULT PRIVILEGES FOR FUNCTIONS amg_migrator
250; 1247 16430 TYPE public security_event_type amg_migrator
260; 1259 16440 TABLE public security_events amg_migrator
3604; 0 16440 TABLE DATA public security_events amg_migrator
3605; 2606 16450 CONSTRAINT public security_events security_events_pkey amg_migrator
3606; 2620 16460 TRIGGER public security_events security_events_append_only amg_migrator
3607; 0 0 ACL public TABLE security_events amg_migrator
3608; 3466 16470 EVENT TRIGGER - amg_guard_security_events amg
EOF
  kept=$(amg_restore_list_filter <"$T/list.raw" 2>"$T/list.err")
  check "liste acceptée" test "$?" = 0
  check "objets de public gardés" test "$(grep -c '^[0-9]' <<<"$kept")" = 6
  refute "aucun objet amg_guard gardé" grep -q amg_guard <<<"$kept"
  refute "aucun déclencheur d'événement gardé" grep -q 'EVENT TRIGGER' <<<"$kept"
  refute "droits par défaut retirés" grep -q 'DEFAULT ACL' <<<"$kept"
  refute "schéma public et ses droits retirés" grep -qE ' (SCHEMA|ACL|COMMENT) - (SCHEMA )?public' <<<"$kept"
  check "lignes retirées journalisées" test "$(grep -c 'retiré' "$T/list.err")" = 12
  check "fonction de l'état stabilisé et son ACL retirées" \
    test "$(grep -c 'retiré : .*security_events_settled_violation()' "$T/list.err")" = 2
  printf '300; 1259 16500 TABLE autre_schema t amg_migrator\n' >"$T/list.bad"
  refute "objet hors de public refusé" amg_restore_list_filter <"$T/list.bad" >/dev/null 2>&1
  printf 'pas une ligne de liste\n' >"$T/list.bad"
  refute "ligne illisible refusée" amg_restore_list_filter <"$T/list.bad" >/dev/null 2>&1
  for bad in '301; 1259 16510 VIEW public v amg_migrator' '302; 2605 16520 CAST - CAST (text AS public.t) amg_migrator' \
    '303; 3079 16530 EXTENSION - pgcrypto amg_migrator' '304; 1255 16540 PROCEDURE public p() amg_migrator' \
    '305; 3600 16550 TEXT SEARCH DICTIONARY public d amg_migrator'; do
    printf '%s\n' "$bad" >"$T/list.bad"
    refute "type d'entrée hors liste blanche refusé : ${bad#*; }" amg_restore_list_filter <"$T/list.bad" >/dev/null 2>&1
  done
  echo "$passed" >>"$T/passed"
  exit "$failures"
) || failures=$((failures + $?))

# --- check-budget.sh : tmpfs et secret des migrations (double de docker compose config) --------
CSTUB=$T/cstub
mkdir -p "$CSTUB"
cat >"$CSTUB/docker" <<'EOF'
#!/usr/bin/env bash
# Double de `docker compose -p amg-<env> … config --format json` : AMG au complet, variantes par
# STUB_API_TMPFS, STUB_API_EXTRA (champs JSON ajoutés au service api) et STUB_REDIS_EXTRA.
env=${3#amg-}
svc() { # nom mémoire oom exposé [champs en plus]
  local lab='{}' tmpfs='"/tmp:size=8m,mode=1777,noexec,nosuid,nodev"'
  [ "$4" = 1 ] && lab='{"traefik.enable":"true"}'
  [ "$1" = api ] && [ -n "${STUB_API_TMPFS:-}" ] && tmpfs="\"$STUB_API_TMPFS\""
  printf '"%s":{"cgroup_parent":"amg-%s.slice","mem_limit":"%s","memswap_limit":"%s","oom_score_adj":%s,"labels":%s,"tmpfs":[%s]%s}' \
    "$1" "$env" "$2" "$2" "$3" "$lab" "$tmpfs" "${5:-}"
}
if [ "$env" = prod ]; then o=(200 500); m=(536870912 134217728 67108864 268435456); else o=(900 900); m=(201326592 67108864 33554432 167772160); fi
printf '{"name":"amg-%s","services":{%s,%s,%s,%s}}\n' "$env" "$(svc postgres "${m[0]}" "${o[0]}" 0)" \
  "$(svc redis "${m[1]}" "${o[1]}" 0 "${STUB_REDIS_EXTRA:-}")" "$(svc site "${m[2]}" "${o[1]}" 1)" \
  "$(svc api "${m[3]}" "${o[1]}" 1 "${STUB_API_EXTRA:-}")"
EOF
chmod +x "$CSTUB/docker"
budget() { env PATH="$CSTUB:$PATH" "$@" "$ROOT/deploy/ci/check-budget.sh" >"$T/budget.log" 2>&1; }
check "check-budget : configuration conforme acceptée" budget
refute "check-budget : exec après noexec refusé" budget STUB_API_TMPFS='/tmp:size=8m,noexec,nosuid,nodev,exec'
refute "check-budget : tmpfs sans nodev refusé" budget STUB_API_TMPFS='/tmp:size=8m,noexec,nosuid'
refute "check-budget : volume tmpfs sur un service exposé refusé" \
  budget STUB_API_EXTRA=',"volumes":[{"type":"tmpfs","target":"/x","tmpfs":{"size":1048576}}]'
refute "check-budget : volume tmpfs sans taille refusé" \
  budget STUB_REDIS_EXTRA=',"volumes":[{"type":"tmpfs","target":"/x"}]'
check "check-budget : volume tmpfs borné admis hors service exposé" \
  budget STUB_REDIS_EXTRA=',"volumes":[{"type":"tmpfs","target":"/x","tmpfs":{"size":1048576}}]'
refute "check-budget : montage du secret des migrations refusé" \
  budget STUB_REDIS_EXTRA=',"volumes":[{"type":"bind","source":"/opt/amg/prod/secrets/pg_migrator_password","target":"/s"}]'

# --- deploy.sh : déploiement de l'API et fenêtre de migration ----------------------------------
cat >"$STUB/bin/flock" <<'EOF'
#!/usr/bin/env bash
# Double de flock : journalise ses arguments, puis le vrai flock.
[ -z "${STUB_STATE:-}" ] || printf 'flock %s\n' "$*" >>"$STUB_STATE/calls.log"
exec /usr/bin/flock "$@"
EOF
cat >"$STUB/bin/sleep" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
cat >"$STUB/bin/systemctl" <<'EOF'
#!/usr/bin/env bash
# Double de `systemctl show <slice> -p …` : slices installées depuis leur fichier, limites attendues.
slice=$2
max=3984588800
[ "$slice" = amg-staging.slice ] && max=1073741824
printf 'LoadState=loaded\nFragmentPath=/etc/systemd/system/%s\nMemoryMax=%s\nMemorySwapMax=0\n' "$slice" "$max"
printf 'CPUQuotaPerSecUSec=3s\nTasksMax=2048\n'
EOF
cat >"$STUB/bin/docker" <<'EOF'
#!/usr/bin/env bash
# Double de test du CLI docker : journalise chaque appel (une ligne) et rejoue l'état de $STUB_STATE.
S=$STUB_STATE
printf '%s\n' "$*" >>"$S/calls.log"
fail_on() { [ -n "${STUB_PSQL_FAIL:-}" ] && [[ "$1" == *"$STUB_PSQL_FAIL"* ]]; }
case "$1" in
  info) echo 'systemd 2' ;;
  pull) exit 0 ;;
  compose)
    shift
    while [ "$#" -gt 0 ]; do case "$1" in -p | --env-file | -f) shift 2 ;; *) break ;; esac; done
    sub=$1
    shift
    svc=${*: -1}
    case "$sub" in
      config) printf '%s\n' postgres redis site api ;;
      # Comme Compose : le digest vient de l'environnement du processus s'il y est, sinon de
      # amg.env (ici : l'ancien). Pull et up échouent s'il n'est pas la cible.
      pull)
        [ "${API_DIGEST:-}" = "$STUB_TARGET" ] || { echo "pull : API_DIGEST=${API_DIGEST:-absent}" >&2; exit 1; }
        exit "${STUB_PULL_RC:-0}"
        ;;
      ps) [ -f "$S/ps-$svc" ] && cat "$S/ps-$svc" ;;
      up)
        printf '%s\n' "$STUB_NEW_ID" >>"$S/ps-$svc"
        mkdir -p "$STUB_SCOPE_DIR/docker-$STUB_NEW_ID.scope"
        printf '%s\n' "${STUB_RUNNING_IMAGE:-ghcr.io/proprietaire/amg-api@${API_DIGEST:-$STUB_OLD_DIGEST}}" >"$S/image-$STUB_NEW_ID"
        ;;
    esac
    ;;
  network) [ "$2" = inspect ] && echo "${STUB_EDGE_SUBNET-198.51.100.0/24}" ;;
  inspect)
    case "$3" in
      *Health*) echo healthy ;;
      *CgroupParent*) printf 'amg-staging.slice|%s\n' "$4" ;;
      *Config.Image*) cat "$S/image-$4" 2>/dev/null ;;
    esac
    ;;
  stop)
    # Interruption pendant l'arrêt de l'ancienne réplique (fin de bascule).
    if [ -n "${STUB_STOP_SIGNAL:-}" ]; then kill "-$STUB_STOP_SIGNAL" "$PPID"; fi
    ;;
  image)
    case "$4" in
      *'.Id'*) echo sha256:0 ;;
      *range*) echo '"org.opencontainers.image.revision"' ;;
      *roles-sql*) echo "$STUB_ROLES_SHA" ;;
      *revision*) echo 0123456789abcdef0123456789abcdef01234567 ;;
    esac
    ;;
  exec)
    shift
    while [ "$#" -gt 0 ]; do case "$1" in -i) shift ;; -e) shift 2 ;; *) break ;; esac; done
    shift # conteneur
    [ "$1" = psql ] || exit 0
    sqls=()
    while [ "$#" -gt 0 ]; do
      if [ "$1" = -c ]; then sqls+=("$2"); shift 2; else shift; fi
    done
    if [ "${#sqls[@]}" -eq 0 ]; then
      cat >/dev/null
      echo 'psql < fichier' >>"$S/sql.log"
      fail_on 'roles.sql' && exit 3
      exit 0
    fi
    for q in "${sqls[@]}"; do
      printf '%s\n' "$q" >>"$S/sql.log"
      if [[ "$q" == *'NOLOGIN'* ]] && [ -n "${STUB_NOLOGIN_SIGNAL:-}" ]; then
        # Second signal pendant la fermeture, première fermeture en échec.
        kill -TERM "$PPID"
        n=$(($(cat "$S/nologin" 2>/dev/null || echo 0) + 1))
        echo "$n" >"$S/nologin"
        [ "$n" -gt 1 ] || exit 3
      fi
      fail_on "$q" && exit 3
      if [[ "$q" == *rolcanlogin* ]]; then echo "${STUB_LOGIN:-f}"; fi
      if [[ "$q" == *pg_stat_activity* && "$q" != *pg_terminate_backend* ]]; then echo "${STUB_SESSIONS:-0}"; fi
      if [[ "$q" == *security_events_settled_violation* ]]; then
        n=$(($(cat "$S/violations" 2>/dev/null || echo 0) + 1))
        echo "$n" >"$S/violations"
        var=STUB_VIOLATION_$n
        [ -z "${!var:-}" ] || echo "${!var}"
      fi
    done
    ;;
  run)
    echo 'docker run' >>"$S/sql.log"
    if [ -n "${STUB_MIGRATE_KILL:-}" ]; then
      kill -TERM "$(ps -o ppid= -p "$PPID" | tr -d ' ')"
      exit 143
    fi
    exit "${STUB_MIGRATE_RC:-0}"
    ;;
esac
exit 0
EOF
chmod +x "$STUB/bin/"*

OLD_ID=$(printf 'a%.0s' {1..64})
NEW_ID=$(printf 'b%.0s' {1..64})
PG_ID=$(printf 'c%.0s' {1..64})
ZERO=sha256:$(printf '0%.0s' {1..64})
API_D=sha256:$(printf '1%.0s' {1..64})
MIG_D=sha256:$(printf '2%.0s' {1..64})

# Environnement de préproduction simulé ; $@ : variables du double (VAR=valeur).
run_deploy() {
  local case_dir=$T/case-$1
  shift
  rm -rf "$case_dir"
  mkdir -p "$case_dir/amg/staging/compose" "$case_dir/amg/staging/secrets" "$case_dir/state"
  local amg=$case_dir/amg cg=$case_dir/cg
  mkdir -p "$cg/amg.slice/amg-staging.slice"
  echo 3984588800 >"$cg/amg.slice/memory.max"
  echo 0 >"$cg/amg.slice/memory.swap.max"
  echo '300000 100000' >"$cg/amg.slice/cpu.max"
  echo 2048 >"$cg/amg.slice/pids.max"
  echo 1073741824 >"$cg/amg.slice/amg-staging.slice/memory.max"
  echo 0 >"$cg/amg.slice/amg-staging.slice/memory.swap.max"
  cat >"$amg/staging/amg.env" <<EOF2
AMG_PROJECT=amg-staging
AMG_ENV=staging
AMG_EDGE_NETWORK=amg_edge_staging
TRUSTED_PROXY=198.51.100.0/24
API_IMAGE=ghcr.io/proprietaire/amg-api
API_DIGEST=$ZERO
MIGRATE_IMAGE=ghcr.io/proprietaire/amg-api-migrate
EOF2
  echo '-- roles' >"$amg/staging/compose/roles.sql"
  # Journal des déploiements déjà présent : un bloc de plus de 30 jours (à retirer), un récent.
  mkdir -p "$amg/logs"
  printf '%s [staging] ancien bloc\nsortie de l ancien bloc\n%s [staging] bloc récent\n' \
    "$(date -d '40 days ago' -Is)" "$(date -d '2 days ago' -Is)" >"$amg/logs/deploy-staging.log"
  printf 'x%.0s' {1..44} >"$amg/staging/secrets/pg_migrator_password"
  chmod 640 "$amg/staging/secrets/pg_migrator_password"
  echo "$PG_ID" >"$case_dir/state/ps-postgres"
  echo "$OLD_ID" >"$case_dir/state/ps-api"
  local sha
  sha=$(sha256sum "$amg/staging/compose/roles.sql" | cut -d' ' -f1)
  CASE_DIR=$case_dir
  # Sous-shell : un arrêt par SIGKILL (cas de test) ne fait pas écrire de message au shell.
  (
    env -i PATH="$STUB/bin:/usr/bin:/bin" HOME="$T" AMG_ROOT="$amg" AMG_CGROUP_ROOT="$cg" \
      STUB_STATE="$case_dir/state" STUB_NEW_ID="$NEW_ID" STUB_ROLES_SHA="$sha" \
      STUB_TARGET="$API_D" STUB_OLD_DIGEST="$ZERO" \
      STUB_SCOPE_DIR="$cg/amg.slice/amg-staging.slice" "$@" \
      bash "$BIN/deploy.sh" staging deploy api "$API_D" "$MIG_D" >"$case_dir/ssh.log" 2>&1
    rc=$? # seconde commande : le sous-shell ne se remplace pas par bash (exec), il survit au SIGKILL
    exit "$rc"
  ) 2>/dev/null
  CASE_RC=$?
  LOG=$amg/logs/deploy-staging.log
}
sql_has() { grep -sqF -- "$1" "$CASE_DIR/state/sql.log"; }
calls_has() { grep -qF -- "$1" "$CASE_DIR/state/calls.log"; }
# Ordre des événements de la fenêtre dans sql.log (« LOGIN », « docker run », « NOLOGIN »…).
sql_order() { grep -oE 'amg_migrator NOLOGIN|amg_migrator LOGIN|docker run|psql < fichier' "$CASE_DIR/state/sql.log" | tr '\n' ' '; }
no_env_temp() { ! compgen -G "$CASE_DIR/amg/staging/.amg.env.*" >/dev/null; }
ssh_is_status_only() { [ "$(wc -l <"$CASE_DIR/ssh.log")" = 1 ] && grep -q '^deploy.sh staging deploy : ' "$CASE_DIR/ssh.log"; }
api_digest() { sed -n 's/^API_DIGEST=//p' "$CASE_DIR/amg/staging/amg.env"; }

run_deploy succes
check "déploiement de l'API réussi" test "$CASE_RC" = 0
check "ordre : roles.sql rejoué, LOGIN, migrations, NOLOGIN, roles.sql rejoué" \
  test "$(sql_order)" = 'psql < fichier amg_migrator LOGIN docker run amg_migrator NOLOGIN psql < fichier '
check "migrations : verrou des ponctuels attendu 30 s au plus, fenêtre ouverte" calls_has 'flock -w 30 '
check "sortie SSH : une seule ligne de statut" ssh_is_status_only
check "sortie SSH : réussite annoncée" grep -q 'réussi' "$CASE_DIR/ssh.log"
check "journal détaillé du serveur en 600" test "$(stat -c '%a' "$LOG")" = 600
check "journal détaillé : fenêtre et bascule" grep -q 'en ligne : api' "$LOG"
refute "aucun INCIDENT quand LOGIN était fermé" grep -q 'INCIDENT' "$LOG"
check "sessions d'amg_migrator terminées à la fermeture" sql_has 'pg_terminate_backend'
check "journal vérifié avant le rejeu, après le rejeu et après la fenêtre" test "$(cat "$CASE_DIR/state/violations")" = 3
check "journal vérifié par la fonction de l'état stabilisé" sql_has 'select amg_guard.security_events_settled_violation()'
refute "journal jamais vérifié par la seule fonction du déclencheur" sql_has 'select amg_guard.security_events_violation()'
check "nouvelle réplique vérifiée sur l'image cible" calls_has '{{.Config.Image}}'
check "journal des déploiements : bloc de plus de 30 jours retiré" bash -c "! grep -q 'ancien bloc' '$LOG'"
check "journal des déploiements : bloc récent gardé" grep -q 'bloc récent' "$LOG"
check "migrations : réseau de données, secret en lecture seule, rôle migrate" \
  calls_has "--network amg-staging_data --user 65532:65532"
check "migrations : secret monté en lecture seule" calls_has ':/run/secrets/pg_migrator_password:ro'
check "migrations : dans la slice, sans swap, label du rôle" \
  calls_has '--cgroup-parent amg-staging.slice --memory 192m --memory-swap 192m'
check "bascule de l'API après les migrations" calls_has '--scale api=2 api'
check "ancienne réplique drainée par la sonde" calls_has 'healthcheck.js drain'
check "digest de l'API écrit dans amg.env" test "$(api_digest)" = "$API_D"
check "historique de l'API avec le digest des migrations" \
  grep -q "$API_D 0123456789abcdef0123456789abcdef01234567 migrations=$MIG_D" "$CASE_DIR/amg/staging/releases-api.log"

run_deploy migration-en-echec STUB_MIGRATE_RC=1
check "migrations en échec : déploiement en échec" test "$CASE_RC" != 0
check "migrations en échec : fenêtre refermée puis roles.sql rejoué" \
  test "$(sql_order)" = 'psql < fichier amg_migrator LOGIN docker run amg_migrator NOLOGIN psql < fichier '
refute "migrations en échec : aucune bascule" calls_has '--scale api=2'
check "migrations en échec : amg.env jamais modifié" test "$(api_digest)" = "$ZERO"
check "migrations en échec : aucun fichier temporaire d'amg.env" no_env_temp
check "migrations en échec : sortie SSH réduite au statut" ssh_is_status_only

run_deploy login-deja-ouvert STUB_LOGIN=t
check "LOGIN déjà ouvert : refus, code 7" test "$CASE_RC" = 7
check "LOGIN déjà ouvert : INCIDENT journalisé" grep -q 'INCIDENT : amg_migrator a déjà LOGIN' "$LOG"
check "LOGIN déjà ouvert : statut SSH explicite" grep -q 'REFUS (code 7), fenêtre de migration déjà ouverte' "$CASE_DIR/ssh.log"
refute "LOGIN déjà ouvert : aucune ouverture" sql_has 'ALTER ROLE amg_migrator LOGIN'
refute "LOGIN déjà ouvert : aucune migration ni bascule" calls_has 'run '

run_deploy session-active STUB_SESSIONS=1
check "session d'amg_migrator active : refus, code 7" test "$CASE_RC" = 7
refute "session active : aucune ouverture" sql_has 'ALTER ROLE amg_migrator LOGIN'

run_deploy journal-avant STUB_VIOLATION_1='déclencheur désactivé'
check "journal non conforme avant : refus" test "$CASE_RC" != 0
refute "journal non conforme avant : aucune ouverture de LOGIN" sql_has 'amg_migrator LOGIN'
refute "journal non conforme avant : aucune migration" calls_has 'run '

run_deploy journal-apres-rejeu STUB_VIOLATION_2='écart après rejeu'
check "journal non conforme après le rejeu (avant la fenêtre) : refus" test "$CASE_RC" != 0
refute "journal non conforme après le rejeu : aucune ouverture" sql_has 'ALTER ROLE amg_migrator LOGIN'

run_deploy journal-avant-rejeu STUB_VIOLATION_1='écart initial'
check "écart initial journalisé, pas réparé en silence par le rejeu" grep -q 'écart initial' "$LOG"
refute "écart initial : aucun rejeu de roles.sql" sql_has 'psql < fichier'

run_deploy cliquet-non-pose STUB_VIOLATION_3='cliquet du rôle du journal non posé (rejouer roles.sql)'
check "état stabilisé non atteint après la fenêtre : échec" test "$CASE_RC" != 0
check "état stabilisé non atteint : écart journalisé" grep -q 'cliquet du rôle du journal non posé' "$LOG"
refute "état stabilisé non atteint : aucune bascule" calls_has '--scale api=2'
check "état stabilisé non atteint : amg.env inchangé" test "$(api_digest)" = "$ZERO"
run_deploy partiel-avant STUB_VIOLATION_1="rôle du journal partiellement appliqué : amg_app écrit encore le journal"
check "rôle du journal partiellement appliqué avant la fenêtre : refus" test "$CASE_RC" != 0
refute "rôle du journal partiellement appliqué : aucune ouverture de LOGIN" sql_has 'amg_migrator LOGIN'

run_deploy journal-apres STUB_VIOLATION_3='droits modifiés'
check "journal non conforme après : échec" test "$CASE_RC" != 0
check "journal non conforme après : écart dans le journal du serveur" grep -q 'droits modifiés' "$LOG"
refute "journal non conforme après : écart absent de la sortie SSH" grep -q 'droits modifiés' "$CASE_DIR/ssh.log"
check "journal non conforme après : fenêtre refermée" sql_has 'amg_migrator NOLOGIN'
refute "journal non conforme après : aucune bascule" calls_has '--scale api=2'

run_deploy roles-different STUB_ROLES_SHA="$(printf 'f%.0s' {1..64})"
check "roles.sql différent de l'image : refus" test "$CASE_RC" != 0
refute "roles.sql différent : aucune ouverture de LOGIN" sql_has 'amg_migrator LOGIN'

run_deploy rejeu-en-echec STUB_PSQL_FAIL=roles.sql
check "rejeu de roles.sql en échec (avant la fenêtre) : refus" test "$CASE_RC" != 0
refute "rejeu de roles.sql en échec : aucune ouverture de LOGIN" sql_has 'amg_migrator LOGIN'
refute "rejeu de roles.sql en échec : aucune migration" calls_has 'run '

run_deploy fermeture-en-echec STUB_PSQL_FAIL=NOLOGIN
check "fermeture impossible : échec" test "$CASE_RC" != 0
check "fermeture impossible : cinq nouveaux essais à la sortie" \
  test "$(grep -c 'amg_migrator NOLOGIN' "$CASE_DIR/state/sql.log")" = 6
check "fermeture impossible : incident journalisé" grep -q 'INCIDENT : fenêtre de migration restée OUVERTE' "$LOG"
refute "fermeture impossible : aucune bascule" calls_has '--scale api=2'

run_deploy interruption STUB_MIGRATE_KILL=1
check "interruption pendant les migrations : sortie en échec" test "$CASE_RC" != 0
check "interruption : fenêtre refermée par le piège EXIT" sql_has 'amg_migrator NOLOGIN'
refute "interruption : aucune bascule" calls_has '--scale api=2'

run_deploy double-signal STUB_MIGRATE_KILL=1 STUB_NOLOGIN_SIGNAL=1
check "second signal pendant la fermeture : nouvel essai malgré le signal" \
  test "$(grep -c 'amg_migrator NOLOGIN' "$CASE_DIR/state/sql.log")" -ge 2
check "second signal : fenêtre finalement refermée" grep -q 'fenêtre de migration refermée (sortie' "$LOG"
refute "second signal : aucun INCIDENT" grep -q 'INCIDENT' "$LOG"

run_deploy mauvaise-image STUB_RUNNING_IMAGE="ghcr.io/proprietaire/amg-api@$ZERO"
check "réplique sur une autre image que la cible : échec" test "$CASE_RC" != 0
check "réplique sur une autre image : retirée" calls_has "rm -f $NEW_ID"
check "réplique sur une autre image : amg.env inchangé" test "$(api_digest)" = "$ZERO"
refute "réplique sur une autre image : ancienne réplique jamais arrêtée" calls_has "stop --time 10 $OLD_ID"

run_deploy kill-fin-de-bascule STUB_STOP_SIGNAL=KILL
check "arrêt brutal en fin de bascule : amg.env déjà sur la cible" test "$(api_digest)" = "$API_D"
check "arrêt brutal en fin de bascule : historique déjà sur la cible" grep -q "$API_D" "$CASE_DIR/amg/staging/releases-api.log"

run_deploy term-fin-de-bascule STUB_STOP_SIGNAL=TERM
check "SIGTERM en fin de bascule ignoré : ancienne réplique retirée" calls_has "rm $OLD_ID"
check "SIGTERM en fin de bascule : déploiement réussi" test "$CASE_RC" = 0

check "proxy de confiance comparé au sous-réseau du réseau d'entrée" calls_has 'network inspect'
run_deploy proxy-different STUB_EDGE_SUBNET=203.0.113.0/24
check "TRUSTED_PROXY différent du sous-réseau d'entrée : refus" test "$CASE_RC" != 0
check "TRUSTED_PROXY différent : raison journalisée" grep -q 'REFUS : TRUSTED_PROXY=198.51.100.0/24' "$LOG"
refute "TRUSTED_PROXY différent : aucun téléchargement" calls_has ' pull '
refute "TRUSTED_PROXY différent : aucune fenêtre" sql_has 'LOGIN'
run_deploy proxy-reseau-illisible STUB_EDGE_SUBNET=
check "sous-réseau d'entrée illisible : refus" test "$CASE_RC" != 0
refute "sous-réseau d'entrée illisible : aucune fenêtre" sql_has 'LOGIN'

run_deploy pull-en-echec STUB_PULL_RC=1
check "image de l'API introuvable : échec" test "$CASE_RC" != 0
refute "image de l'API introuvable : aucune fenêtre" sql_has 'LOGIN'

# --- watch.sh : LOGIN d'amg_migrator hors fenêtre ---------------------------------------------
WSTUB=$T/wstub
mkdir -p "$WSTUB"
cat >"$WSTUB/docker" <<'EOF'
#!/usr/bin/env bash
# Double de docker pour watch.sh : un environnement de préproduction avec un seul postgres sain.
case "$1" in
  info) case "$*" in *DockerRootDir*) echo /var/lib/docker ;; *) echo 'systemd 2' ;; esac ;;
  ps)
    case "$*" in
      *service=postgres*) echo "$STUB_PG" ;;
      *service=api*) echo "$STUB_API_ID" ;;
      *service=redis*health=starting*) [ -z "${STUB_REDIS_STARTING:-}" ] || echo "$STUB_REDIS" ;;
      *service=redis*) [ -z "${STUB_REDIS:-}" ] || echo "$STUB_REDIS" ;;
    esac
    ;;
  network) [ "$2" = inspect ] && case "$*" in *Internal*) echo true ;; *IPAM*) echo "${STUB_EDGE_SUBNET-198.51.100.0/24}" ;; esac ;;
  compose) printf '%s\n' ${STUB_SERVICES:-postgres api} ;;
  inspect)
    case "$*" in
      *State.Status*) echo 'running healthy 0 false' ;;
      *Config.Image*) echo "$STUB_RUNNING" ;;
    esac
    ;;
  exec)
    case "$*" in
      *rolcanlogin*) echo "${STUB_LOGIN:-f}" ;;
      *to_regprocedure*) echo "${STUB_GUARDS:-t t}" ;;
      *'select amg_guard.security_events_settled_violation()'*) echo "${STUB_JOURNAL:-}" ;;
      *n_tup_ins*)
        [ "${STUB_VOLUME:-}" != erreur ] || exit 1
        [ -z "${STUB_VOLUME:-}" ] || echo "$STUB_VOLUME"
        ;;
      *redis-cli*)
        # Arguments et entrée standard gardés pour vérifier par où passe le mot de passe.
        printf '%s\n' "$*" >"$STUB_REDIS_CALL.args"
        cat >"$STUB_REDIS_CALL.stdin"
        [ "${STUB_REDIS_INFO:-}" != erreur ] || exit 1
        printf '%b' "${STUB_REDIS_INFO:-}"
        ;;
    esac
    ;;
esac
exit 0
EOF
printf '#!/usr/bin/env bash\ncat >/dev/null\nexit 0\n' >"$WSTUB/curl"
chmod +x "$WSTUB/docker" "$WSTUB/curl"
run_watch() { # $1 1 pour tenir le verrou de l'environnement (fenêtre en cours), puis variables du double
  local w=$T/watch hold=$1 locker=''
  shift
  rm -rf "$w"
  mkdir -p "$w/amg/secrets" "$w/amg/logs" "$w/amg/staging/compose" "$w/cg"
  [ -z "${JOURNAL_SAMPLES:-}" ] || printf '%b' "$JOURNAL_SAMPLES" >"$w/amg/logs/.watch-journal-staging"
  if [ -n "${REDIS_WATCH_PW+x}" ]; then
    mkdir -p "$w/amg/staging/secrets"
    printf '%s' "$REDIS_WATCH_PW" >"$w/amg/staging/secrets/redis_watch_password"
  fi
  printf 'HC_WATCH_URL=https://hc.invalid/x\nTRAEFIK_CONTAINER=traefik\n' >"$w/amg/secrets/watch.env"
  printf 'AMG_PROJECT=amg-staging\nAMG_ENV=staging\nAMG_EDGE_NETWORK=amg_edge_staging\nTRUSTED_PROXY=198.51.100.0/24\nAPI_IMAGE=ghcr.io/p/amg-api\nAPI_DIGEST=%s\n' \
    "$API_D" >"$w/amg/staging/amg.env"
  if [ "$hold" = 1 ]; then
    # Le processus qui tient le verrou devient `sleep` (exec) : le tuer libère le verrou, et il ne
    # garde ouverte aucune sortie du script.
    (
      exec 9>"$w/amg/staging/.deploy.lock"
      /usr/bin/flock 9
      exec /bin/sleep 30
    ) </dev/null >/dev/null 2>&1 &
    locker=$!
    for _ in $(seq 50); do /usr/bin/flock -n "$w/amg/staging/.deploy.lock" true || break; /bin/sleep 0.1; done
  fi
  env -i PATH="$WSTUB:$STUB/bin:/usr/bin:/bin" HOME="$T" AMG_ROOT="$w/amg" AMG_CGROUP_ROOT="$w/cg" \
    STUB_PG="$PG_ID" STUB_API_ID="$NEW_ID" STUB_RUNNING="ghcr.io/p/amg-api@$API_D" "$@" bash "$BIN/watch.sh" >"$w/out.log" 2>&1
  if [ -n "$locker" ]; then kill "$locker" 2>/dev/null; wait "$locker" 2>/dev/null; fi
  WATCH_OUT=$w/out.log
}
run_watch 0 STUB_LOGIN=t
check "watch : LOGIN d'amg_migrator hors fenêtre signalé" grep -q 'amg_migrator a LOGIN hors de toute fenêtre' "$WATCH_OUT"
run_watch 0 STUB_LOGIN=f
refute "watch : aucun signalement si NOLOGIN" grep -q 'amg_migrator a LOGIN' "$WATCH_OUT"
refute "watch : image de l'API conforme à amg.env, aucun signalement" grep -q 'amg.env annonce' "$WATCH_OUT"
run_watch 1 STUB_LOGIN=t
refute "watch : aucun signalement pendant une fenêtre (verrou tenu)" grep -q 'amg_migrator a LOGIN' "$WATCH_OUT"
run_watch 0 STUB_RUNNING="ghcr.io/p/amg-api@$ZERO"
check "watch : API en marche sur un autre digest que amg.env signalée" grep -q 'amg.env annonce' "$WATCH_OUT"
refute "watch : TRUSTED_PROXY égal au sous-réseau d'entrée, aucun signalement" grep -q 'TRUSTED_PROXY' "$WATCH_OUT"
run_watch 0 STUB_EDGE_SUBNET=203.0.113.0/24
check "watch : TRUSTED_PROXY différent du sous-réseau d'entrée signalé" grep -q "TRUSTED_PROXY « 198.51.100.0/24 » n'est pas le sous-réseau" "$WATCH_OUT"
run_watch 0
check "watch : journal conforme, aucun signalement" bash -c "! grep -qE 'JOURNAL|journal' '$WATCH_OUT'"
run_watch 0 STUB_JOURNAL='rôle du journal partiellement appliqué : amg_app écrit encore le journal'
check "watch : état stabilisé du journal non atteint signalé" grep -q 'JOURNAL DE SÉCURITÉ NON CONFORME : rôle du journal partiellement appliqué' "$WATCH_OUT"
run_watch 0 STUB_GUARDS='t f'
check "watch : fonction de l'état stabilisé absente (ancien roles.sql) signalée" grep -q "contrôle de l'état stabilisé du journal absent" "$WATCH_OUT"
run_watch 0 STUB_GUARDS='f f'
check "watch : aucune garde avec l'API activée signalée" grep -q 'garde du journal de sécurité absente' "$WATCH_OUT"

# --- watch.sh : volume du journal de sécurité (ADR-0024, section 9) -------------------------------
NOW=$(date +%s)
JOURNAL_STATE_FILE=$T/watch/amg/logs/.watch-journal-staging
volume() { # $1 relevés du fichier d'état, $2 réponse de la base ; variables suivantes : double
  JOURNAL_SAMPLES=$1
  run_watch 0 STUB_VOLUME="$2"
  JOURNAL_SAMPLES=''
}
quiet() { ! grep -qE 'événements de sécurité écrits|volume du journal|journal de sécurité de' "$WATCH_OUT"; }
state_is() { [ "$(awk '{ print $2, $3 }' "$JOURNAL_STATE_FILE" | tr '\n' '|')" = "$1" ]; }
volume '' '5-9 9000 1000'
check "watch : premier relevé du journal, sans alerte" quiet
check "watch : premier relevé du journal enregistré" state_is '5-9 9000|'
volume "$((NOW - 7200)) 5-9 1000\n" '5-9 3000 1000'
check "watch : 2 000 insertions en 24 h admises" quiet
check "watch : relevé horaire ajouté" state_is '5-9 1000|5-9 3000|'
volume "$((NOW - 7200)) 5-9 1000\n" '5-9 3001 1000'
check "watch : plus de 2 000 insertions en 24 h signalées" grep -q '2001 événements de sécurité écrits en 24 h' "$WATCH_OUT"
volume "$((NOW - 600)) 5-9 1000\n" '5-9 1100 1000'
check "watch : un relevé par heure au plus" state_is '5-9 1000|'
volume "$((NOW - 90000)) 5-9 100\n$((NOW - 87000)) 5-9 2500\n$((NOW - 40000)) 5-9 3000\n" '5-9 4400 1000'
check "watch : insertions de plus de 24 h oubliées" quiet
check "watch : relevés trop anciens retirés" state_is '5-9 2500|5-9 3000|5-9 4400|'
volume "$((NOW - 7200)) 5-9 90000\n" '5-9 50 1000'
check "watch : compteur réinitialisé, sans fausse alerte" quiet
check "watch : compteur réinitialisé, nouvelle base" state_is '5-9 50|'
volume "$((NOW - 7200)) 5-9 50\n" '5-9 2100 1000'
check "watch : alerte rétablie après une réinitialisation" grep -q '2050 événements de sécurité écrits' "$WATCH_OUT"
volume "$((NOW - 7200)) 5-9 100\n" '6-9 90000 1000'
check "watch : base restaurée, sans fausse alerte" quiet
check "watch : base restaurée, nouvelle base" state_is '6-9 90000|'
volume 'illisible\n-1 x y\n' '5-9 9000 1000'
check "watch : fichier d'état illisible, repris à neuf" state_is '5-9 9000|'
volume '' "5-9 10 $((512 * 1024 * 1024))"
check "watch : journal de 512 Mio admis" quiet
volume '' "5-9 10 $((513 * 1024 * 1024))"
check "watch : journal au-delà de 512 Mio signalé" grep -q 'journal de sécurité de 513 Mio' "$WATCH_OUT"
volume '' 'erreur'
check "watch : volume illisible signalé" grep -q 'volume du journal de sécurité illisible' "$WATCH_OUT"
volume '' ''
check "watch : base sans journal, aucun signalement" quiet

# --- watch.sh : mémoire de Redis (ADR-0024, section 4) --------------------------------------------
# Mot de passe factice, propre à ces tests.
REDIS_TEST_PW='test-only/redis+watch='
REDIS_CALL=$T/redis-call
redis_watch() { # $1 réponse d'INFO (%b) ; variables suivantes : double
  local info=$1
  shift
  rm -f "$REDIS_CALL".*
  run_watch 0 STUB_REDIS=redis0000001 STUB_REDIS_CALL="$REDIS_CALL" STUB_REDIS_INFO="$info" "$@"
}
memory_info() { printf '# Memory\\r\\nused_memory:%s\\r\\nused_memory_human:x\\r\\nused_memory_peak:99999999\\r\\nmaxmemory:%s\\r\\nmaxmemory_human:x\\r\\nmaxmemory_policy:noeviction\\r\\n' "$1" "$2"; }
redis_quiet() { ! grep -qi 'redis' "$WATCH_OUT"; }
redis_unreadable() { grep -q 'staging : mémoire de Redis illisible' "$WATCH_OUT"; }
REDIS_WATCH_PW=$REDIS_TEST_PW
redis_watch "$(memory_info 1000 10000)"
check "watch : Redis sous le seuil, aucun signalement" redis_quiet
check "watch : INFO demandé sous amg_watch" grep -q -- '--user amg_watch info memory' "$REDIS_CALL.args"
check "watch : mot de passe Redis transmis par l'entrée standard" test "$(cat "$REDIS_CALL.stdin")" = "$REDIS_TEST_PW"
refute "watch : mot de passe Redis absent des arguments de docker" grep -qF -- "$REDIS_TEST_PW" "$REDIS_CALL.args"
redis_watch "$(memory_info 7000 10000)"
check "watch : Redis à 70 % exactement admis" redis_quiet
redis_watch "$(memory_info 7001 10000)"
check "watch : Redis juste au-dessus de 70 % signalé" grep -q 'staging : Redis utilise' "$WATCH_OUT"
redis_watch "$(memory_info $((40 * 1024 * 1024)) $((48 * 1024 * 1024)))"
check "watch : Redis au-dessus du seuil signalé avec ses valeurs" grep -q 'staging : Redis utilise 40 Mio sur 48 Mio (seuil 70 %' "$WATCH_OUT"
refute "watch : mot de passe Redis absent du journal" grep -qF -- "$REDIS_TEST_PW" "$WATCH_OUT"
redis_watch erreur
check "watch : Redis injoignable signalé" redis_unreadable
redis_watch 'AUTH failed: WRONGPASS invalid username-password pair\nNOAUTH Authentication required.\n'
check "watch : authentification Redis refusée signalée" redis_unreadable
refute "watch : mot de passe Redis absent du journal en cas d'échec" grep -qF -- "$REDIS_TEST_PW" "$WATCH_OUT"
redis_watch ''
check "watch : réponse vide de Redis signalée" redis_unreadable
redis_watch 'used_memory:1000\r\n'
check "watch : maxmemory absent de la réponse signalé" redis_unreadable
redis_watch "$(memory_info 1000 0)"
check "watch : maxmemory nul signalé" grep -q 'staging : Redis sans maxmemory' "$WATCH_OUT"
redis_watch erreur STUB_REDIS_STARTING=1
check "watch : Redis en cours de démarrage, aucune fausse alerte" redis_quiet
REDIS_WATCH_PW=''
redis_watch "$(memory_info 1000 10000)"
check "watch : secret Redis vide signalé" grep -q 'mémoire de Redis non surveillée : .*redis_watch_password absent' "$WATCH_OUT"
unset REDIS_WATCH_PW
redis_watch "$(memory_info 1000 10000)"
check "watch : secret Redis absent signalé" grep -q 'mémoire de Redis non surveillée : .*redis_watch_password absent' "$WATCH_OUT"
refute "watch : secret Redis absent, Redis non interrogé" test -e "$REDIS_CALL.args"
redis_watch "$(memory_info 1000 10000)" STUB_SERVICES=postgres
check "watch : secret Redis absent sans API, simple note" grep -q 'non surveillée (.*API non activée)' "$WATCH_OUT"
refute "watch : secret Redis absent sans API, aucune alerte" grep -q 'mémoire de Redis non surveillée :' "$WATCH_OUT"

# --- Empreinte du journal par mois civil (amg-common.sh, restore-test.sh) ------------------------
fingerprint_sql() { bash -c 'source "$1"; shift; amg_journal_fingerprint_sql "$@"' bash "$BIN/amg-common.sh" "$@" 2>/dev/null; }
check "empreinte du journal : regroupée par mois civil en UTC" \
  grep -qF "date_trunc('month', e.occurred_at, 'UTC')" <<<"$(fingerprint_sql)"
check "empreinte du journal : délai allongé dans la session seulement" \
  grep -qx "SET statement_timeout = '30min';" <<<"$(fingerprint_sql)"
check "empreinte du journal : bornée au dernier identifiant donné" \
  grep -qF "e.id <= '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b'::uuid" <<<"$(fingerprint_sql 0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b)"
refute "empreinte du journal : identifiant mal formé refusé" fingerprint_sql "x' or true --"
check "restore-test : empreinte par mois civil, lue sur l'entrée de psql" \
  grep -qF 'amg_journal_fingerprint_sql | as_role "$fingerprint_role" "$NEW_DB" -q' "$BIN/restore-test.sh"
refute "restore-test : plus d'empreinte en une seule chaîne" grep -q 'string_agg(pg_catalog.format' "$BIN/restore-test.sh"

# --- restore-gate.sh : fenêtre déjà ouverte refusée avant toute écriture -------------------------
# Une copie du script par cas, sa racine (/opt/amg) et son PATH (fixé à /usr/bin:/bin) redirigés
# vers le dossier du cas : le double de docker passe devant le vrai. Substitutions vérifiées.
GSTUB=$T/gstub
mkdir -p "$GSTUB"
cat >"$GSTUB/docker" <<'EOF'
#!/usr/bin/env bash
# Double de docker pour restore-gate.sh : un postgres de production sain, ni API ni worker.
S=$STUB_STATE
printf '%s\n' "$*" >>"$S/calls.log"
case "$1" in
  ps) case "$*" in *service=postgres*) echo "$STUB_PG" ;; esac ;;
  inspect) echo healthy ;;
  exec)
    shift
    while [ "$#" -gt 0 ]; do case "$1" in -i) shift ;; -e) shift 2 ;; *) break ;; esac; done
    shift # conteneur
    case "$1" in
      psql) ;;
      pg_restore) cat >/dev/null; exit "${STUB_RESTORE_RC:-0}" ;;
      *) cat >/dev/null; exit 0 ;;
    esac
    sqls=()
    while [ "$#" -gt 0 ]; do
      if [ "$1" = -c ]; then sqls+=("$2"); shift 2; else shift; fi
    done
    if [ "${#sqls[@]}" -eq 0 ]; then
      cat >/dev/null
      echo 'psql < fichier' >>"$S/sql.log"
      exit 0
    fi
    for q in "${sqls[@]}"; do
      printf '%s\n' "$q" >>"$S/sql.log"
      case "$q" in
        *rolcanlogin*) echo "${STUB_LOGIN-f}" ;;
        *pg_roles*amg_journal*) echo 1 ;;
        *pg_terminate_backend*) echo 0 ;;
        *pg_stat_activity*) echo "${STUB_SESSIONS:-0}" ;;
        *"to_regclass('amg_guard.journal_sealed')"*) echo f ;;
        *'select amg_guard.security_events_settled_violation()'*) echo "${STUB_VIOLATION:-}" ;;
      esac
    done
    ;;
esac
exit 0
EOF
# Vrai sleep (le double de $STUB/bin rend la main aussitôt) : l'empreinte du flux est écrite par un
# processus en arrière-plan, que le script attend quelques secondes au plus.
printf '#!/usr/bin/env bash\nexec /bin/sleep "$@"\n' >"$GSTUB/sleep"
chmod +x "$GSTUB/docker" "$GSTUB/sleep"
SNAP=0123abcd
run_gate() { # $1 nom du cas (unique), puis variables du double ; flux « pg_dump » factice en entrée
  local g=$T/gate-$1 root
  shift
  root=$g/root
  mkdir -p "$g/bin" "$root/prod/compose" "$root/prod/restore" "$root/backups/prod" "$root/logs"
  cp "$BIN/amg-common.sh" "$g/bin/"
  sed -e "s|^AMG_ROOT=/opt/amg\$|AMG_ROOT=$root|" \
    -e "s|^export PATH=/usr/bin:/bin |export PATH=$GSTUB:$STUB/bin:/usr/bin:/bin |" \
    "$BIN/restore-gate.sh" >"$g/bin/restore-gate.sh"
  GATE_COPY_OK=0
  grep -qx "AMG_ROOT=$root" "$g/bin/restore-gate.sh" && grep -q "^export PATH=$GSTUB:" "$g/bin/restore-gate.sh" \
    && GATE_COPY_OK=1
  echo '-- roles' >"$root/prod/compose/roles.sql"
  echo dump >"$root/backups/prod/amg-prod.dump.age"
  printf '1; 0 0 TABLE public t amg_migrator\n' >"$root/prod/restore/$SNAP.list"
  printf 'flux-factice\n' | sha256sum | cut -d' ' -f1 >"$root/prod/restore/$SNAP.sha256"
  printf 'flux-factice\n' | env -i PATH=/usr/bin:/bin HOME="$T" STUB_STATE="$g" STUB_PG="$PG_ID" \
    SSH_ORIGINAL_COMMAND="restore $SNAP RESTAURER-amg-prod-$SNAP" "$@" \
    bash "$g/bin/restore-gate.sh" >"$g/out.log" 2>&1
  GATE_RC=$?
  GATE_SQL=$g/sql.log
  GATE_LOG=$root/logs/restore.log
}
gate_sql_has() { grep -sqF -- "$1" "$GATE_SQL"; }
run_gate login-deja-ouvert STUB_LOGIN=t
check "restore-gate : copie de test redirigée (racine et PATH)" test "$GATE_COPY_OK" = 1
check "restore-gate : LOGIN déjà ouvert, refus code 7" test "$GATE_RC" = 7
check "restore-gate : LOGIN déjà ouvert, INCIDENT journalisé" grep -q 'INCIDENT : amg_migrator a déjà LOGIN' "$GATE_LOG"
refute "restore-gate : LOGIN déjà ouvert, aucune base amg_restore créée ni supprimée" gate_sql_has 'DATABASE'
refute "restore-gate : LOGIN déjà ouvert, roles.sql non joué" gate_sql_has 'psql < fichier'
refute "restore-gate : LOGIN déjà ouvert, aucune ouverture ni fermeture de fenêtre" gate_sql_has 'ALTER ROLE'
run_gate session-active STUB_SESSIONS=1
check "restore-gate : session d'amg_migrator active, refus code 7" test "$GATE_RC" = 7
refute "restore-gate : session active, aucune base amg_restore créée ni supprimée" gate_sql_has 'DATABASE'
refute "restore-gate : session active, aucune ouverture ni fermeture de fenêtre" gate_sql_has 'ALTER ROLE'
run_gate lecture-illisible STUB_LOGIN=
check "restore-gate : attribut LOGIN illisible, refus code 7" test "$GATE_RC" = 7
refute "restore-gate : attribut LOGIN illisible, aucune base créée" gate_sql_has 'CREATE DATABASE'
# Contre-épreuves, fenêtre fermée : la restauration avance (le double ne refuse pas tout).
run_gate echec-pg-restore STUB_RESTORE_RC=1
check "restore-gate : échec de pg_restore, code 3" test "$GATE_RC" = 3
check "restore-gate : échec de pg_restore, fenêtre ouverte puis refermée" \
  bash -c "grep -q 'ALTER ROLE amg_migrator LOGIN' '$GATE_SQL' && grep -q 'ALTER ROLE amg_migrator NOLOGIN' '$GATE_SQL'"
check "restore-gate : échec de pg_restore, amg_restore supprimée" gate_sql_has 'DROP DATABASE IF EXISTS amg_restore WITH (FORCE)'
run_gate succes
check "restore-gate : restauration réussie" test "$GATE_RC" = 0
check "restore-gate : fenêtre contrôlée avant la création de la base neuve" \
  awk '/rolcanlogin/ && !l { l = NR } /CREATE DATABASE amg_restore/ && !c { c = NR } END { exit !(l && c && l < c) }' "$GATE_SQL"
check "restore-gate : ancienne base fermée à amg_app et amg_migrator" gate_sql_has 'FROM PUBLIC, amg_app, amg_migrator'

# --- restore-test : droits d'amg_app sur le journal, trois états (ADR-0024, section 10) ----------
(
  # shellcheck source=deploy/bin/amg-common.sh
  source "$BIN/amg-common.sh"
  rights() { amg_app_journal_rights_ok "$@" >/dev/null; }
  check "droits du journal : avant le rôle du journal, SELECT et INSERT" rights f f 'INSERT,SELECT'
  refute "droits du journal : avant le rôle du journal, SELECT seul refusé" rights f f 'SELECT'
  check "droits du journal : après le rôle du journal, SELECT seul" rights t f 'SELECT'
  refute "droits du journal : après le rôle du journal, INSERT refusé" rights t f 'INSERT,SELECT'
  refute "droits du journal : après le rôle du journal, aucun droit refusé" rights t f ''
  check "droits du journal : après le retrait de la lecture, aucun droit" rights t t ''
  refute "droits du journal : après le retrait de la lecture, SELECT refusé" rights t t 'SELECT'
  refute "droits du journal : après le retrait de la lecture, UPDATE refusé" rights t t 'UPDATE'
  refute "droits du journal : lecture retirée sans rôle du journal refusée" rights f t ''
  check "restore-test : contrôle des trois états branché" \
    grep -qF 'amg_app_journal_rights_ok "$journal_role_expected" "$journal_read_revoked"' "$BIN/restore-test.sh"
  check "restore-test : empreinte sous amg_journal après le rôle du journal" \
    grep -qF '[ "$journal_role_expected" = t ] && fingerprint_role=amg_journal' "$BIN/restore-test.sh"
  echo "$passed" >>"$T/passed"
  exit "$failures"
) || failures=$((failures + $?))
check "restore-gate : ancienne base fermée à amg_journal" grep -qE 'ON DATABASE amg_avant_[0-9]{12} FROM amg_journal$' "$GATE_SQL"
check "restore-gate : journal restauré vérifié par la fonction de l'état stabilisé" gate_sql_has 'select amg_guard.security_events_settled_violation()'
run_gate etat-non-stabilise STUB_VIOLATION='cliquet du rôle du journal non posé (rejouer roles.sql)'
check "restore-gate : état stabilisé non atteint, refus" test "$GATE_RC" = 3
check "restore-gate : état stabilisé non atteint, écart journalisé" grep -q 'journal restauré non conforme : cliquet' "$GATE_LOG"
refute "restore-gate : état stabilisé non atteint, aucune bascule" gate_sql_has 'RENAME TO'
check "restore-gate : état stabilisé non atteint, amg_restore supprimée" gate_sql_has 'DROP DATABASE IF EXISTS amg_restore WITH (FORCE)'

# --- Redis : utilisateur ACL de l'API identique en CI et dans le modèle du serveur ---------------
REDIS_CONF=$ROOT/deploy/env/redis.conf.example
conf_cmds=$(grep -E '^user amg_api ' "$REDIS_CONF" | tr ' ' '\n' | grep -E '^[+]' | sort | tr '\n' ' ')
ci_cmds=$(sed -n '/^readonly API_REDIS_COMMANDS=(/,/^)/p' "$ROOT/.github/scripts/redis-acl-ci.sh" \
  | tr ' ' '\n' | grep -E '^[+]' | sort | tr '\n' ' ')
check "redis.conf : commandes de amg_api identiques à redis-acl-ci.sh" test -n "$ci_cmds" -a "$conf_cmds" = "$ci_cmds"
check "redis.conf : amg_api limité au préfixe de son environnement, sans canal" \
  grep -qE '^user amg_api reset on #<EMPREINTE_SHA256> resetkeys ~amg:<ENV>:[*] resetchannels -@all [+]' "$REDIS_CONF"
check "redis.conf : utilisateur default désactivé" grep -qx 'user default off' "$REDIS_CONF"
check "redis.conf : sans éviction" grep -qx 'maxmemory-policy noeviction' "$REDIS_CONF"
refute "redis.conf : ni requirepass ni aclfile" grep -qE '^(requirepass|aclfile)' "$REDIS_CONF"
refute "redis.conf : utilisateur de sonde de la CI absent" \
  grep -qE "amg_ci_probe|[+]memory|[+]scan" "$REDIS_CONF"
check "redis.conf : amg_watch limité à INFO, sans clé ni canal, avec sa propre empreinte" \
  grep -qxF 'user amg_watch reset on #<EMPREINTE_SHA256_SURVEILLANCE> resetkeys resetchannels -@all +info' "$REDIS_CONF"
check "redis.conf : utilisateurs default, amg_api et amg_watch seulement" \
  test "$(sed -n 's/^user \([^ ]*\).*/\1/p' "$REDIS_CONF" | tr '\n' ' ')" = 'default amg_api amg_watch '

while read -r n; do passed=$((passed + n)); done <"$T/passed"
printf 'tests des scripts du serveur : %d réussis, %d en échec\n' "$passed" "$failures"
[ "$failures" = 0 ]
