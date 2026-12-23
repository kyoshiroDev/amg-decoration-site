// Scripts Lua du budget du journal (ADR-0024, section 9). Clés sous `<préfixe>jb:` :
//   m:<type>:<minute>, d:<type>:<jour>            plafonds globaux
//   u:<type>:<uuid>:<jour>                        plafond d'un compte client
//   a:auth:<type>:<jour>, a:pre:<type>:<jour>     réserves de l'admin
//   s:<type>:<heure>, s:a:<type>:<heure>          supprimés de l'heure, dont ceux de l'admin
// Durées de vie : 2 min, 48 h pour les jours, 3 h pour les heures.
const COMMON = `
local J = ARGV[1] .. 'jb:'
local MINUTE_TTL, DAY_TTL, HOUR_TTL = '120000', '172800000', '10800000'
local function count(key) return tonumber(redis.call('GET', key) or '0') end
local function bump(key, ttl)
  if redis.call('INCR', key) == 1 then redis.call('PEXPIRE', key, ttl) end
end
`;

/**
 * ARGV : préfixe, type, minute, heure, jour, source ('anonymous', 'client', 'admin'), uuid ('' hors
 * client), plafonds par minute, par jour, par client et de l'admin. Rend 1 (écrire) ou 0. Rien n'est
 * compté dans les plafonds quand l'événement est refusé.
 */
export const ADMIT_SCRIPT = `${COMMON}
local type, minute, hour, day, source = ARGV[2], ARGV[3], ARGV[4], ARGV[5], ARGV[6]
local limits = {}
if source == 'admin' then
  limits = {{J .. 'a:auth:' .. type .. ':' .. day, tonumber(ARGV[11]), DAY_TTL}}
else
  limits = {
    {J .. 'm:' .. type .. ':' .. minute, tonumber(ARGV[8]), MINUTE_TTL},
    {J .. 'd:' .. type .. ':' .. day, tonumber(ARGV[9]), DAY_TTL},
  }
  if source == 'client' then
    table.insert(limits, {J .. 'u:' .. type .. ':' .. ARGV[7] .. ':' .. day, tonumber(ARGV[10]), DAY_TTL})
  end
end
for _, limit in ipairs(limits) do
  if count(limit[1]) >= limit[2] then
    bump(J .. 's:' .. type .. ':' .. hour, HOUR_TTL)
    if source == 'admin' then bump(J .. 's:a:' .. type .. ':' .. hour, HOUR_TTL) end
    return 0
  end
end
for _, limit in ipairs(limits) do bump(limit[1], limit[3]) end
return 1
`;

/** ARGV : préfixe, type, heure, jour, plafond. Rend 1 (écrire) ou 0. */
export const ADMIN_RESERVE_SCRIPT = `${COMMON}
local type, hour, day = ARGV[2], ARGV[3], ARGV[4]
local reserve, lost = J .. 'a:pre:' .. type .. ':' .. day, J .. 's:' .. type .. ':' .. hour
if count(reserve) >= tonumber(ARGV[5]) then
  bump(J .. 's:a:' .. type .. ':' .. hour, HOUR_TTL)
  return 0
end
bump(reserve, DAY_TTL)
-- Écrit finalement : il n'est plus un supprimé de l'heure.
local n, ttl = count(lost), redis.call('PTTL', lost)
if n > 0 and ttl > 0 then
  redis.call('SET', lost, string.format('%.0f', n - 1), 'PX', ttl)
end
return 1
`;

/** ARGV : préfixe, heure, types. Rend {supprimés, dont admin} à plat, dans l'ordre des types. */
export const SUPPRESSED_SCRIPT = `${COMMON}
local out = {}
for i = 3, #ARGV do
  local lost, admin = count(J .. 's:' .. ARGV[i] .. ':' .. ARGV[2]), count(J .. 's:a:' .. ARGV[i] .. ':' .. ARGV[2])
  table.insert(out, lost)
  table.insert(out, admin)
end
return out
`;
