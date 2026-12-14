-- Invalidate every entry that belongs to any of the given tags (union).
--
-- One call processes at most ARGV[2] index members so that a huge tag cannot
-- block Redis. The caller repeats the call while the reply says members remain.
-- Each call is atomic; a flush that spans several calls is not (see README).
--
-- KEYS[1 .. n]     tag indexes          <prefix>tag:<tag>
-- KEYS[n+1 .. 2n]  tag generations      <prefix>gen:tag:<tag>
--
-- ARGV[1]  n, number of tags
-- ARGV[2]  maximum index members to process in this call
-- ARGV[3]  entry key prefix          (<prefix>cache:)
-- ARGV[4]  reverse index prefix      (<prefix>keytags:)
-- ARGV[5]  stale copy prefix         (<prefix>stale:)
-- ARGV[6]  tag index prefix          (<prefix>tag:)
-- ARGV[7]  key generation prefix     (<prefix>gen:key:)
-- ARGV[8]  generation counter lifetime in milliseconds
-- ARGV[9]  '1' to bump the tag generations (first call of a flush), '0' otherwise
--
-- Returns { live entries deleted, index members still remaining }

local n = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
local entryPrefixLength = string.len(ARGV[3])
local genTtl = ARGV[8]

if ARGV[9] == '1' then
  for i = 1, n do
    redis.call('INCR', KEYS[n + i])
    redis.call('PEXPIRE', KEYS[n + i], genTtl)
  end
end

local deleted = 0
local processed = 0

for i = 1, n do
  local tagKey = KEYS[i]
  while processed < limit do
    local members = redis.call('ZRANGE', tagKey, 0, limit - processed - 1)
    if #members == 0 then
      break
    end
    for _, entryKey in ipairs(members) do
      local suffix = string.sub(entryKey, entryPrefixLength + 1)
      local reverseKey = ARGV[4] .. suffix

      -- Remove the entry from every tag it belongs to, not only this one.
      local tags = redis.call('SMEMBERS', reverseKey)
      for _, tag in ipairs(tags) do
        redis.call('ZREM', ARGV[6] .. tag, entryKey)
      end
      redis.call('ZREM', tagKey, entryKey)

      deleted = deleted + redis.call('UNLINK', entryKey)
      redis.call('UNLINK', reverseKey, ARGV[5] .. suffix)

      local keyGen = ARGV[7] .. suffix
      redis.call('INCR', keyGen)
      redis.call('PEXPIRE', keyGen, genTtl)

      processed = processed + 1
    end
  end
end

local remaining = 0
for i = 1, n do
  remaining = remaining + redis.call('ZCARD', KEYS[i])
end

return { deleted, remaining }
