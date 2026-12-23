#!/usr/bin/env bash
# Surveillance des conteneurs AMG (et d'eux seuls).
# cron (compte de déploiement) : */5 * * * * /opt/amg/bin/watch.sh >> /opt/amg/logs/watch.log 2>&1
#
# Contrôle, pour chaque environnement installé (prod, staging) :
#   - chaque service attendu par Compose (profils compris) a au moins un conteneur en marche, sain,
#     sans redémarrage depuis le passage précédent (plantage, manque de mémoire) ;
#   - les labels Traefik des conteneurs AMG (labels de l'image compris) sont dans une liste blanche
#     stricte (voir traefik_label_problem) : objets préfixés par le projet, routeurs HTTP sur
#     l'entrée websecure, notre émetteur, des hôtes AMG attendus, nos middlewares et notre service.
#     Seconde ligne de défense : deploy.sh refuse déjà toute image qui porte un label traefik.* ;
#   - l'image des conteneurs site et api en marche est celle de amg.env (*_IMAGE@*_DIGEST) ;
#   - si l'API est activée, TRUSTED_PROXY de amg.env est le sous-réseau du réseau d'entrée ;
#   - le journal de sécurité de la base est conforme (amg_guard.security_events_settled_violation() NULL,
#     EXPLOITATION.md §11), dès que roles.sql a été joué, et amg_migrator n'a pas LOGIN hors d'une
#     fenêtre (verrou de l'environnement libre) ;
#   - le journal de sécurité ne grossit pas anormalement : 2 000 insertions au plus en 24 h, 512 Mio
#     au plus, index compris (ADR-0024, section 9 ; statistiques et catalogues, jamais la table) ;
#   - la mémoire de Redis (used_memory) ne dépasse pas 70 % de maxmemory (ADR-0024, section 4), lue
#     par INFO sous l'utilisateur ACL amg_watch, qui n'a aucune autre commande ni aucune clé ;
#   - les adresses publiques listées répondent le code attendu (Traefik → réseau d'entrée → site) ;
#   - l'espace disque et les inodes de la racine et du dossier Docker restent sous le seuil ;
#   - les slices AMG (amg.slice : plafond commun de tout AMG, 3 800 Mio ; amg-prod.slice ;
#     amg-staging.slice : 1 Gio ; deploy/systemd/) sont chargées depuis leur fichier, avec MemoryMax
#     <= plafond et sans swap, ET le noyau applique bien ces limites (memory.max, memory.swap.max) ;
#     la mémoire non récupérable (memory.stat : anon + shmem + kernel + sock) de amg.slice et de
#     amg-staging.slice reste sous SLICE_MAX_PCT % de memory.max ; la pression mémoire (PSI, full
#     avg300) de amg.slice reste sous MEM_PRESSURE_PCT % ; aucun nouvel oom_kill dans memory.events
#     (hiérarchique : un conteneur AMG à sa propre limite compte aussi) ;
#     Docker utilise le pilote cgroup systemd en cgroup v2 ;
#   - chaque conteneur AMG (projets amg-prod, amg-staging, label org.amg.role) ET tout conteneur
#     branché sur un réseau ou un volume AMG (amg_edge_*, amg-*, amg_*) est dans la slice attendue
#     (amg-<env>.slice pour un projet, une slice AMG pour un ponctuel) et porte un label AMG. Seule
#     exception : le Traefik partagé, désigné par son nom (TRAEFIK_CONTAINER, obligatoire), et
#     seulement s'il n'est branché que sur des réseaux d'entrée amg_edge_* (jamais un volume AMG, ni
#     un réseau de données) ;
#   - un conteneur ponctuel (label org.amg.role) ne porte aucun label Traefik, et un seul tourne à
#     la fois.
# Puis signale à Healthchecks.io : succès, ou /fail avec la liste des problèmes. Healthchecks.io
# n'alerte qu'au changement d'état (pas de rafale) et alerte aussi si le signal n'arrive plus
# (serveur arrêté, cron cassé). Un environnement en cours de déploiement (verrou de deploy.sh) est
# ignoré : sa réplique en cours de drainage est volontairement « unhealthy ».
#
# Configuration : /opt/amg/secrets/watch.env (600), lue sans être exécutée :
#   HC_WATCH_URL=https://hc-ping.com/<uuid>              (obligatoire)
#   DISK_MAX_PCT=80                                       (facultatif, défaut 80)
#   SLICE_MAX_PCT=85                                      (facultatif, défaut 85)
#   MEM_PRESSURE_PCT=5                                    (facultatif, défaut 5)
#   TRAEFIK_CONTAINER=<nom>                               (obligatoire : nom du conteneur du
#                                                          Traefik partagé, docker ps --format '{{.Names}}')
#   WATCH_URLS=https://exemple.fr/healthz=200 https://staging.exemple.fr/healthz=200   (facultatif)
# Identifiants de la préproduction (basic auth) : /opt/amg/secrets/watch.netrc (600, format netrc).
# Mot de passe Redis d'amg_watch : /opt/amg/<env>/secrets/redis_watch_password (600).
set -euo pipefail

