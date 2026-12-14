# cache-remember

A Redis cache for Node.js inspired by Laravel's cache API, built directly on the official
[`redis`](https://www.npmjs.com/package/redis) client (node-redis 6) and AWS
ElastiCache for Redis OSS.

```js
import { Cache } from 'cache-remember';

// Tenant data: keys and tags are scoped to the tenant automatically
const course = await Cache.forTenant(tenantId)
  .tags([`course:${courseId}`])
  .remember(`course:${courseId}`, 300, () => Course.findByPk(courseId));

// Global data: no tenant
const plans = await Cache.remember('plans', 3600, () => Plan.findAll());
```

What you get:

- `get` / `set` / `has` / `forget` / `flush`, with TTLs in seconds and a cached `null` that is not a miss.
- `remember()` with **stampede protection** across all instances: a Redis lock with a renewable lease, so only one process runs the callback.
- **Cache tags** that work across instances, with atomic writes and invalidation in Lua.
- **Multi-tenancy** that keeps tenants apart by construction: `Cache.forTenant(id)`, or
  `Cache.tenant` from a per-request context, next to the global API.
- **Failure policies** (`fail-open` / `fail-closed`) and instrumentation events for any logger or metrics system.

Requirements: Node.js 22+, Redis 6+ / ElastiCache for Redis OSS 6+ with **cluster mode disabled**.

---

## 1. Installation

```bash
npm install cache-remember
```

Its only runtime dependency is `redis`.

### TypeScript

Type definitions are included; no `@types` package is needed. Values are typed from your callback,
and events from their names:

```ts
import { Cache, type CacheConfig } from 'cache-remember';

const course = await Cache.remember('course:101', 300, () => Course.findByPk(101));
//    ^? the callback's return type

const cached = await Cache.get<CourseDto>('course:101');   // CourseDto | undefined

Cache.on('lock:timeout', ({ key, waitedMs }) => logger.warn({ key, waitedMs }));
```

Cached values go through JSON (see [Basic cache operations](#5-basic-cache-operations)), so
type them as the plain data you cache: a `Date` field comes back as a string. `remember()`
and `get<T>()` do not check this for you.

The package is an ES module. TypeScript projects should use `"moduleResolution": "nodenext"`
(or `"bundler"`). With `nodenext`, CommonJS projects can import it too, on Node 22.12 or later;
with `node16`, they cannot.

## 2. Environment configuration

Configuration comes from environment variables, read on the **first cache operation**
(so `dotenv` can load first). Anything can be overridden in code:

```js
import { Cache } from 'cache-remember';

Cache.configure({
  prefix: 'quiz:',
  failurePolicy: 'fail-closed',
  logger: pinoLogger,
  redis: { commandTimeout: 1000 },
});
```

`configure()` must run before the first operation; later calls throw.

| Variable | Default | Meaning |
|---|---|---|
| `REDIS_HOST` | `127.0.0.1` | ElastiCache **primary endpoint** |
| `REDIS_PORT` | `6379` | |
| `REDIS_USERNAME` | – | RBAC user (leave empty for AUTH-token-only clusters) |
| `REDIS_PASSWORD` | – | RBAC password or AUTH token |
| `REDIS_TLS` | `true` | In-transit encryption. Set `false` for local Docker Redis |
| `REDIS_DB` | `0` | |
| `REDIS_CONNECT_TIMEOUT` | `5000` | ms per connection attempt |
| `REDIS_COMMAND_TIMEOUT` | `2000` | ms per command, also after it was sent |
| `REDIS_RECONNECT_BASE_DELAY` | `100` | ms, first reconnect backoff step |
| `REDIS_RECONNECT_MAX_DELAY` | `5000` | ms, reconnect backoff cap |
| `REDIS_PING_INTERVAL` | `30000` | ms keep-alive PING (0 = off) |
| `CACHE_PREFIX` | `app:` | Namespace for every key (see [Key layout](#key-layout)) |
| `CACHE_DEFAULT_TTL` | `300` | seconds, when a call gives no TTL |
| `CACHE_LOCK_TIMEOUT` | `10000` | ms `remember()` waits for another process's lock |
| `CACHE_LOCK_RETRY_DELAY` | `100` | ms, first lock-wait backoff step |
| `CACHE_LOCK_MAX_RETRY_DELAY` | `500` | ms, lock-wait backoff cap |
| `CACHE_LOCK_TTL` | `30000` | ms lock lease, renewed every third while the callback runs |
| `CACHE_FAILURE_POLICY` | `fail-open` | `fail-open` or `fail-closed` |
| `CACHE_ON_LOCK_TIMEOUT` | `throw` | `throw` or `stale` |
| `CACHE_STALE_TTL` | `0` | seconds a stale copy outlives its entry (for `stale`); 0 = off |
| `CACHE_MAX_TAGS_PER_ENTRY` | `10` | |
| `CACHE_TAG_FLUSH_BATCH_SIZE` | `500` | index members handled per Lua call during a tag flush |
| `CACHE_GENERATION_TTL` | `86400` | seconds invalidation counters are kept |
| `CACHE_TENANT_TAG` | `true` | tag every tenant entry with `tenant:<id>`, so `forTenant(id).flush()` works (see [Multi-tenancy](#8-multi-tenancy)) |

See [.env.example](.env.example).

Other options that exist only in code: `logger` (default `console`, `null` to disable),
`redis.socket` (extra node-redis socket options such as a CA bundle), and `client`
(reuse a node-redis client your app already owns; see [Sharing a client](#sharing-a-client)).

### Key layout

`CACHE_PREFIX` is the service namespace. The library adds its own segments after it:

```text
lms:cache:plans                    a global entry
lms:cache:tenant:10:course:101     a tenant entry (Cache.forTenant(10), key "course:101")
lms:tag:courses                    tag index (Sorted Set of entry keys)
lms:tag:tenant:10                  every entry of tenant 10 (with CACHE_TENANT_TAG)
lms:keytags:tenant:10:course:101   the entry's tags (Set; reverse index)
lms:lock:tenant:10:course:101      remember() lock
lms:stale:tenant:10:course:101     stale copy (only with CACHE_STALE_TTL)
lms:gen:...                        invalidation counters
```

So set `CACHE_PREFIX=lms:`, not `lms:cache:`. Give each service its own prefix
unless services are meant to share entries.

## 3. AWS ElastiCache setup

1. Create a **Redis OSS** replication group (7.x recommended) with **cluster mode disabled**.
   One primary and one or more replicas, with Multi-AZ and automatic failover on.
2. Turn on **in-transit encryption** (TLS). Turn on at-rest encryption too.
3. Authentication: prefer **RBAC** (a user group with a user per service). An AUTH token also works.
4. Put the cluster in private subnets. Its security group should allow 6379 only from the services' security groups.
5. Point `REDIS_HOST` at the **primary endpoint** (`master.<name>.xxxxxx.<region>.cache.amazonaws.com`).
   After a failover that DNS name moves to the new primary. The client reconnects on its own.
6. Set `maxmemory-policy` to `volatile-lru` or `allkeys-lru` in the parameter group. Every key
   this library writes has a TTL except the short-lived counters, which also expire.

Cluster mode **enabled** is not supported: the Lua scripts touch keys that would sit in
different hash slots.

## 4. TLS and authentication

```env
REDIS_HOST=master.lms-cache.abc123.aps1.cache.amazonaws.com
REDIS_PORT=6379
REDIS_TLS=true
REDIS_USERNAME=lms-api        # RBAC user; leave empty for an AUTH token
REDIS_PASSWORD=...            # from Secrets Manager / SSM, never committed
```

ElastiCache certificates are signed by Amazon's public CA, which Node trusts by default.
SNI is set from `REDIS_HOST` (it is skipped when the host is an IP address). For a
private CA, pass it in code:

```js
Cache.configure({ redis: { socket: { ca: readFileSync('/etc/ssl/redis-ca.pem') } } });
```

If the password is wrong, the client keeps retrying and reports each failure as a
`connection:error` event (`WRONGPASS`). It never exits the process.

## 5. Basic cache operations

```js
import { Cache } from 'cache-remember';

await Cache.set('course:101', course, 300);       // true when stored
await Cache.get('course:101');                    // value, or undefined on a miss
await Cache.get('course:101', defaultValue);      // or your default on a miss
await Cache.has('course:101');                    // true / false (agrees with get)
await Cache.forget('course:101');                 // true if an entry was deleted
await Cache.flush();                              // delete this namespace, returns entry count
```

Values:

- Anything JSON can hold. `null`, `false`, `0`, `''` and `[]` are cached and returned as hits.
- A cached `null` is a hit: `get('k', 'MISS')` returns `null`, and `has('k')` is `true`.
- `undefined` at the top level is stored as `null`.
- JSON rules apply inside objects. Dates come back as ISO strings, and model instances come back
  as plain objects (via `toJSON`). Cache plain data, not ORM instances you will call methods on.
- Values JSON cannot encode (BigInt, circular objects, functions) throw `SerializationError`,
  and nothing is stored.

Values are stored in a versioned envelope, `{"v":1,"d":<value>}`. Entries in an unknown
format version, or corrupt ones, are reported and treated as misses.

TTLs are whole seconds (`> 0`). Omit the TTL to use `CACHE_DEFAULT_TTL`. Keys and tags are
non-empty strings of up to 512 characters, without control characters. Keys and tags starting
with `tenant:` are reserved for [tenant data](#8-multi-tenancy) and rejected here.

`Cache.flush()` uses `SCAN` + `UNLINK`, never `KEYS` or `FLUSHDB`, and leaves locks alone.
It walks the keyspace, so keep it for deploys and maintenance, not request paths.
It deletes tenant entries too; to drop one tenant use `Cache.forTenant(id).flush()`.

## 6. Remember and stampede protection

```js
const course = await Cache.remember('course:101', 300, async () => {
  return await Course.findByPk(101);
});
```

How it works:

1. Read the key. On a hit, return it. The callback does not run.
2. On a miss, try `SET lms:lock:course:101 <crypto.randomUUID()> NX PX <CACHE_LOCK_TTL>`.
3. **Lock acquired:** this process is the owner.
   - It renews the lease every `CACHE_LOCK_TTL / 3` with a token-checked Lua script while the callback runs.
   - It records the key's, tags' and namespace's invalidation counters, then re-reads the key.
   - It runs the callback **once**.
   - It writes the result with a Lua script that checks, in the same atomic step, that it
     **still owns the lock** and that **nothing was invalidated** in the meantime.
   - It releases the lock in `finally` with a token-checked Lua script, also when the callback
     throws. The callback's error is then re-thrown.
4. **Lock held elsewhere:** wait with exponential backoff and jitter
   (`CACHE_LOCK_RETRY_DELAY` up to `CACHE_LOCK_MAX_RETRY_DELAY`), **re-read the key**, and
   retry the lock. Repeat until `CACHE_LOCK_TIMEOUT`.
5. **Timed out:** the callback is **not** run. `LockTimeoutError` is thrown, or, with
   `CACHE_ON_LOCK_TIMEOUT=stale`, a stale copy is returned if one exists.

The value returned on a miss is the value as a later hit would return it, so callers see
the same shape either way.

### When the lock is lost

The lock is lost if a renewal could not reach Redis for longer than the lease, or if the
lease expired during a long GC pause. In that case the owner **does not write**: the write
script sees the token no longer matches. The caller still gets the computed value. The
release never deletes another process's lock. A `lock:lost` event and a `write:skipped`
event (reason `lock-lost`) are emitted.

### Lock timeouts

```env
CACHE_ON_LOCK_TIMEOUT=stale
CACHE_STALE_TTL=600     # keep a copy for 10 minutes after each entry expires
```

With `stale`, each write also keeps a copy that outlives the entry by `CACHE_STALE_TTL`.
A caller that times out waiting gets that copy instead of an error. If there is no copy,
it still throws `LockTimeoutError`. `forget()` and tag flushes delete stale copies too,
so invalidated data is never served as stale.

In an HTTP handler, a `LockTimeoutError` is a good fit for `503` with `Retry-After`
(see [examples/express-app.js](examples/express-app.js)).

Tuning: after a process **crashes** while holding the lock, others wait for the lease to
run out. Renewal keeps a working owner's lock alive, so `CACHE_LOCK_TTL` can be short
(10–15 s) for faster recovery. Keep `CACHE_LOCK_TIMEOUT` above your slowest normal callback.

### Guarantees and limits

- **At most one callback run per lock ownership.** While a lock is held and renewed, no other
  instance runs the callback for that key.
- **No exactly-once guarantee.** A distributed lock cannot give one: a lease can expire during a
  network partition or long pause, and fail-open runs callbacks without a lock during outages.
  **Callbacks must be idempotent reads.** Do not send emails, charge payments or write rows inside them.
- `requireLock: true` makes a call never run its callback without the lock, even under fail-open:

  ```js
  await Cache.remember('report:monthly', 3600, buildReport, { requireLock: true });
  ```

## 7. Cache tags

```js
// Store under several tags
await Cache.tags(['courses', 'catalogue', 'course:101']).set('course:101', course, 300);

// Read: tags do not change the key, so both forms work
await Cache.get('course:101');
await Cache.tags(['courses']).get('course:101');

// Remember with stampede protection, registering the tags
await Cache.tags(['courses', 'course:101']).remember('course:101', 300, () => Course.findByPk(101));

// Invalidate everything carrying a tag
await Cache.tags(['course:101']).flush();               // returns entries deleted

// Several tags: UNION. Entries with ANY of the tags are deleted.
await Cache.tags(['courses', 'catalogue']).flush();
```

An entry belongs to the tags of its **latest** write. Re-tagging a key moves it, and an
untagged `set()` removes it from all tags. `forget(key)` removes the entry from every tag
index, using the reverse index.

### How it is stored

- `lms:tag:<tag>` is a **Sorted Set** of entry keys, scored by when each entry expires.
  Each write first prunes members that have already expired (`ZREMRANGEBYSCORE`). The index's
  own TTL is set to its longest-lived member, so idle tags disappear by themselves. Laravel's
  Redis tag store does the same; a plain Set cannot tell which members have expired.
- `lms:keytags:<key>` is a Set of the entry's tag names, with the entry's TTL. `forget()` and
  tag flushes use it to remove the entry from all of its tags.
- Nothing ever scans the database to find tagged entries.

### Concurrency semantics

All operations below are single Lua scripts, so Redis runs each one atomically.

| Operation | Atomic step |
|---|---|
| `set` / tagged `set` | write the entry, remove it from its old tags, add it to its new tags, update the reverse index |
| `forget` | delete the entry, its stale copy and all its tag memberships, and bump the key's counter |
| tag `flush` | bump the tags' counters, then for each member: delete the entry, remove it from **all** its tags, bump its counter |

What that means for the race in the requirements ("A writes a tagged entry while B flushes the tag"):

- **`set` vs `flush`:** a write is entirely before or entirely after the flush. Before means the
  flush deletes it. After means it is a new write and stays, correctly. No entry is ever left live
  but missing from its tag index, so a later flush always finds it. The test suite checks this
  under heavy interleaving.
- **`remember` vs `flush`/`forget`:** the dangerous case is a callback that **read the database
  before** an invalidation and **writes after** it. That would bring back invalidated data.
  `remember()` records invalidation counters (per key, per tag and for the namespace) before
  running the callback. The write script compares them atomically and skips the write if any
  changed (`write:skipped`, reason `invalidated`). The counters expire after `CACHE_GENERATION_TTL`.
  A callback that runs longer than that is not cached at all, so an expired counter can never hide
  an invalidation.
- **Plain `set` has no such guard.** It stores what you give it; last writer wins. If you compute
  a value yourself and then `set()` it, an invalidation in between is not detected. Use `remember()`
  for read-through caching.
- **Large tags.** A flush handles at most `CACHE_TAG_FLUSH_BATCH_SIZE` members per Lua call, so it
  never blocks Redis for long. A tag with fewer members is flushed in **one atomic step**. For a
  larger tag, each batch is atomic but the whole flush is not: entries in later batches remain
  readable for a few milliseconds. The counters are bumped in the first batch, so in-flight
  `remember()` calls still cannot write old values back.
- **Order your writes:** update the database **first**, then invalidate. The reverse order leaves
  a window where a reader can cache the old row again.

## 8. Multi-tenancy

Global data (plans, feature flags, catalogues) uses the `Cache` API as shown above. Tenant
data uses the same API through a **tenant view**, which scopes every key and tag to the tenant:

```js
const cache = Cache.forTenant(req.user.tenantId);

await cache.remember('course:101', 300, () => Course.findByPk(101));  // tenant:10:course:101
await cache.get('course:101');
await cache.tags(['course:101']).flush();   // tag tenant:10:course:101: this tenant only
await cache.flush();                        // every entry of this tenant, nothing else

await Cache.get('plans');                   // global, unchanged
```

A view is immutable and costs nothing to create (no I/O), so make one per request.

### Per-request context

Instead of passing the view around, set the tenant once per request and use `Cache.tenant`:

```js
app.use(express.json());
app.use(authenticate);
app.use((req, res, next) => Cache.runWithTenant(req.user.tenantId, next));

// anywhere below, including services several calls deep:
await Cache.tenant.remember('course:101', 300, () => Course.findByPk(101));
Cache.currentTenantId;   // 10, or undefined outside a tenant context
```

This uses Node's `AsyncLocalStorage`, so the tenant follows the request across `await`s,
timers and promise chains, and **concurrent requests never see each other's tenant**. Outside
`runWithTenant()` (a background job, a script), `Cache.tenant` **throws** `CacheValidationError`.
It never falls back to global data. Use `Cache.runWithTenant(id, fn)` or `Cache.forTenant(id)` there.

Register the middleware **after** body parsing and authentication. Middleware that reads the
request stream after it can lose the context.

There is deliberately no `Cache.setTenant(id)`. `Cache` is shared by every request in the
process, so a tenant stored on it would be overwritten by the next request during any `await`,
and one tenant's data would be written under another's key.

### How tenants are kept apart

- **Keys are always scoped.** `forTenant(10)` stores key `course:101` as `tenant:10:course:101`.
  This is not optional: tags do not change the key, so tags alone could not keep two tenants'
  `course:101` apart.
- **Tags are always scoped.** `forTenant(10).tags(['course:101'])` uses tag
  `tenant:10:course:101`, so flushing it never touches another tenant's course 101.
- **The `tenant:` segment is reserved.** The global API rejects keys and tags starting with
  `tenant:`, so global code cannot read, write or flush tenant data by spelling out its key.
  Tenant views reject them too, because they scope keys themselves.
- **Tenant ids are URI-encoded**, so an id containing `:` cannot reach another tenant
  (`"10:course"` becomes `10%3Acourse`). Ids can be non-empty strings, finite numbers or bigints.
- **Take the tenant id from the authenticated session**, never from request input. The cache
  keeps tenants apart; it does not decide who may act as which tenant.

### The tenant tag

With `CACHE_TENANT_TAG=true` (the default), every tenant entry also carries the tag `tenant:<id>`.
That is what makes `forTenant(id).flush()` one targeted call (offboarding, imports, migrations).
It does not count towards `CACHE_MAX_TAGS_PER_ENTRY`.

The cost is one sorted-set index per tenant, listing all its live entries and updated on every
write. A flush of a tenant with more than `CACHE_TAG_FLUSH_BATCH_SIZE` entries runs in batches
(see [Concurrency semantics](#concurrency-semantics)). If you never drop a whole tenant, set
`CACHE_TENANT_TAG=false`. `forTenant(id).flush()` then throws instead of scanning the keyspace.

### Building keys

`Cache.key()` builds a key from parts, URI-encoding each one, and works for global and tenant keys alike:

```js
Cache.key('course', 101);                         // "course:101"
Cache.forTenant(10).get(Cache.key('course', 101)) // stored as "tenant:10:course:101"
```

Its first part cannot be `tenant`. It no longer takes `{ tenantId }`: use `forTenant()`.

## 9. Failure policies

| | `fail-open` (default) | `fail-closed` |
|---|---|---|
| `get` | reports the error, returns the miss/default | throws |
| `has` | reports, returns `false` | throws |
| `set` | reports, returns `false` | throws |
| `remember` | reports, runs the callback **without caching or locking** | throws; the callback does not run |
| `forget`, `tags().flush()`, `flush()` | **throws** | throws |
| lock timeout | `LockTimeoutError` (or stale) | `LockTimeoutError` (or stale) |
| invalid argument / unserializable value | throws | throws |

- **Invalidations always throw**, whatever the policy. A delete that failed must not look like it
  worked, or stale data would be served after the cache recovers. Catch the error if your write
  path should continue, and decide there (retry, shorten TTLs, alert).
- **Fail-open `remember()` during an outage:** every request runs its callback, so the database
  takes the full load and the same callback can run many times concurrently. Size the database
  for it, or use `requireLock: true` / `fail-closed` where that is not acceptable.
- A lock timeout is never "failed open": the callback never runs without the lock because of contention.
- Nothing is swallowed silently. Each failure emits an `error` event and is logged through `logger`.

Error classes (all extend `CacheError`, and each has a `code`):

| Class | `code` | When |
|---|---|---|
| `CacheConnectionError` | `CACHE_CONNECTION` | Redis unreachable, offline, closed, or the command timed out |
| `CacheError` | `CACHE_ERROR` | Redis replied with an error (OOM, NOPERM, ...) |
| `SerializationError` | `CACHE_SERIALIZATION` | the value cannot be encoded |
| `CacheValidationError` | `CACHE_VALIDATION` | bad key, tag, TTL or callback |
| `LockTimeoutError` | `CACHE_LOCK_TIMEOUT` | `remember()` waited `CACHE_LOCK_TIMEOUT` (has `key`, `waitedMs`) |

### Connection behaviour

- One connection per process, shared by every operation. It is created on first use.
- The first operations after boot wait for the first connection attempt, at most
  `REDIS_CONNECT_TIMEOUT`. After that, a down Redis **fails fast**: commands are not queued while
  disconnected, and each command times out after `REDIS_COMMAND_TIMEOUT`.
- Reconnects forever with exponential backoff and full jitter, capped at `REDIS_RECONNECT_MAX_DELAY`.
  It never exits the process.
- `await Cache.connect({ timeoutMs })` connects and waits for Redis. Use it at startup if a service
  should not take traffic without its cache. It throws `CacheConnectionError` on timeout, while
  connecting continues in the background.

### Sharing a client

If a service already has a node-redis client (for example, for presence tracking), the cache can use it:

```js
Cache.configure({ client: existingClient });
```

The cache never connects or closes a client it was given. Create that client with
`disableOfflineQueue: true` and a command timeout, or outages will make cache calls hang
instead of failing fast.

## 10. Graceful shutdown

Close the cache **after** the HTTP server has drained:

```js
process.once('SIGTERM', () => {
  server.close(async () => {
    await Cache.disconnect();   // waits for in-flight replies (5 s max), then closes
    process.exit(0);
  });
});
```

If the service has no lifecycle code of its own, the cache can do it:

```js
Cache.installShutdownHandlers();   // SIGTERM + SIGINT
```

This registers **one** handler per signal per process, however many times it is called or the
package is imported (the registry lives on `globalThis`). On a signal it disconnects every cache
that registered. Then, if no other handler is listening, it re-raises the signal so Node exits as
usual. If your app has its own handler, that handler stays in charge of exiting.

`disconnect()` is idempotent. Lock-renewal timers are `unref()`'d and cleared in `finally`, so the
cache never keeps a process alive.

## 11. Monitoring and observability

Subscribe to events. The library depends on no logging or metrics package:

```js
Cache.on('hit', ({ key }) => metrics.increment('cache.hit'));
Cache.on('miss', ({ key }) => metrics.increment('cache.miss'));
Cache.on('lock:timeout', ({ key, waitedMs }) => logger.warn({ key, waitedMs }, 'cache lock timeout'));
Cache.on('tag:flush', ({ tags, count }) => logger.info({ tags, count }, 'cache invalidated'));

// Everything, e.g. for OpenTelemetry span events or a Prometheus counter by name
const off = Cache.on('*', (event, payload) => counter.add(1, { event }));
off(); // unsubscribe
```

| Event | Payload |
|---|---|
| `hit`, `miss` | `{ key }`, exactly one per `get()` / `remember()` call (a value found after waiting for a lock counts as a miss) |
| `set` | `{ key, ttl, tags }` |
| `delete` | `{ key, deleted }` |
| `flush` | `{ count }` |
| `tag:flush` | `{ tags, count }` (count = entries invalidated) |
| `error` | `{ op, key, error }` |
| `lock:acquired` | `{ key, waitedMs }` |
| `lock:contention` | `{ key }`, once per `remember()` call that had to wait |
| `lock:timeout` | `{ key, waitedMs }` |
| `lock:renewal-failed` | `{ key, error }` |
| `lock:lost` | `{ key }` |
| `write:skipped` | `{ key, reason: 'invalidated' \| 'lock-lost' \| 'callback-too-slow' }` |
| `remember:uncached` | `{ key }`, when fail-open ran a callback without Redis |
| `stale:served` | `{ key }` |
| `connection:ready` / `connection:reconnecting` / `connection:end` | `{}` |
| `connection:error` | `{ error }` |

Events from tenant calls (`forTenant()`, `Cache.tenant`) also carry `tenantId`, and their `key` is
the stored key (`tenant:10:course:101`), so metrics can be broken down by tenant.

Listener errors are caught and logged, so a broken metrics hook never breaks a request.

`logger` (default `console`) receives `warn(obj, msg)` for operation errors, connection errors and
lock problems. Pino and Winston loggers fit directly: `Cache.configure({ logger: pino() })`.
Use `logger: null` to rely on events only.

Useful alerts: hit ratio (`hit / (hit + miss)`), a rise in `lock:timeout` or `remember:uncached`,
and any `lock:lost`.

## 12. Production recommendations

- **Use one prefix per service**, for example `lms:`, `quiz:` or `bff:`, unless services intentionally share entries.
- **Scope tenant data with `forTenant()` / `Cache.tenant`**, taking the id from the authenticated session.
- **Set short-ish TTLs** even with tag invalidation. A TTL bounds the damage of any missed invalidation.
- **Write the DB first, then invalidate.** Use `remember()` rather than read-then-`set()`.
- **Cache small, plain values.** Large values (> 100 KB) slow every instance; cache IDs or summaries instead.
- **Keep callbacks idempotent and fast.** `CACHE_LOCK_TIMEOUT` must exceed the slowest normal callback.
- **Choose the policy per service.** `fail-open` suits read-mostly APIs that can survive on the
  database. `fail-closed` suits services where Redis is load-bearing.
- **Treat `forget`/`flush` errors** as real failures in write paths: log them, alert on them, and consider retrying.
- **Keep `Cache.flush()` out of request paths.** It walks the keyspace.
- **Monitor ElastiCache** `CurrConnections`, `EngineCPUUtilization`, `Evictions`, `ReplicationLag`
  and `DatabaseMemoryUsagePercentage`. With per-process connections, expect
  `instances × services` connections.
- **Store credentials in Secrets Manager or SSM.** Use RBAC with one user per service and the
  narrowest key pattern (`~lms:*`). The user needs `EVAL`/`EVALSHA`, `SCAN`, `UNLINK` and the string,
  set and sorted-set commands.
- **Upgrades:** the stored format is versioned (`v`). A future format change makes old entries
  read as misses, never as errors.

---

## Local development and tests

```bash
npm install
npm run redis:up          # Redis 7.2 on :6390 (ACL user) and a TLS Redis on :6391
npm test                  # unit + integration
npm run test:unit         # no Redis needed
npm run redis:down
```

The integration tests run against real Redis: concurrent `remember()` across several instances,
lock expiry, renewal and theft, lock timeouts, stale fallback, write/flush races, cross-instance
invalidation, outages and reconnection (through a TCP proxy the tests can cut), command timeouts,
ACL auth and TLS. Only the lock-renewal unit tests use a fake driver.

`examples/express-app.js` is a runnable LMS course service:

```bash
npm run redis:up
REDIS_PORT=6390 REDIS_TLS=false CACHE_PREFIX=lms-example: npm run example
```

## Releasing

CI ([.github/workflows/ci.yml](.github/workflows/ci.yml)) runs the unit and integration tests on
Node 22 and 24 for every push to `main` and every pull request.

Releases are automated with [release-please](https://github.com/googleapis/release-please)
([.github/workflows/release.yml](.github/workflows/release.yml)). It reads
[Conventional Commit](https://www.conventionalcommits.org/) messages:

| Commit message | Release (while the version is 0.x) |
|---|---|
| `fix: release the lock on timeout` | patch: 0.1.0 → 0.1.1 |
| `feat: add Cache.many()` | minor: 0.1.0 → 0.2.0 |
| `feat!: rename forTenant()`, or a `BREAKING CHANGE:` footer | minor: 0.1.0 → 0.2.0 (major once at 1.0.0) |
| `docs:`, `test:`, `ci:`, `chore:`, `refactor:` | no release |

On each push to `main`, release-please opens or updates a **release pull request** that bumps
`package.json` and writes `CHANGELOG.md`. Nothing is published until you **merge that pull request**.
Then it tags `vX.Y.Z`, creates a GitHub release, runs the full test suite and publishes to npm
with [provenance](https://docs.npmjs.com/generating-provenance-statements) through npm trusted
publishing (no token). Pre-release versions are published under the `next` dist-tag.

If you squash-merge pull requests, the pull request title becomes the commit message, so write
the title as a Conventional Commit.

## Project layout

```text
src/
  index.js                     exports Cache (singleton), createCache, errors
  Cache.js                     the facade
  config.js                    env + overrides, validation
  connection/RedisConnection.js  one client per process, TLS, auth, backoff, shutdown
  drivers/RedisDriver.js       Redis commands, EVALSHA with EVAL fallback, error mapping
  features/Remember.js         stampede-protected remember()
  features/CacheLock.js        token lock with renewable lease
  features/CacheTags.js        Cache.tags(...)
  features/TenantCache.js      Cache.forTenant(id) / Cache.tenant
  scripts/*.lua                atomic write, delete, tag flush, lock release/refresh
  utils/KeyGenerator.js        key layout, Cache.key()
  utils/Serializer.js          versioned JSON envelope
  errors/                      CacheError family, LockTimeoutError
```

## Contributing

Contributions are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, tests and the pull
request title format, and the [Code of Conduct](CODE_OF_CONDUCT.md). Report security problems
privately as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE) © Satheesh
