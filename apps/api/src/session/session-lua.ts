// Fonctions Lua communes aux scripts du magasin de sessions (ADR-0023, « Magasin de sessions » ;
// ADR-0024, section 1). Chaque opération est un seul script, exécuté d'un bloc par Redis (aucune
// lecture suivie d'une écriture côté Node). L'heure est passée par l'API (ARGV) ; l'expiration Redis
// (PEXPIREAT) n'est qu'un ramasse-miettes. Redis autonome seulement : les scripts lisent des clés
// dérivées de l'index d'un compte.
//
// Clés, sous le préfixe `P` de l'environnement (toujours ARGV[1]) :
//   sess:<empreinte>          hachage d'une session, format v2 : v (version), pid (identifiant
//                             public), uid, aud, stg (étape), ca (création), ls (dernière activité),
//                             ae (échéance absolue), it (délai d'inactivité), aa (dernière
//                             authentification), dev (appareil), net (réseau tronqué), gen
//                             (génération), fa (échecs dans la session), enr (enrôlement
//                             préautorisé), kd (appareil connu) ; dates en millisecondes ;
//   sess-idx:<audience>:<uid>  sessions complètes d'un compte (ensemble ordonné, score = création) ;
//   sess-pend:<audience>:<uid> sessions en attente (second facteur à fournir ou à enrôler) ;
//   gen:<audience>:<uid>       génération du compte (entier, sans expiration ; absente = 0) : une
//                             session d'une autre génération est refusée et supprimée.

import { SESSION_FORMAT, STORED_FIELDS } from './session.types.js';

export const SESSION_LUA = `
local P = ARGV[1]
local FIELDS = {${STORED_FIELDS.map((field) => `'${field}'`).join(',')}}
local function fmt(n) return string.format('%.0f', n) end
local function read(member)
  local f = redis.call('HMGET', P .. 'sess:' .. member, unpack(FIELDS))
  if f[1] ~= '${SESSION_FORMAT}' then return nil end
  return f
end
local function generation(aud, uid)
  return redis.call('GET', P .. 'gen:' .. aud .. ':' .. uid) or '0'
end
-- Vivante si dernière activité + inactivité et échéance absolue sont dans le futur.
local function alive(f, now)
  local ls, ae, it = tonumber(f[7]), tonumber(f[8]), tonumber(f[9])
  return ls ~= nil and ae ~= nil and it ~= nil and now - ls < it and now < ae
end
local function deadline(f)
  return math.min(tonumber(f[7]) + tonumber(f[9]), tonumber(f[8]))
end
local function index_key(stage, aud, uid)
  local kind = stage == 'AUTHENTICATED' and 'sess-idx:' or 'sess-pend:'
  return P .. kind .. aud .. ':' .. uid
end
local function drop(member, f)
  redis.call('DEL', P .. 'sess:' .. member)
  redis.call('ZREM', index_key(f[5], f[4], f[3]), member)
end
-- Session utilisable : vivante et de la génération courante ; sinon supprimée, nil rendu.
local function usable(member, now)
  local f = read(member)
  if not f then return nil end
  if not alive(f, now) or f[13] ~= generation(f[4], f[3]) then
    drop(member, f)
    return nil
  end
  return f
end
-- Écrit la session et l'inscrit dans l'index de son étape. L'index vit au moins jusqu'à l'échéance
-- absolue la plus lointaine de ses sessions : jamais raccourci (GT) ; posé directement s'il n'a pas
-- encore d'expiration (PTTL négatif : GT n'agirait pas).
local function write(member, f)
  local args = {}
  for i, name in ipairs(FIELDS) do
    table.insert(args, name)
    table.insert(args, f[i])
  end
  redis.call('HSET', P .. 'sess:' .. member, unpack(args))
  redis.call('PEXPIREAT', P .. 'sess:' .. member, fmt(deadline(f)))
  local idx = index_key(f[5], f[4], f[3])
  redis.call('ZADD', idx, f[6], member)
  if redis.call('PTTL', idx) < 0 then
    redis.call('PEXPIREAT', idx, fmt(tonumber(f[8])))
  else
    redis.call('PEXPIREAT', idx, fmt(tonumber(f[8])), 'GT')
  end
end
-- Retire d'un index les sessions expirées, illisibles ou d'une autre génération.
local function purge(idx, now, gen)
  for _, m in ipairs(redis.call('ZRANGE', idx, 0, -1)) do
    local f = read(m)
    if not f or not alive(f, now) or f[13] ~= gen then
      redis.call('DEL', P .. 'sess:' .. m)
      redis.call('ZREM', idx, m)
    end
  end
end
-- Limite de sessions complètes : révoque les plus anciennes sauf keep, rend leurs pid.
local function evict(idx, max, keep)
  local evicted = {}
  while redis.call('ZCARD', idx) > max do
    local oldest = redis.call('ZRANGE', idx, 0, 1)
    local victim = oldest[1]
    if victim == keep then victim = oldest[2] end
    redis.call('ZREM', idx, victim)
    local pid = redis.call('HGET', P .. 'sess:' .. victim, 'pid')
    redis.call('DEL', P .. 'sess:' .. victim)
    if pid then table.insert(evicted, pid) end
  end
  return evicted
end
-- Supprime toutes les sessions du compte (complètes et en attente) sauf keep ; rend leur nombre.
local function wipe(aud, uid, keep)
  local count = 0
  for _, stage in ipairs({'AUTHENTICATED', 'MFA_REQUIRED'}) do
    local idx = index_key(stage, aud, uid)
    for _, m in ipairs(redis.call('ZRANGE', idx, 0, -1)) do
      if m ~= keep then
        count = count + redis.call('DEL', P .. 'sess:' .. m)
        redis.call('ZREM', idx, m)
      end
    end
  end
  return count
end
`;