AMG_ROOT=${AMG_ROOT:-/opt/amg}
# shellcheck source=deploy/bin/amg-common.sh
source "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/amg-common.sh"
WATCH_ENV=$AMG_ROOT/secrets/watch.env
WATCH_NETRC=$AMG_ROOT/secrets/watch.netrc
RESTARTS_STATE=$AMG_ROOT/logs/.watch-restarts # « id nombre_de_redémarrages » du passage précédent
OOM_STATE=$AMG_ROOT/logs/.watch-oom           # compteur oom_kill de la slice au passage précédent
JOURNAL_STATE=$AMG_ROOT/logs/.watch-journal   # suffixe -<env> : relevés « heure identité insertions »
JOURNAL_INSERTS_MAX=2000                      # insertions dans le journal de sécurité en 24 h
JOURNAL_SIZE_MAX_MIB=512                      # taille du journal, index compris
REDIS_MAX_PCT=70                              # used_memory, en % de maxmemory
SLICE_CGROUP=$(amg_slice_cgroup "$AMG_SLICE")
ENVIRONMENTS=(prod staging)

conf() { sed -n "s/^$1=//p" "$WATCH_ENV" | tail -n 1; }
[ -r "$WATCH_ENV" ] || { echo "$(date -Is) $WATCH_ENV illisible" >&2; exit 2; }
HC_WATCH_URL=$(conf HC_WATCH_URL)
[[ "$HC_WATCH_URL" =~ ^https:// ]] || { echo "$(date -Is) HC_WATCH_URL absent ou invalide" >&2; exit 2; }
DISK_MAX_PCT=$(conf DISK_MAX_PCT)
DISK_MAX_PCT=${DISK_MAX_PCT:-80}
SLICE_MAX_PCT=$(conf SLICE_MAX_PCT)
SLICE_MAX_PCT=${SLICE_MAX_PCT:-85}
[[ "$SLICE_MAX_PCT" =~ ^[0-9]{1,2}$ ]] || SLICE_MAX_PCT=85
MEM_PRESSURE_PCT=$(conf MEM_PRESSURE_PCT)
[[ "$MEM_PRESSURE_PCT" =~ ^[0-9]{1,2}$ ]] || MEM_PRESSURE_PCT=5
TRAEFIK_CONTAINER=$(conf TRAEFIK_CONTAINER)
WATCH_URLS=$(conf WATCH_URLS)

problems=()
notes=()
problem() { problems+=("$*"); }

# Traefik partagé : désigné par son nom, sans valeur par défaut (une reconnaissance par les ports
# publiés serait contournable : n'importe quel conteneur peut publier 80 et 443 sur une autre
# adresse, ou les déclarer sans les obtenir). Absent ou invalide : alerte, et aucune exception.
if ! [[ "$TRAEFIK_CONTAINER" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$ ]]; then
  problem "TRAEFIK_CONTAINER absent ou invalide dans $WATCH_ENV : aucun conteneur hors AMG n'est admis sur les réseaux AMG (EXPLOITATION.md, 9, étape 6)"
  TRAEFIK_CONTAINER=''
fi

declare -A previous_restarts=()
current_restarts=()
if [ -r "$RESTARTS_STATE" ]; then
  while read -r id count; do
    if [ -n "$id" ]; then previous_restarts[$id]=${count:-0}; fi
  done <"$RESTARTS_STATE"
fi

# Règle de routeur (amg_traefik_rule_problems, amg-common.sh) : uniquement des Host(`…`) d'AMG
# combinés par `||`, éventuellement suivis, pour l'API seule, de `&& PathPrefix(`/api/`)`.
# La forme API n'est admise que pour le routeur <projet>-api.
check_rule() { # $1 env, $2 conteneur, $3 règle, $4 routeur, $5 projet
  local p
  while IFS= read -r p; do
    [ -n "$p" ] && problem "$1 : routeur Traefik du conteneur $2 : $p"
  done < <(amg_traefik_rule_problems "$1" "$3" "$4" "$5")
}

# Labels Traefik de chaque conteneur du projet (Config.Labels contient aussi ceux de l'image).
# Clés et valeurs sorties en chaînes Go entre guillemets (%q) : un saut de ligne dans une valeur
# ne peut pas fabriquer une fausse ligne.
# LISTE BLANCHE STRICTE : seuls les labels que compose.yaml et compose.staging.yaml savent écrire
# sont admis (p = projet, s = service Compose du conteneur, n = nom libre [a-z0-9-]) :
#   traefik.enable                                     true
#   traefik.docker.network                             le réseau d'entrée de l'environnement
#   traefik.http.routers.<p>-n.rule                    Host(`…`) d'AMG seulement, et pour l'API
#                                                      (Host(`…`) || …) && PathPrefix(`/api/`) (check_rule)
#   traefik.http.routers.<p>-n.entrypoints             websecure
#   traefik.http.routers.<p>-n.tls.certresolver        notre émetteur
#   traefik.http.routers.<p>-n.middlewares             liste de <p>-n@docker
#   traefik.http.routers.<p>-n.service                 <p>-s ou <p>-s@docker (son propre service)
#   traefik.http.services.<p>-s.loadbalancer.server.port   un numéro de port
#   traefik.http.middlewares.<p>-n.retry.{attempts,initialinterval}
#   traefik.http.middlewares.<p>-n.ratelimit.{average,period,burst}
#   traefik.http.middlewares.<p>-n.basicauth.{users,removeheader}
#   traefik.http.middlewares.<p>-n.headers.customresponseheaders.<en-tête>
# Tout le reste alerte : priority, tls.options, tls.domains, autre entrée, api@internal, service
# d'un autre conteneur, autres sous-clés de loadbalancer (servers.url, passhostheader…), autres
# types de middleware (redirectregex, forwardauth, basicauth.usersfile…), TCP, UDP, majuscules.
traefik_label_problem() { # $1 env, $2 conteneur, $3 projet, $4 service Compose, $5 réseau, $6 émetteur, $7 clé, $8 valeur
  local env_name=$1 short=$2 project=$3 service=$4 edge=$5 resolver=$6 key=$7 value=$8
  local n_re="${project}-[a-z0-9-]+" mw entry # projet : amg-prod ou amg-staging, sans métacaractère
  local -a middlewares
  # Seul le nom d'un en-tête de réponse garde sa casse (X-Robots-Tag) ; tout le reste en minuscules.
  if [[ "$key" =~ ^(traefik\.http\.middlewares\.${n_re}\.headers\.customresponseheaders\.)[A-Za-z0-9-]+$ ]]; then
    return 0
  fi
  if [ "$key" != "${key,,}" ]; then
    problem "$env_name : label Traefik en majuscules $key (conteneur $short)"
    return 0
  fi
  case "$key" in
    traefik.enable)
      [ "$value" = true ] || problem "$env_name : traefik.enable=$value (conteneur $short)"
      return 0
      ;;
    traefik.docker.network)
      [ "$value" = "$edge" ] || problem "$env_name : conteneur $short branché pour Traefik sur $value (attendu $edge)"
      return 0
      ;;
  esac
  if [[ "$key" =~ ^traefik\.http\.routers\.(${n_re})\.(rule|entrypoints|tls\.certresolver|middlewares|service)$ ]]; then
    case "${BASH_REMATCH[2]}" in
      rule) check_rule "$env_name" "$short" "$value" "${BASH_REMATCH[1]}" "$project" ;;
      entrypoints)
        [ "$value" = websecure ] || problem "$env_name : routeur du conteneur $short sur l'entrée $value"
        ;;
      tls.certresolver)
        [ "$value" = "$resolver" ] || problem "$env_name : routeur du conteneur $short avec l'émetteur $value"
        ;;
      middlewares)
        IFS=, read -r -a middlewares <<<"$value"
        [ "${#middlewares[@]}" -gt 0 ] || problem "$env_name : liste de middlewares vide (conteneur $short)"
        for mw in "${middlewares[@]}"; do
          entry=${mw//[[:space:]]/}
          [[ "$entry" =~ ^${n_re}@docker$ ]] \
            || problem "$env_name : middleware « $mw » hors de l'espace $project- ou hors @docker (conteneur $short)"
        done
        ;;
      service)
        [[ "$value" =~ ^${project}-${service}(@docker)?$ ]] \
          || problem "$env_name : routeur du conteneur $short vers le service « $value » (attendu $project-$service)"
        ;;
    esac
    return 0
  fi
  if [[ "$key" =~ ^traefik\.http\.services\.([a-z0-9-]+)\.loadbalancer\.server\.port$ ]]; then
    [ "${BASH_REMATCH[1]}" = "$project-$service" ] \
      || problem "$env_name : service Traefik « ${BASH_REMATCH[1]} » déclaré par le conteneur $short (attendu $project-$service)"
    [[ "$value" =~ ^[0-9]{1,5}$ ]] || problem "$env_name : port Traefik « $value » (conteneur $short)"
    return 0
  fi
  if [[ "$key" =~ ^traefik\.http\.middlewares\.${n_re}\.(retry\.(attempts|initialinterval)|ratelimit\.(average|period|burst)|basicauth\.(users|removeheader))$ ]]; then
    return 0
  fi
  problem "$env_name : label Traefik hors liste blanche $key (conteneur $short)"
}

