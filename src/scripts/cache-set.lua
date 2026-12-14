-- Atomically store a cache entry and register its tags.
--
-- KEYS[1]            entry key            <prefix>cache:<key>
-- KEYS[2]            reverse tag index    <prefix>keytags:<key>   (Set of tag names)
-- KEYS[3]            stale copy           <prefix>stale:<key>
-- KEYS[4]            lock key             <prefix>lock:<key>      (checked only when ARGV[4] ~= '')
-- KEYS[5 .. 4+n]     tag indexes          <prefix>tag:<tag>       (Sorted Set: member = entry key, score = expiry ms)
-- KEYS[5+n .. 4+n+g] generation counters  checked against ARGV[9+n ..]
--
-- ARGV[1]  serialized payload
-- ARGV[2]  ttl in milliseconds
-- ARGV[3]  stale copy lifetime in milliseconds (0 = keep no stale copy)
-- ARGV[4]  lock token ('' = write is not lock-guarded)
-- ARGV[5]  n, number of tags
-- ARGV[6]  g, number of generation counters to verify
-- ARGV[7]  entry key prefix   (<prefix>cache:)
-- ARGV[8]  tag index prefix   (<prefix>tag:)
-- ARGV[9 .. 8+n]     tag names
-- ARGV[9+n .. 8+n+g] expected generation values ('0' when the counter did not exist)
--
-- Returns  1 written
--          0 skipped: an expected generation changed (the data was invalidated
--            while the value was being computed, so writing it would resurrect it)
--         -1 skipped: the lock token no longer owns the lock

local token = ARGV[4]
if token ~= '' and redis.call('GET', KEYS[4]) ~= token then
  return -1
end

local n = tonumber(ARGV[5])
local g = tonumber(ARGV[6])

for i = 1, g do
  local current = redis.call('GET', KEYS[4 + n + i]) or '0'
  if current ~= ARGV[8 + n + i] then
    return 0
  end
end

local ttl = tonumber(ARGV[2])
local staleTtl = tonumber(ARGV[3])
local indexTtl = ttl
if staleTtl > indexTtl then
  indexTtl = staleTtl
end

-- Detach the entry from the tags it had before this write.
local previousTags = redis.call('SMEMBERS', KEYS[2])
for _, tag in ipairs(previousTags) do
  redis.call('ZREM', ARGV[8] .. tag, KEYS[1])
end
redis.call('DEL', KEYS[2])

redis.call('SET', KEYS[1], ARGV[1], 'PX', ttl)

if staleTtl > 0 then
  redis.call('SET', KEYS[3], ARGV[1], 'PX', staleTtl)
else
  redis.call('UNLINK', KEYS[3])
end

if n > 0 then
  local time = redis.call('TIME')
  local nowMs = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
  local expiresAt = nowMs + indexTtl

  for i = 1, n do
    local tagKey = KEYS[4 + i]
    -- Drop references to entries that have already expired.
    redis.call('ZREMRANGEBYSCORE', tagKey, '-inf', nowMs)
    redis.call('ZADD', tagKey, expiresAt, KEYS[1])
    -- The index lives exactly as long as its longest-lived member.
    local last = redis.call('ZRANGE', tagKey, -1, -1, 'WITHSCORES')
    redis.call('PEXPIREAT', tagKey, last[2])
    redis.call('SADD', KEYS[2], ARGV[8 + i])
  end

  redis.call('PEXPIRE', KEYS[2], indexTtl)
end

return 1
