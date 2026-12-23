// Scripts Lua liés à la génération du compte (ADR-0024, section 1) : toute révocation globale change
// la génération, ce qui invalide d'un coup sessions et témoins d'appareil, y compris ceux qu'une
// requête concurrente s'apprête à écrire. `G0` : génération de la session validée par la garde ;
// génération attendue : `G0`, ou `G1 = G0 + 1` après l'`INCR₁` d'une opération qui change un secret.
import { SESSION_LUA } from './session-lua.js';
import { DEVICE_FIELDS } from './session.types.js';

/**
 * Promotion d'une session en attente en session complète (nouvelle session : la durée absolue part de
 * maintenant). ARGV : préfixe, maintenant, ancienne empreinte, audience attendue, nouvelle empreinte,
 * nouveau pid, étape attendue, G0, génération attendue, révocation ('1' : premier enrôlement, toutes
 * les autres sessions supprimées sous une génération neuve ; '0' : connexion ordinaire, sans INCR ni
 * suppression), durée absolue, inactivité, limite de sessions complètes.
 * Rend nil (refus : 401) ou {'promoted', {pid révoqués au-delà de la limite}, nombre de sessions
 * supprimées, {champs}}. Génération inattendue : session en attente supprimée.
 */
export const PROMOTE_SCRIPT = `${SESSION_LUA}
local now, member = tonumber(ARGV[2]), ARGV[3]
local f = read(member)
if not f then return false end
if not alive(f, now) then
  drop(member, f)
  return false
end
if f[4] ~= ARGV[4] or f[5] ~= ARGV[7] or f[5] == 'AUTHENTICATED' then return false end
if f[13] ~= ARGV[8] or generation(f[4], f[3]) ~= ARGV[9] then
  drop(member, f)
  return false
end
if redis.call('EXISTS', P .. 'sess:' .. ARGV[5]) == 1 then return redis.error_reply('AMG collision') end
drop(member, f)
local gen, wiped = f[13], 0
if ARGV[10] == '1' then
  gen = fmt(redis.call('INCR', P .. 'gen:' .. f[4] .. ':' .. f[3]))
  wiped = wipe(f[4], f[3], '')
end
local idx = index_key('AUTHENTICATED', f[4], f[3])
purge(idx, now, gen)
f[2], f[5] = ARGV[6], 'AUTHENTICATED'
f[6], f[7], f[10] = ARGV[2], ARGV[2], ARGV[2]
f[8], f[9] = fmt(now + tonumber(ARGV[11])), ARGV[12]
f[13], f[14], f[15] = gen, '0', '0'
write(ARGV[5], f)
return {'promoted', evict(idx, tonumber(ARGV[13]), ARGV[5]), wiped, f}
`;

/**
 * Révocation de toutes les sessions d'un compte, complètes et en attente. ARGV : préfixe, audience,
 * uid. La génération est incrémentée d'abord. Rend le nombre de sessions supprimées.
 */
export const REVOKE_ALL_SCRIPT = `${SESSION_LUA}
redis.call('INCR', P .. 'gen:' .. ARGV[2] .. ':' .. ARGV[3])
return wipe(ARGV[2], ARGV[3], '')
`;

/**
 * Supprime toutes les sessions du compte sauf la courante, et réécrit la courante sous un nouveau
 * jeton et une génération neuve (G2). ARGV : préfixe, maintenant, ancienne empreinte, audience
 * attendue, nouvelle empreinte, nouveau pid, G0, génération attendue, ré-authentification ('1' ou
 * '0'), empreinte du témoin de l'appareil courant ('' : aucun), empreinte du nouveau témoin, durée
 * de vie d'un témoin. Rend nil (refus : 401 ; génération inattendue : session supprimée) ou
 * {'rotated', nombre de sessions supprimées, témoin réémis (1 ou 0), {champs}}.
 *
 * Témoin d'appareil (dev:<audience>:<empreinte>, ADR-0024 section 4) : réémis s'il désigne ce compte
 * et porte G0 ; ses compteurs d'échecs sont conservés. Les autres témoins du compte, de génération
 * passée, ne valent plus rien.
 */
export const REVOKE_OTHERS_AND_ROTATE_SCRIPT = `${SESSION_LUA}
local now, member = tonumber(ARGV[2]), ARGV[3]
local f = read(member)
if not f then return false end
if not alive(f, now) then
  drop(member, f)
  return false
end
if f[4] ~= ARGV[4] or f[5] ~= 'AUTHENTICATED' then return false end
if f[13] ~= ARGV[7] or generation(f[4], f[3]) ~= ARGV[8] then
  drop(member, f)
  return false
end
if redis.call('EXISTS', P .. 'sess:' .. ARGV[5]) == 1 then return redis.error_reply('AMG collision') end
local account = f[4] .. ':' .. f[3]
local gen = fmt(redis.call('INCR', P .. 'gen:' .. account))
local count = wipe(f[4], f[3], member)
drop(member, f)
f[2], f[7], f[13] = ARGV[6], ARGV[2], gen
if ARGV[9] == '1' then
  f[10] = ARGV[2]
  f[14] = '0'
end
write(ARGV[5], f)
local reissued = 0
if ARGV[10] ~= '' then
  local names = {${DEVICE_FIELDS.map((field) => `'${field}'`).join(',')}}
  local old = P .. 'dev:' .. f[4] .. ':' .. ARGV[10]
  local d = redis.call('HMGET', old, unpack(names))
  if d[2] == f[3] and d[3] == ARGV[7] then
    local idx, fresh = P .. 'dev-idx:' .. account, P .. 'dev:' .. f[4] .. ':' .. ARGV[11]
    d[3], d[4] = gen, ARGV[2]
    local args = {}
    for i, name in ipairs(names) do
      table.insert(args, name)
      table.insert(args, d[i] or '0')
    end
    redis.call('DEL', old)
    redis.call('ZREM', idx, ARGV[10])
    redis.call('HSET', fresh, unpack(args))
    redis.call('PEXPIREAT', fresh, fmt(now + tonumber(ARGV[12])))
    redis.call('ZADD', idx, ARGV[2], ARGV[11])
    redis.call('PEXPIREAT', idx, fmt(now + tonumber(ARGV[12])))
    reissued = 1
  end
end
return {'rotated', count, reissued, f}
`;