check_traefik_labels() { # $1 env, $2 projet, $3 réseau d'entrée, $4 émetteur de certificats
  local env_name=$1 project=$2 edge=$3 resolver=$4 id short service key value
  local -a ids
  mapfile -t ids < <(docker ps -aq --filter "label=com.docker.compose.project=$project")
  for id in "${ids[@]}"; do
    [ -n "$id" ] || continue
    short=${id:0:12}
    service=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.service"}}' "$id" 2>/dev/null || true)
    [[ "$service" =~ ^[a-z0-9-]+$ ]] || service=''
    while IFS=$'\t' read -r key value; do
      key=${key#\"}
      key=${key%\"}
      value=${value#\"}
      value=${value%\"}
      [[ "${key,,}" == *traefik* ]] || continue
      if ! [[ "$key" =~ ^traefik\.[A-Za-z0-9._-]+$ ]]; then
        problem "$env_name : label Traefik illisible sur le conteneur $short : $key"
        continue
      fi
      if [ -z "$service" ]; then
        problem "$env_name : conteneur $short avec des labels Traefik mais sans service Compose"
        continue
      fi
      traefik_label_problem "$env_name" "$short" "$project" "$service" "$edge" "$resolver" "$key" "$value"
    done < <(docker inspect -f '{{range $k, $v := .Config.Labels}}{{printf "%q\t%q\n" $k $v}}{{end}}' "$id" 2>/dev/null || true)
  done
}

check_environment() { # $1 prod|staging
  local env_name=$1 dir=$AMG_ROOT/$1 project=amg-$1
  local -a files services ids
  [ -f "$dir/amg.env" ] || return 0 # environnement pas encore installé
  # Verrou testé puis relâché aussitôt : la surveillance ne doit jamais bloquer un déploiement.
  if ! flock -n "$(amg_env_lock "$env_name")" true; then
    notes+=("$env_name : déploiement, sauvegarde ou restauration en cours, contrôle reporté")
    return 0
  fi

  # Réseau d'entrée : doit exister, être interne et rester branché sur Traefik (s'il disparaît, ou
  # si Traefik est recréé sans son fichier d'override, le site est coupé sans qu'aucun conteneur AMG
  # ne tombe).
  local edge internal
  edge=$(sed -n 's/^AMG_EDGE_NETWORK=//p' "$dir/amg.env" | tail -n 1)
  internal=absent
  if [ -n "$edge" ] && docker network inspect "$edge" >/dev/null 2>&1; then
    internal=$(docker network inspect -f '{{.Internal}}' "$edge")
  fi
  if [ "$internal" = absent ]; then
    problem "$env_name : réseau d'entrée $edge absent (voir EXPLOITATION.md, Traefik partagé)"
  else
    [ "$internal" = true ] || problem "$env_name : réseau d'entrée $edge non interne"
    if [ -n "$TRAEFIK_CONTAINER" ]; then
      grep -qxF "$TRAEFIK_CONTAINER" < <(docker ps --filter "network=$edge" --format '{{.Names}}') \
        || problem "$env_name : le Traefik partagé ($TRAEFIK_CONTAINER) n'est plus branché sur $edge"
    fi
  fi
  check_traefik_labels "$env_name" "$project" "$edge" "$(sed -n 's/^AMG_CERTRESOLVER=//p' "$dir/amg.env" | tail -n 1)"

  files=(-f "$dir/compose/compose.yaml")
  if [ "$env_name" = staging ]; then files+=(-f "$dir/compose/compose.staging.yaml"); fi
  mapfile -t services < <(docker compose -p "$project" --env-file "$dir/amg.env" "${files[@]}" \
    config --services 2>/dev/null || true)
  if [ "${#services[@]}" -eq 0 ]; then
    problem "$env_name : configuration Compose illisible"
    return 0
  fi

  # Proxy de confiance de l'API (EXPLOITATION.md §11) : TRUSTED_PROXY doit rester le sous-réseau du
  # réseau d'entrée (réseau recréé, autre sous-réseau : l'API ne verrait plus l'adresse des clients).
  local service trusted subnets
  for service in "${services[@]}"; do
    [ "$service" = api ] && [ "$internal" != absent ] || continue
    trusted=$(sed -n 's/^TRUSTED_PROXY=//p' "$dir/amg.env" | tail -n 1)
    subnets=$(docker network inspect -f '{{range .IPAM.Config}}{{println .Subnet}}{{end}}' "$edge" 2>/dev/null || true)
    if [ -z "$trusted" ] || ! grep -qxF -- "$trusted" <<<"$subnets"; then
      problem "$env_name : TRUSTED_PROXY « $trusted » n'est pas le sous-réseau de $edge : l'API ne voit plus l'adresse réelle des clients (EXPLOITATION.md §11)"
    fi
  done

  local id state health restarts oom healthy expected running var
  for service in "${services[@]}"; do
    # Services déployés par digest : l'image en marche doit être celle de amg.env (une bascule
    # interrompue, ou une image lancée à la main, laisserait un écart que rien d'autre ne voit).
    expected=''
    case "$service" in site | api)
      var=${service^^}
      expected="$(sed -n "s/^${var}_IMAGE=//p" "$dir/amg.env" | tail -n 1)@$(sed -n "s/^${var}_DIGEST=//p" "$dir/amg.env" | tail -n 1)"
      ;;
    esac
    mapfile -t ids < <(docker ps -aq --filter "label=com.docker.compose.project=$project" \
      --filter "label=com.docker.compose.service=$service")
    healthy=0
    for id in "${ids[@]}"; do
      [ -n "$id" ] || continue
      read -r state health restarts oom < <(docker inspect -f \
        '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}} {{.RestartCount}} {{.State.OOMKilled}}' \
        "$id" 2>/dev/null || echo "absent none 0 false")
      current_restarts+=("$id $restarts")
      if [ -n "$expected" ] && [ "$state" = running ]; then
        running=$(docker inspect -f '{{.Config.Image}}' "$id" 2>/dev/null || echo illisible)
        [ "$running" = "$expected" ] \
          || problem "$env_name/$service : conteneur ${id:0:12} sur « $running », amg.env annonce « $expected » (bascule interrompue ?)"
      fi
      if [ "$restarts" -gt "${previous_restarts[$id]:-$restarts}" ]; then
        problem "$env_name/$service : a redémarré ($restarts fois au total, OOM au dernier arrêt : $oom)"
      fi
      [ "$oom" = true ] && problem "$env_name/$service : arrêté par manque de mémoire (limite atteinte)"
      [ "$state" = restarting ] && problem "$env_name/$service : redémarre en boucle"
      if [ "$state" = running ] && { [ "$health" = healthy ] || [ "$health" = none ]; }; then
        healthy=$((healthy + 1))
      elif [ "$state" = running ] && [ "$health" = starting ]; then
        notes+=("$env_name/$service : démarrage en cours")
        healthy=$((healthy + 1))
      fi
    done
    [ "$healthy" -ge 1 ] || problem "$env_name/$service : aucun conteneur en marche et sain"
  done
  check_journal "$env_name" "$project" "${services[@]}"
  check_redis_memory "$env_name" "$project" "${services[@]}"
}

# Journal de sécurité de la base (EXPLOITATION.md §11) : amg_guard.security_events_settled_violation()
# doit rendre NULL (déclencheur d'événement désactivé, journal modifié par le superutilisateur, droits
# changés, migration du rôle du journal inachevée, cliquet non posé…). Sous amg, psql -X, chemin
# épinglé, délai borné : la fonction ne lit que des catalogues. Tant que roles.sql n'a jamais été
# joué (aucune garde), seul un environnement où l'API est activée alerte ; garde présente sans la
# fonction de l'état stabilisé (roles.sql d'avant le CRM 3, lot 3) : alerte toujours.
# Lecture sous amg dans la base de l'environnement : catalogues seulement, -X, chemin épinglé, 10 s.
watch_psql() { # $1 conteneur postgres, $2 requête
  timeout 30 docker exec -e PGOPTIONS="$AMG_PG_ADMIN_OPTIONS -c statement_timeout=10000" "$1" \
    psql -X -v ON_ERROR_STOP=1 -U amg -d amg -At -c "$2" </dev/null 2>/dev/null
}

check_journal() { # $1 env, $2 projet, $3… services attendus
  local env_name=$1 project=$2 pg present violation login api=0 s
  shift 2
  for s in "$@"; do [ "$s" = api ] && api=1; done
  pg=$(docker ps -q --filter "label=com.docker.compose.project=$project" \
    --filter label=com.docker.compose.service=postgres --filter status=running | head -n 1)
  [ -n "$pg" ] || return 0 # absence de postgres déjà signalée par le contrôle des services
  # Fenêtre restée ouverte (EXPLOITATION.md §11) : amg_migrator ne peut se connecter que pendant
  # une migration ou une restauration, qui tiennent le verrou de l'environnement. Verrou libre avant
  # (check_environment) ET après la lecture : LOGIN hors de toute fenêtre, incident.
  login=$(watch_psql "$pg" "select r.rolcanlogin from pg_catalog.pg_roles r where r.rolname OPERATOR(pg_catalog.=) 'amg_migrator'") \
    || login=erreur
  if [ "$login" = t ] && flock -n "$(amg_env_lock "$env_name")" true; then
    problem "$env_name : INCIDENT : amg_migrator a LOGIN hors de toute fenêtre de migration (la refermer, EXPLOITATION.md §11)"
  fi
  check_journal_volume "$env_name" "$pg"
  present=$(watch_psql "$pg" "select pg_catalog.concat(pg_catalog.to_regprocedure('amg_guard.security_events_violation()') is not null, ' ', pg_catalog.to_regprocedure('$AMG_JOURNAL_CHECK_FUNCTION') is not null)") \
    || present=erreur
  case "$present" in
    't t') ;;
    'f f')
      [ "$api" = 0 ] || problem "$env_name : garde du journal de sécurité absente (roles.sql non joué ?)"
      return 0
      ;;
    't f')
      problem "$env_name : contrôle de l'état stabilisé du journal absent ($AMG_JOURNAL_CHECK_FUNCTION) : roles.sql antérieur au CRM 3, lot 3, rejouer celui du commit installé (EXPLOITATION.md §11)"
      return 0
      ;;
    *)
      problem "$env_name : vérification du journal de sécurité impossible (postgres injoignable ?)"
      return 0
      ;;
  esac
  if ! violation=$(watch_psql "$pg" "$AMG_JOURNAL_CHECK_SQL"); then
    problem "$env_name : vérification du journal de sécurité en échec"
  elif [ -n "$violation" ]; then
    problem "$env_name : JOURNAL DE SÉCURITÉ NON CONFORME : $(tr '\n' ' ' <<<"$violation" | cut -c1-300)"
  fi
}

