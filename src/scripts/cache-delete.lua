-- Atomically delete one cache entry, its stale copy and its tag memberships,
-- and bump the key's generation so an in-flight remember() cannot write back
-- a value it computed before this delete.
--
-- KEYS[1]  entry key            <prefix>cache:<key>
-- KEYS[2]  reverse tag index    <prefix>keytags:<key>
-- KEYS[3]  stale copy           <prefix>stale:<key>
-- KEYS[4]  key generation       <prefix>gen:key:<key>
--
-- ARGV[1]  tag index prefix     (<prefix>tag:)
-- ARGV[2]  generation counter lifetime in milliseconds
--
-- Returns 1 when a live entry was deleted, 0 when there was none.

local tags = redis.call('SMEMBERS', KEYS[2])
for _, tag in ipairs(tags) do
  redis.call('ZREM', ARGV[1] .. tag, KEYS[1])
end

local deleted = redis.call('UNLINK', KEYS[1])
redis.call('UNLINK', KEYS[2], KEYS[3])

redis.call('INCR', KEYS[4])
redis.call('PEXPIRE', KEYS[4], ARGV[2])

return deleted
