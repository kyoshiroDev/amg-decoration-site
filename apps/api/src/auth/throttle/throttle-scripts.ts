// Scripts Lua des compteurs de blocage et des témoins d'appareil (ADR-0024, section 4). ARGV[1] :
// préfixe des clés de l'environnement ; ARGV[2] : maintenant (heure de l'API, en millisecondes).
//
// Compteur `lock:*` : chaîne « n:fin » (tentatives, fin du blocage), plus compacte qu'un hachage : des
// adresses inconnues en créent en masse pendant une attaque. Témoin `dev:<audience>:<empreinte>` :
// hachage (DEVICE_FIELDS), index `dev-idx:<audience>:<uid>` (ensemble ordonné, score = création).
import { DEVICE_FIELDS } from '../../session/session.types.js';

/** Valeurs passées pour chaque compteur (voir `attemptArguments`). */
export const TARGET_ARGUMENTS = 12;

const COMMON = `
local P, now = ARGV[1], tonumber(ARGV[2])
local function fmt(n) return string.format('%.0f', n) end
local TARGETS = {}
for at = 4, 3 + tonumber(ARGV[3]) * ${String(TARGET_ARGUMENTS)}, ${String(TARGET_ARGUMENTS)} do
  table.insert(TARGETS, {
    device = ARGV[at] == 'device', key = P .. ARGV[at + 1], nf = ARGV[at + 2], uf = ARGV[at + 3],
    uid = ARGV[at + 4], gen = ARGV[at + 5], threshold = tonumber(ARGV[at + 6]),
    base = tonumber(ARGV[at + 7]), cap = tonumber(ARGV[at + 8]), idle = tonumber(ARGV[at + 9]),
    from = ARGV[at + 10], locked = tonumber(ARGV[at + 11]),
  })
end
-- Témoin encore présent, du même compte et de la même génération.
local function present(t)
  local d = redis.call('HMGET', t.key, 'uid', 'gen')
  return d[1] == t.uid and d[2] == t.gen
end
`;

/**
 * Réserve une tentative (ARGV[3] : nombre de compteurs, puis TARGET_ARGUMENTS valeurs chacun). Un seul
 * compteur bloqué : {'locked', rang, ms}, rien n'est compté. Sinon {'admitted', {n, ms bloqués}…} :
 * réserver avant de vérifier empêche toute rafale concurrente de dépasser le seuil.
 */
export const ATTEMPT_SCRIPT = `${COMMON}
local wait, blocked = 0, 0
for i, t in ipairs(TARGETS) do
  local n, u
  if t.device then
    if not present(t) then return {'device-gone'} end
    local c = redis.call('HMGET', t.key, t.nf, t.uf)
    n, u = c[1] or '0', c[2] or '0'
  else
    local value = redis.call('GET', t.key)
    if value then n, u = string.match(value, '^(%d+):(%d+)$') else n, u = '0', '0' end
  end
  t.n, t.u = tonumber(n), tonumber(u)
  if not t.n or not t.u then return redis.error_reply('AMG compteur illisible') end
  if now < t.u and t.u - now > wait then wait, blocked = t.u - now, i end
end
if wait > 0 then return {'locked', blocked, wait} end
local out = {'admitted'}
for _, t in ipairs(TARGETS) do
  local n, lock = t.n + 1, 0
  if n >= t.threshold then lock = math.min(t.base * 2 ^ (n - t.threshold), t.cap) end
  local u = lock > 0 and now + lock or 0
  if t.device then
    redis.call('HSET', t.key, t.nf, fmt(n), t.uf, fmt(u))
  else
    local ttl = t.idle
    if lock > 0 then ttl = t.locked + (t.from == 'lock-end' and lock or 0) end
    redis.call('SET', t.key, fmt(n) .. ':' .. fmt(u), 'PX', fmt(ttl))
  end
  table.insert(out, {n, lock})
end
return out
`;

/** Efface les compteurs d'une tentative réussie (mêmes ARGV). Un témoin disparu n'est pas recréé. */
export const CLEAR_SCRIPT = `${COMMON}
for _, t in ipairs(TARGETS) do
  if not t.device then
    redis.call('DEL', t.key)
  elseif present(t) then
    redis.call('HSET', t.key, t.nf, '0', t.uf, '0')
  end
end
return 1
`;

/**
 * Émet un témoin. ARGV : préfixe, maintenant, audience, uid, génération attendue, nouvelle empreinte,
 * empreinte remplacée ('' : aucune), durée de vie, nombre maximal. Rend 1, ou 0 si la génération du
 * compte a changé. Les témoins expirés ou d'une génération passée quittent l'index.
 */
export const DEVICE_ISSUE_SCRIPT = `
local P, now, aud, uid, gen = ARGV[1], tonumber(ARGV[2]), ARGV[3], ARGV[4], ARGV[5]
local fresh, expires = ARGV[6], string.format('%.0f', now + tonumber(ARGV[8]))
local dev, idx = P .. 'dev:' .. aud .. ':', P .. 'dev-idx:' .. aud .. ':'
if (redis.call('GET', P .. 'gen:' .. aud .. ':' .. uid) or '0') ~= gen then return 0 end
if ARGV[7] ~= '' then
  local owner = redis.call('HGET', dev .. ARGV[7], 'uid')
  redis.call('DEL', dev .. ARGV[7])
  if owner then redis.call('ZREM', idx .. owner, ARGV[7]) end
end
for _, m in ipairs(redis.call('ZRANGE', idx .. uid, 0, -1)) do
  if redis.call('HGET', dev .. m, 'gen') ~= gen then
    redis.call('DEL', dev .. m)
    redis.call('ZREM', idx .. uid, m)
  end
end
local values = {'1', uid, gen, ARGV[2], '0', '0', '0', '0', '0', '0'}
local args = {}
for i, name in ipairs({${DEVICE_FIELDS.map((field) => `'${field}'`).join(',')}}) do
  table.insert(args, name)
  table.insert(args, values[i])
end
redis.call('HSET', dev .. fresh, unpack(args))
redis.call('PEXPIREAT', dev .. fresh, expires)
redis.call('ZADD', idx .. uid, ARGV[2], fresh)
redis.call('PEXPIREAT', idx .. uid, expires)
while redis.call('ZCARD', idx .. uid) > tonumber(ARGV[9]) do
  local oldest = redis.call('ZRANGE', idx .. uid, 0, 1)
  local victim = oldest[1]
  if victim == fresh then victim = oldest[2] end
  redis.call('DEL', dev .. victim)
  redis.call('ZREM', idx .. uid, victim)
end
return 1
`;

/** Supprime un témoin. ARGV : préfixe, maintenant, audience, uid, empreinte. */
export const DEVICE_DROP_SCRIPT = `
redis.call('DEL', ARGV[1] .. 'dev:' .. ARGV[3] .. ':' .. ARGV[5])
return redis.call('ZREM', ARGV[1] .. 'dev-idx:' .. ARGV[3] .. ':' .. ARGV[4], ARGV[5])
`;