# Volume du journal de sécurité, dans le budget de 2 Gio par an (ADR-0024, section 9). Le compteur
# n_tup_ins est comparé à un relevé d'environ 24 h, gardé dans le fichier d'état (un relevé par
# heure). Compteur plus petit que le dernier relevé (redémarrage après un arrêt brutal,
# pg_stat_reset), base ou table différente (restauration : ses insertions comptent toutes les lignes
# reprises) : nouvelle base de comparaison, sans alerte.
check_journal_volume() { # $1 env, $2 conteneur postgres
  local env_name=$1 row id inserts bytes now state=$JOURNAL_STATE-$1
  local t i n base='' last_t='' last_id='' last_n='' kept=''
  row=$(watch_psql "$2" "select pg_catalog.concat(d.oid, '-', s.relid, ' ', s.n_tup_ins, ' ', pg_catalog.pg_total_relation_size(s.relid)) from pg_catalog.pg_stat_user_tables s, pg_catalog.pg_database d where s.schemaname OPERATOR(pg_catalog.=) 'public' and s.relname OPERATOR(pg_catalog.=) 'security_events' and d.datname OPERATOR(pg_catalog.=) pg_catalog.current_database()") || {
    problem "$env_name : volume du journal de sécurité illisible (postgres injoignable ?)"
    return 0
  }
  [ -n "$row" ] || return 0 # table absente : base pas encore migrée
  read -r id inserts bytes <<<"$row"
  [[ "$id" =~ ^[0-9]+-[0-9]+$ && "$inserts" =~ ^[0-9]{1,18}$ && "$bytes" =~ ^[0-9]{1,18}$ ]] || {
    problem "$env_name : volume du journal de sécurité illisible (réponse inattendue)"
    return 0
  }
  [ "$bytes" -le $((JOURNAL_SIZE_MAX_MIB * AMG_MIB)) ] \
    || problem "$env_name : journal de sécurité de $((bytes / AMG_MIB)) Mio (seuil $JOURNAL_SIZE_MAX_MIB Mio, EXPLOITATION.md §6)"
  now=$(date +%s)
  while read -r t i n; do
    [[ "$t" =~ ^[0-9]{1,12}$ && "$i" =~ ^[0-9]+-[0-9]+$ && "$n" =~ ^[0-9]{1,18}$ ]] || continue
    [ "$t" -le "$now" ] || continue # horloge reculée : relevé inutilisable
    # Relevé de plus de 24 h : seul le plus récent d'entre eux sert de base.
    if [ $((now - t)) -ge 86400 ]; then kept=''; base=$n; else base=${base:-$n}; fi
    kept+="$t $i $n"$'\n'
    last_t=$t last_id=$i last_n=$n
  done < <(cat "$state" 2>/dev/null)
  if [ -z "$last_n" ] || [ "$id" != "$last_id" ] || [ "$inserts" -lt "$last_n" ]; then
    kept="$now $id $inserts"$'\n'
  else
    [ $((inserts - base)) -le "$JOURNAL_INSERTS_MAX" ] \
      || problem "$env_name : $((inserts - base)) événements de sécurité écrits en 24 h (seuil $JOURNAL_INSERTS_MAX) : attaque ou boucle possible (EXPLOITATION.md §6)"
    [ $((now - last_t)) -lt 3600 ] || kept+="$now $id $inserts"$'\n'
  fi
  printf '%s' "$kept" >"$state.tmp" && mv "$state.tmp" "$state"
}

