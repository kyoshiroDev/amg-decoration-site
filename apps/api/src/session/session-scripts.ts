// Scripts Lua du magasin de sessions (ADR-0023, ADR-0024 section 1) : création, validation, rotation,
// révocations d'une session, liste, échecs. Les opérations liées à la génération du compte
// (promotion, révocations globales) sont dans session-generation-scripts.ts. ARGV[1] : préfixe.
import { SESSION_LUA } from './session-lua.js';

/**
 * Création. ARGV : préfixe, maintenant, empreinte, génération attendue, limite de l'index, puis les
 * champs de la session dans l'ordre de STORED_FIELDS (`gen` compris).
 * Rend {'stale'} (génération changée depuis sa lecture), {'full', ms} (sessions en attente toutes
 * ouvertes depuis un appareil connu, et pas la nouvelle) ou {'created', {pid des sessions révoquées}}.
 * L'éviction d'une session en attente n'est pas rendue (aucun événement).
 */
export const CREATE_SCRIPT = `${SESSION_LUA}
local now, member, gen, max = tonumber(ARGV[2]), ARGV[3], ARGV[4], tonumber(ARGV[5])
local f = {}
for i = 1, #FIELDS do f[i] = ARGV[5 + i] end
if redis.call('EXISTS', P .. 'sess:' .. member) == 1 then return redis.error_reply('AMG collision') end
if generation(f[4], f[3]) ~= gen then return {'stale'} end
local idx = index_key(f[5], f[4], f[3])
purge(idx, now, gen)
if f[5] == 'AUTHENTICATED' then
  write(member, f)
  return {'created', evict(idx, max, member)}
end
while redis.call('ZCARD', idx) >= max do
  local members = redis.call('ZRANGE', idx, 0, -1)
  local victim = nil
  for _, m in ipairs(members) do
    if not victim and redis.call('HGET', P .. 'sess:' .. m, 'kd') ~= '1' then victim = m end
  end
  if not victim then
    if f[16] ~= '1' then return {'full', deadline(read(members[1])) - now} end
    victim = members[1]
  end
  redis.call('DEL', P .. 'sess:' .. victim)
  redis.call('ZREM', idx, victim)
end
write(member, f)
return {'created', {}}
`;

/**
 * Validation d'une requête. ARGV : préfixe, maintenant, empreinte, audience attendue.
 * Rend nil (absente, expirée ou d'une génération passée, alors supprimée), {'audience', uid, pid}
 * (autre audience, intacte) ou {'valid', champs…} après mise à jour de la dernière activité.
 */
export const VALIDATE_SCRIPT = `${SESSION_LUA}
local now, member = tonumber(ARGV[2]), ARGV[3]
local f = usable(member, now)
if not f then return false end
if f[4] ~= ARGV[4] then return {'audience', f[3], f[2]} end
f[7] = ARGV[2]
redis.call('HSET', P .. 'sess:' .. member, 'ls', ARGV[2])
redis.call('PEXPIREAT', P .. 'sess:' .. member, fmt(deadline(f)))
return {'valid', unpack(f)}
`;

/**
 * Rotation. ARGV : préfixe, maintenant, ancienne empreinte, audience attendue, nouvelle empreinte,
 * nouveau pid, ré-authentification ('1' ou '0'). Rend nil (ancienne invalide) ou {'valid', champs de
 * la nouvelle…}. Étape, création, échéance absolue et délai d'inactivité sont conservés : une rotation
 * ne prolonge jamais la durée absolue. Une ré-authentification remet les échecs à zéro.
 */
export const ROTATE_SCRIPT = `${SESSION_LUA}
local now, member = tonumber(ARGV[2]), ARGV[3]
local f = usable(member, now)
if not f or f[4] ~= ARGV[4] then return false end
if redis.call('EXISTS', P .. 'sess:' .. ARGV[5]) == 1 then return redis.error_reply('AMG collision') end
drop(member, f)
f[2] = ARGV[6]
f[7] = ARGV[2]
if ARGV[7] == '1' then
  f[10] = ARGV[2]
  f[14] = '0'
end
write(ARGV[5], f)
return {'valid', unpack(f)}
`;

/**
 * Révocation par jeton. ARGV : préfixe, empreinte, audience attendue. Rend nil ou les champs de la
 * session révoquée (complète ou en attente).
 */
export const REVOKE_SCRIPT = `${SESSION_LUA}
local f = read(ARGV[2])
if not f or f[4] ~= ARGV[3] then return false end
drop(ARGV[2], f)
return f
`;

/**
 * Révocation par identifiant public, dans l'index des sessions complètes du compte seulement. ARGV :
 * préfixe, audience, uid, pid. Rend 1 si une session a été révoquée, 0 sinon.
 */
export const REVOKE_PUBLIC_ID_SCRIPT = `${SESSION_LUA}
local idx = index_key('AUTHENTICATED', ARGV[2], ARGV[3])
for _, m in ipairs(redis.call('ZRANGE', idx, 0, -1)) do
  local pid = redis.call('HGET', P .. 'sess:' .. m, 'pid')
  if not pid then
    redis.call('ZREM', idx, m)
  elseif pid == ARGV[4] then
    redis.call('DEL', P .. 'sess:' .. m)
    redis.call('ZREM', idx, m)
    return 1
  end
end
return 0
`;

/**
 * Sessions complètes et vivantes d'un compte (les autres sont purgées). ARGV : préfixe, maintenant,
 * audience, uid. Rend une liste de listes de champs, de la plus ancienne à la plus récente.
 */
export const LIST_SCRIPT = `${SESSION_LUA}
local idx = index_key('AUTHENTICATED', ARGV[3], ARGV[4])
purge(idx, tonumber(ARGV[2]), generation(ARGV[3], ARGV[4]))
local out = {}
for _, m in ipairs(redis.call('ZRANGE', idx, 0, -1)) do table.insert(out, read(m)) end
return out
`;

/**
 * Échec de vérification dans une session (code TOTP ou de secours en attente, ré-authentification).
 * ARGV : préfixe, maintenant, empreinte, audience attendue, seuil. Rend nil (session absente),
 * {'counted', champs…} ou {'revoked', champs…} : au seuil, la session est supprimée.
 */
export const RECORD_FAILURE_SCRIPT = `${SESSION_LUA}
local member = ARGV[3]
local f = usable(member, tonumber(ARGV[2]))
if not f or f[4] ~= ARGV[4] then return false end
f[14] = fmt((tonumber(f[14]) or 0) + 1)
if tonumber(f[14]) >= tonumber(ARGV[5]) then
  drop(member, f)
  return {'revoked', unpack(f)}
end
redis.call('HSET', P .. 'sess:' .. member, 'fa', f[14])
return {'counted', unpack(f)}
`;