# INFO memory sous amg_watch. Le mot de passe passe par l'entrée standard, du fichier au shell du
# conteneur, puis à redis-cli par son environnement : jamais dans les arguments d'un processus, ni
# dans la requête faite au démon Docker. Fonction éprouvée sur l'image du serveur, avec le modèle
# redis.conf.example, par deploy/ci/check-redis-conf.sh (qui l'extrait d'ici).
redis_memory_info() { # $1 conteneur redis, $2 fichier du mot de passe
  # shellcheck disable=SC2016 # développé par le shell du conteneur
  timeout 30 docker exec -i "$1" /bin/sh -c \
    'IFS= read -r REDISCLI_AUTH; export REDISCLI_AUTH; exec redis-cli -h 127.0.0.1 --user amg_watch info memory' \
    <"$2" 2>/dev/null | tr -d '\r'
}

# Mémoire de Redis (ADR-0024, section 4) : plein, il refuse les écritures (noeviction) et l'API
# répond 503. Toute lecture impossible alerte. Secret absent : alerte si l'API est activée, simple
# note sinon (Redis inutilisé, même règle que la garde du journal).
check_redis_memory() { # $1 env, $2 projet, $3… services attendus
  local env_name=$1 secret=$AMG_ROOT/$1/secrets/redis_watch_password api=0 s redis info used max
  local -a filters=(--filter "label=com.docker.compose.project=$2"
    --filter label=com.docker.compose.service=redis --filter status=running)
  shift 2
  for s in "$@"; do [ "$s" = api ] && api=1; done
  redis=$(docker ps -q "${filters[@]}" | head -n 1)
  [ -n "$redis" ] || return 0 # absence de redis déjà signalée par le contrôle des services
  [ -z "$(docker ps -q "${filters[@]}" --filter health=starting)" ] || return 0 # démarrage déjà noté
  if ! [ -r "$secret" ] || ! [ -s "$secret" ]; then
    if [ "$api" = 1 ]; then
      problem "$env_name : mémoire de Redis non surveillée : $secret absent, vide ou illisible (EXPLOITATION.md §11)"
    else
      notes+=("$env_name : mémoire de Redis non surveillée ($secret absent, API non activée)")
    fi
    return 0
  fi
  info=$(redis_memory_info "$redis" "$secret") || info=''
  used=$(sed -n 's/^used_memory://p' <<<"$info")
  max=$(sed -n 's/^maxmemory://p' <<<"$info")
  if ! [[ "$used" =~ ^[0-9]{1,15}$ && "$max" =~ ^[0-9]{1,15}$ ]]; then
    problem "$env_name : mémoire de Redis illisible (Redis injoignable, utilisateur amg_watch absent de redis.conf ou mot de passe faux, EXPLOITATION.md §11)"
  elif [ "$max" -eq 0 ]; then
    problem "$env_name : Redis sans maxmemory : aucun plafond avant la limite du conteneur (redis.conf, EXPLOITATION.md §11)"
  elif [ $((used * 100)) -gt $((max * REDIS_MAX_PCT)) ]; then
    problem "$env_name : Redis utilise $((used / AMG_MIB)) Mio sur $((max / AMG_MIB)) Mio (seuil $REDIS_MAX_PCT % de maxmemory) : attaque répartie possible, l'API répondra 503 une fois Redis plein (EXPLOITATION.md §6)"
  fi
}

check_urls() {
  local entry url expected code
  local -a netrc=()
  [ -r "$WATCH_NETRC" ] && netrc=(--netrc-file "$WATCH_NETRC")
  for entry in $WATCH_URLS; do
    url=${entry%=*}
    expected=${entry##*=}
    code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "${netrc[@]}" "$url" || true)
    [ "$code" = "$expected" ] || problem "$url : HTTP $code (attendu $expected)"
  done
}

check_disk() {
  local docker_root path pcent ipcent
  docker_root=$(docker info --format '{{.DockerRootDir}}' 2>/dev/null || echo /var/lib/docker)
  for path in / "$docker_root"; do
    pcent='' ipcent=''
    read -r pcent ipcent < <(df --output=pcent,ipcent "$path" 2>/dev/null | tail -n 1 | tr -d '%') || true
    if [ -z "${pcent:-}" ]; then
      problem "disque $path : mesure impossible"
      continue
    fi
    [ "$pcent" -lt "$DISK_MAX_PCT" ] || problem "disque $path : $pcent % utilisés (seuil $DISK_MAX_PCT %)"
    [ "${ipcent:-0}" = - ] || [ "${ipcent:-0}" -lt "$DISK_MAX_PCT" ] \
      || problem "disque $path : $ipcent % des inodes utilisés"
  done
}

# Mémoire non récupérable d'un cgroup (memory.stat) : anon + shmem + kernel + sock. Le cache de
# fichiers (file hors shmem) est exclu : le noyau le récupère avant tout OOM, et memory.current,
# qui l'inclut, approche normalement memory.max dès qu'un conteneur lit beaucoup (sauvegarde).
unreclaimable_bytes() { # $1 dossier cgroup
  awk '
    $1 == "anon" || $1 == "shmem" || $1 == "sock" { sum += $2 }
    $1 == "kernel" { kernel = $2; has_kernel = 1 }
    $1 == "slab" || $1 == "kernel_stack" || $1 == "pagetables" || $1 == "percpu" { old += $2 }
    END { if (NR == 0) exit 1; printf "%d\n", sum + (has_kernel ? kernel : old) }
  ' "$1/memory.stat" 2>/dev/null
}

check_memory_use() { # $1 slice
  local slice=$1 dir cg_max used
  dir=$(amg_slice_cgroup "$slice")
  [ -d "$dir" ] || return 0
  cg_max=$(cat "$dir/memory.max" 2>/dev/null || echo '?')
  if ! used=$(unreclaimable_bytes "$dir") || ! [[ "$cg_max" =~ ^[0-9]{1,18}$ ]]; then
    problem "slice $slice : memory.stat ou memory.max illisibles (memory.max=$cg_max)"
    return 0
  fi
  [ $((used * 100)) -lt $((cg_max * SLICE_MAX_PCT)) ] \
    || problem "slice $slice : $((used / AMG_MIB)) Mio non récupérables sur $((cg_max / AMG_MIB)) Mio (seuil $SLICE_MAX_PCT %)"
}

# Traefik partagé : seul conteneur hors AMG admis, et seulement sur les réseaux d'entrée AMG.
# $1 identifiant, $2 ressources AMG par lesquelles il a été trouvé (« network=… volume=… »).
# Le nom vient de TRAEFIK_CONTAINER (obligatoire) ; un conteneur trouvé par un volume AMG ou par un
# autre réseau AMG que amg_edge_* (réseau de données amg-<env>_data…) n'est jamais excusé.
is_shared_traefik() {
  local name resource
  [ -n "$TRAEFIK_CONTAINER" ] || return 1
  name=$(docker inspect -f '{{.Name}}' "$1" 2>/dev/null) || return 1
  [ "$name" = "/$TRAEFIK_CONTAINER" ] || return 1
  for resource in $2; do
    [[ "$resource" =~ ^network=amg_edge_[a-z0-9]+$ ]] || return 1
  done
}

# Plafond mémoire commun (slices systemd) : unités, limites du noyau, consommation, OOM, appartenance.
check_slice() {
  local installed=0 env_name id short parent state project role expected dir line oom previous_oom pressure
  local -a ids=() resources=() running_oneoffs=()
  local -A seen=() found_by=()
  for env_name in "${ENVIRONMENTS[@]}"; do [ -f "$AMG_ROOT/$env_name/amg.env" ] && installed=1; done
  [ "$installed" = 1 ] || return 0

  while IFS= read -r line; do
    [ -n "$line" ] && problem "$line : AMG n'a plus de plafond mémoire fiable"
  done < <(amg_all_slices_problems)

  check_memory_use "$AMG_SLICE"
  check_memory_use "$(amg_env_slice staging)"
  if [ -d "$SLICE_CGROUP" ]; then
    # Pression mémoire (PSI) : part du temps où tous les processus AMG attendaient de la mémoire.
    pressure=$(sed -n 's/^full .*avg300=\([0-9]*\)\..*/\1/p' "$SLICE_CGROUP/memory.pressure" 2>/dev/null)
    if [[ "$pressure" =~ ^[0-9]+$ ]]; then
      [ "$pressure" -lt "$MEM_PRESSURE_PCT" ] \
        || problem "slice $AMG_SLICE : pression mémoire $pressure % sur 5 min (seuil $MEM_PRESSURE_PCT %), AMG manque de mémoire"
    fi
    oom=$(sed -n 's/^oom_kill //p' "$SLICE_CGROUP/memory.events" 2>/dev/null)
    if [[ "$oom" =~ ^[0-9]+$ ]]; then
      previous_oom=$(cat "$OOM_STATE" 2>/dev/null || echo "$oom")
      [[ "$previous_oom" =~ ^[0-9]+$ ]] || previous_oom=$oom
      [ "$oom" -le "$previous_oom" ] \
        || problem "slice $AMG_SLICE : $((oom - previous_oom)) processus tués par manque de mémoire depuis le passage précédent (conteneur à sa limite ou slice pleine)"
      printf '%s\n' "$oom" >"$OOM_STATE.tmp" && mv "$OOM_STATE.tmp" "$OOM_STATE"
    else
      problem "slice $AMG_SLICE : memory.events illisible"
    fi
  fi

  # Conteneurs AMG : projets Compose, conteneurs ponctuels (label org.amg.role), et tout conteneur
  # branché sur un réseau ou un volume AMG (un `docker run` oublié ou lancé à la main).
  for env_name in "${ENVIRONMENTS[@]}"; do
    mapfile -t -O "${#ids[@]}" ids < <(docker ps -aq --no-trunc --filter "label=com.docker.compose.project=amg-$env_name")
  done
  mapfile -t -O "${#ids[@]}" ids < <(docker ps -aq --no-trunc --filter label=org.amg.role)
  mapfile -t resources < <({
    docker network ls --format 'network={{.Name}}'
    docker volume ls --format 'volume={{.Name}}'
  } 2>/dev/null | grep -E '^(network|volume)=amg[-_]' || true)
  for line in "${resources[@]}"; do
    while IFS= read -r id; do
      [ -n "$id" ] || continue
      ids+=("$id")
      found_by[$id]="${found_by[$id]:-} $line"
    done < <(docker ps -aq --no-trunc --filter "$line")
  done
  for id in "${ids[@]}"; do
    [ -n "$id" ] && [ -z "${seen[$id]:-}" ] || continue
    seen[$id]=1
    short=${id:0:12}
    parent='' project='' role=''
    # Séparateur non blanc : un champ vide (label absent) ne décale pas les suivants.
    IFS='|' read -r state parent project role < <(docker inspect -f \
      '{{.State.Status}}|{{.HostConfig.CgroupParent}}|{{index .Config.Labels "com.docker.compose.project"}}|{{index .Config.Labels "org.amg.role"}}' \
      "$id" 2>/dev/null || echo absent)
    [ "$state" = absent ] && continue
    # Ponctuel : aucun label Traefik, quelle que soit sa casse (image comprise ; amg_run refuse déjà
    # une telle image). Labels illisibles = alerte.
    if [ -n "$role" ] && grep -qi traefik < <(docker inspect -f \
      '{{range $k, $v := .Config.Labels}}{{printf "%q\n" $k}}{{end}}' "$id" 2>/dev/null || echo illisible-traefik); then
      problem "conteneur ponctuel $short (rôle $role) avec un label Traefik (ou labels illisibles)"
    fi
    case "$project" in
      amg-prod | amg-staging) expected="$project.slice" ;;
      *)
        if [ -z "$role" ]; then
          is_shared_traefik "$id" "${found_by[$id]:-}" && continue
          problem "conteneur $short sans label AMG branché sur une ressource AMG :${found_by[$id]:- ?} (cgroup parent : ${parent:-défaut})"
          continue
        fi
        expected=$parent
        [[ "$parent" =~ ^amg(-(prod|staging))?\.slice$ ]] || expected=$AMG_SLICE
        ;;
    esac
    if [ "$parent" != "$expected" ]; then
      problem "conteneur AMG $short hors de $expected (cgroup parent : ${parent:-défaut}) : hors du plafond mémoire AMG"
    elif [ "$state" = running ]; then
      dir=$(amg_slice_cgroup "$parent")
      [ -d "$(amg_scope_dir "$parent" "$id")" ] \
        || problem "conteneur AMG $short absent de $dir (pilote cgroup de Docker changé ?)"
    fi
  done

  # Un seul conteneur ponctuel à la fois (verrou de amg_run, hypothèse du budget mémoire).
  mapfile -t running_oneoffs < <(docker ps -q --filter label=org.amg.role --filter status=running)
  [ "${#running_oneoffs[@]}" -le 1 ] \
    || problem "${#running_oneoffs[@]} conteneurs ponctuels (org.amg.role) en marche en même temps (budget : un seul)"
}

if docker info >/dev/null 2>&1; then
  for env_name in "${ENVIRONMENTS[@]}"; do check_environment "$env_name"; done
  check_slice
else
  problem "démon Docker injoignable"
fi
check_urls
check_disk
printf '%s\n' "${current_restarts[@]}" >"$RESTARTS_STATE.tmp" && mv "$RESTARTS_STATE.tmp" "$RESTARTS_STATE"

report() { printf '%s\n' "$@"; }
if [ "${#problems[@]}" -eq 0 ]; then
  report "OK $(date -Is)" "${notes[@]}" \
    | curl -fsS -m 10 --retry 3 --data-binary @- "$HC_WATCH_URL" >/dev/null || true
  exit 0
fi
report "PROBLÈMES $(date -Is)" "${problems[@]}" "${notes[@]}" | tee /dev/stderr \
  | curl -fsS -m 10 --retry 3 --data-binary @- "$HC_WATCH_URL/fail" >/dev/null || true
exit 1
