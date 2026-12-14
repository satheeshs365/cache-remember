import { AsyncLocalStorage } from 'node:async_hooks';
import { loadConfig } from './config.js';
import { RedisConnection } from './connection/RedisConnection.js';
import { RedisDriver } from './drivers/RedisDriver.js';
import { CacheError, CacheValidationError, SerializationError } from './errors/CacheError.js';
import { INTERNAL, scopeTags, TaggedCache } from './features/CacheTags.js';
import { TenantCache } from './features/TenantCache.js';
import { remember } from './features/Remember.js';
import { buildKey, GLOBAL_SCOPE, KeyGenerator, tenantScope } from './utils/KeyGenerator.js';
import { Serializer } from './utils/Serializer.js';

/**
 * @typedef {object} CacheCore  internals shared with the features
 * @property {import('./config.js').CacheConfig} config
 * @property {KeyGenerator} keys
 * @property {RedisDriver} driver
 * @property {RedisConnection} connection
 * @property {(event: string, payload: object) => void} emit
 * @property {(op: string, key: string|undefined, error: unknown) => void} report
 * @property {(key: string) => Promise<{ hit: boolean, value?: unknown }>} read
 * @property {(key: string) => Promise<{ hit: boolean, value?: unknown }>} readStale
 * @property {(key: string, payload: string, ttl: number, tags: string[], guard?: WriteGuard) => Promise<number>} write
 */

/**
 * @typedef {object} WriteGuard
 * @property {string} lockKey
 * @property {string} token
 * @property {string[]} genKeys
 * @property {string[]} expected
 */

/** @typedef {import('./utils/KeyGenerator.js').Scope} Scope */

/**
 * Event names passed to listeners:
 *   hit, miss, set, delete, error, write:skipped, remember:uncached,
 *   lock:acquired, lock:contention, lock:timeout, lock:renewal-failed, lock:lost,
 *   stale:served, tag:flush, flush,
 *   connection:ready, connection:reconnecting, connection:error, connection:end
 * Listen to "*" to receive (eventName, payload) for every event.
 * Events from tenant-scoped calls carry `tenantId` in the payload.
 */

/**
 * Laravel-style cache over Redis. Use the shared `Cache` instance exported by
 * the package; construct your own only for tests or a second namespace.
 *
 * Global data: Cache.get/set/remember/... with plain keys.
 * Tenant data: Cache.forTenant(id).get/set/remember/..., or Cache.tenant.*
 * inside Cache.runWithTenant(id, fn). Keys and tags starting with "tenant:"
 * are reserved for the tenant API and rejected by the global one.
 */
export class CacheManager {
  /** @type {Partial<import('./config.js').CacheConfig>} */
  #overrides;
  /** @type {CacheCore | null} */
  #core = null;
  /** @type {Map<string, Set<Function>>} */
  #listeners = new Map();
  /** @type {AsyncLocalStorage<TenantCache>} */
  #tenantContext = new AsyncLocalStorage();

  /** @param {Partial<import('./config.js').CacheConfig>} [overrides] */
  constructor(overrides = {}) {
    this.#overrides = overrides;
    // Used by TaggedCache and TenantCache. Keys and tags reaching these are
    // already validated and scoped.
    this[INTERNAL] = {
      get: (scope, key, defaultValue) => this.#get(scope, key, defaultValue),
      has: (scope, key) => this.#has(scope, key),
      set: (scope, key, value, ttl, tags) => this.#set(scope, key, value, ttl, tags),
      forget: (scope, key) => this.#forget(scope, key),
      remember: (scope, key, ttl, callback, options) => this.#remember(scope, key, ttl, callback, options),
      flushTags: (scope, tags) => this.#flushTags(scope, tags),
      entryTags: (scope, tags) => this.#entryTags(scope, tags),
      tenantTagEnabled: () => this.#getCore().config.tenantTag,
    };
  }

  /**
   * Override configuration (merged over environment variables). Call before
   * the first cache operation; calling it later throws.
   * @param {Partial<import('./config.js').CacheConfig>} overrides
   * @returns {this}
   */
  configure(overrides) {
    if (this.#core) {
      throw new CacheError('Cache.configure() must be called before the first cache operation');
    }
    this.#overrides = { ...this.#overrides, ...overrides, redis: { ...this.#overrides.redis, ...overrides.redis } };
    return this;
  }

  /**
   * Subscribe to an instrumentation event. Listener errors are caught and
   * logged; they never break cache calls.
   *   Cache.on('lock:timeout', ({ key, waitedMs }) => ...)
   * @template {import('./types.js').CacheEventName} E
   * @overload
   * @param {E} event
   * @param {(payload: import('./types.js').CacheEventMap[E]) => unknown} listener
   * @returns {() => void} unsubscribe
   */
  /**
   * Subscribe to every event: the listener gets (eventName, payload).
   *   Cache.on('*', (event, payload) => metrics.increment(`cache.${event}`))
   * @overload
   * @param {'*'} event
   * @param {(...args: import('./types.js').CacheEventArgs) => unknown} listener
   * @returns {() => void} unsubscribe
   */
  /**
   * @param {string} event
   * @param {Function} listener
   * @returns {() => void}
   */
  on(event, listener) {
    if (!this.#listeners.has(event)) this.#listeners.set(event, new Set());
    this.#listeners.get(event).add(listener);
    return () => this.#listeners.get(event)?.delete(listener);
  }

  /**
   * Build a key from parts. Works for global and tenant keys alike; scope a
   * key to a tenant with Cache.forTenant(id), not here.
   *   Cache.key('course', 101)              -> "course:101"
   *   Cache.key('course', 101, 'chapters')  -> "course:101:chapters"
   * @param {...(string|number)} parts
   * @returns {string}
   */
  key(...parts) {
    const last = parts.at(-1);
    if (last !== null && typeof last === 'object') {
      throw new CacheValidationError(
        'Cache.key() takes only key parts. Scope keys to a tenant with Cache.forTenant(id) instead of { tenantId }',
      );
    }
    return buildKey(/** @type {Array<string|number>} */ (parts));
  }

  // ---------------------------------------------------------------- tenancy

  /**
   * The cache scoped to one tenant: keys, tags and flush() apply only to it.
   * Cheap and immutable; create one per request.
   *   const cache = Cache.forTenant(req.user.tenantId);
   *   await cache.remember('course:101', 300, () => ...);  // "tenant:<id>:course:101"
   * @param {string|number|bigint} tenantId  take it from the authenticated session, not from request input
   * @returns {TenantCache}
   */
  forTenant(tenantId) {
    return new TenantCache(this, tenantScope(tenantId));
  }

  /**
   * Run fn with tenantId as the current tenant, so Cache.tenant inside it
   * (across awaits, timers and promise chains) is Cache.forTenant(tenantId).
   * Uses AsyncLocalStorage: concurrent requests each see their own tenant.
   *   app.use((req, res, next) => Cache.runWithTenant(req.user.tenantId, next));
   * @template T
   * @param {string|number|bigint} tenantId
   * @param {() => T} fn
   * @returns {T} what fn returns
   */
  runWithTenant(tenantId, fn) {
    if (typeof fn !== 'function') {
      throw new CacheValidationError('runWithTenant() needs a function to run');
    }
    return this.#tenantContext.run(this.forTenant(tenantId), fn);
  }

  /**
   * The cache scoped to the current tenant (see runWithTenant). Throws
   * CacheValidationError outside a tenant context: it never falls back to
   * global data.
   * @returns {TenantCache}
   */
  get tenant() {
    const current = this.#tenantContext.getStore();
    if (!current) {
      throw new CacheValidationError(
        'No tenant in the current context: call Cache.tenant inside Cache.runWithTenant(id, fn), or use Cache.forTenant(id)',
      );
    }
    return current;
  }

  /** @returns {string|number|bigint|undefined} the current tenant id (see runWithTenant), or undefined */
  get currentTenantId() {
    return this.#tenantContext.getStore()?.tenantId;
  }

  // ---------------------------------------------------------------- global API

  /**
   * Read a value (a cached null is returned as null). On a miss: undefined.
   * Name the type you expect: `await Cache.get<Course>('course:101')`.
   * @template [T=unknown]
   * @overload
   * @param {string} key
   * @returns {Promise<T | undefined>}
   */
  /**
   * Read a value (a cached null is returned as null). On a miss: defaultValue.
   * @template T
   * @overload
   * @param {string} key
   * @param {T} defaultValue
   * @returns {Promise<T>}
   */
  /**
   * @param {string} key
   * @param {unknown} [defaultValue]
   * @returns {Promise<unknown>}
   */
  async get(key, defaultValue = undefined) {
    return this.#get(GLOBAL_SCOPE, GLOBAL_SCOPE.key(key), defaultValue);
  }

  /**
   * Store a value.
   * @param {string} key
   * @param {unknown} value  any JSON-serializable value; undefined is stored as null
   * @param {number} [ttl]   seconds, default CACHE_DEFAULT_TTL
   * @returns {Promise<boolean>} true when stored; false only under fail-open when Redis failed
   * @throws {SerializationError} when the value cannot be serialized (any policy)
   */
  async set(key, value, ttl) {
    return this.#set(GLOBAL_SCOPE, GLOBAL_SCOPE.key(key), value, ttl, []);
  }

  /**
   * Whether a live entry exists (a cached null counts). Agrees with get():
   * a corrupt or unknown-version entry is not counted.
   * @param {string} key
   * @returns {Promise<boolean>} false also under fail-open when Redis failed
   */
  async has(key) {
    return this.#has(GLOBAL_SCOPE, GLOBAL_SCOPE.key(key));
  }

  /**
   * Delete an entry, its stale copy and its tag memberships, atomically.
   * Invalidation errors are always thrown, whatever the failure policy: a
   * failed delete must never look like a successful one.
   * @param {string} key
   * @returns {Promise<boolean>} true when a live entry was deleted, false when there was none
   */
  async forget(key) {
    return this.#forget(GLOBAL_SCOPE, GLOBAL_SCOPE.key(key));
  }

  /**
   * Get the value, or compute it once across all instances and cache it.
   * See features/Remember.js for the full protocol.
   *
   * @template T
   * @param {string} key
   * @param {number|null|undefined} ttl  seconds; null/undefined = CACHE_DEFAULT_TTL
   * @param {() => T | Promise<T>} callback  must be idempotent: locks reduce duplicate runs, they cannot prevent them
   * @param {{ requireLock?: boolean }} [options]  requireLock: never run the callback without the lock, even under fail-open
   * @returns {Promise<T>} the value as a cache hit returns it: JSON rules apply, so a Date comes back as a string
   * @throws {LockTimeoutError} when another process held the lock past lockTimeout and no stale copy was usable
   */
  async remember(key, ttl, callback, options = {}) {
    return this.#remember(GLOBAL_SCOPE, GLOBAL_SCOPE.key(key), ttl, callback, {
      requireLock: options.requireLock,
      tags: [],
    });
  }

  /**
   * Scope operations to global tags.
   * @param {string | string[]} tags
   * @returns {TaggedCache}
   */
  tags(tags) {
    return new TaggedCache(this, GLOBAL_SCOPE, scopeTags(tags, GLOBAL_SCOPE));
  }

  /**
   * Delete every entry in this namespace (CACHE_PREFIX), global and tenant
   * alike, using SCAN + UNLINK (never KEYS/FLUSHDB). Locks are left alone.
   * Not atomic: it walks the keyspace, so keep it for deploys and
   * maintenance, not request paths. In-flight remember() calls will not
   * write back older values. To drop one tenant use Cache.forTenant(id).flush().
   * @returns {Promise<number>} number of entries deleted
   */
  async flush() {
    const core = this.#getCore();
    const k = core.keys;
    const kinds = [k.entryPrefix, k.stalePrefix, k.reversePrefix, k.tagPrefix];
    let entries = 0;
    try {
      await core.driver.bumpGeneration(k.allGenKey, core.config.generationTtl * 1000);
      await core.driver.scanUnlink(`${escapeGlob(k.prefix)}*`, (redisKey) => {
        if (redisKey.startsWith(k.entryPrefix)) entries++;
        return kinds.some((p) => redisKey.startsWith(p));
      });
    } catch (error) {
      core.report('flush', undefined, error);
      throw error;
    }
    core.emit('flush', { count: entries });
    return entries;
  }

  /**
   * Connect now and wait until Redis is ready. Optional: the first operation
   * connects in the background anyway.
   * @param {{ timeoutMs?: number }} [options]
   * @throws {import('./errors/CacheError.js').CacheConnectionError} when not ready in time
   */
  async connect(options) {
    await this.#getCore().connection.connect(options);
  }

  /** @returns {boolean} whether the Redis connection is ready */
  get isReady() {
    return Boolean(this.#core?.connection.isReady);
  }

  /**
   * Close the Redis connection gracefully. Later operations fail with
   * CacheConnectionError (handled per the failure policy). Idempotent.
   * @param {{ timeoutMs?: number }} [options]
   */
  async disconnect(options) {
    if (!this.#core) return;
    await this.#core.connection.disconnect(options);
  }

  /**
   * Disconnect this cache when the process receives SIGTERM or SIGINT.
   * Registered once per process, however many times it is called or the
   * package is imported. After disconnecting, if no other handler is listening
   * for that signal, the signal is re-raised so Node's default exit happens;
   * if your app has its own handler, it stays in charge of exiting.
   * @param {{ signals?: NodeJS.Signals[], timeoutMs?: number }} [options]
   */
  installShutdownHandlers(options = {}) {
    installShutdownHandlers(this, options);
  }

  // ---------------------------------------------------------------- internals
  // Keys and tags passed in here are already validated and scoped.

  /** @param {Scope} scope @param {string} key @param {unknown} defaultValue */
  async #get(scope, key, defaultValue) {
    const core = this.#coreFor(scope);
    try {
      const lookup = await core.read(key);
      if (lookup.hit) {
        core.emit('hit', { key });
        return lookup.value;
      }
      core.emit('miss', { key });
      return defaultValue;
    } catch (error) {
      this.#fail(core, 'get', key, error);
      return defaultValue;
    }
  }

  /** @param {Scope} scope @param {string} key */
  async #has(scope, key) {
    const core = this.#coreFor(scope);
    try {
      return (await core.read(key)).hit;
    } catch (error) {
      this.#fail(core, 'has', key, error);
      return false;
    }
  }

  /** @param {Scope} scope @param {string} key @param {unknown} value @param {unknown} ttl @param {string[]} tags */
  async #set(scope, key, value, ttl, tags) {
    const core = this.#coreFor(scope);
    const seconds = resolveTtl(ttl, core.config.defaultTtl);
    const payload = Serializer.serialize(value);
    try {
      await core.write(key, payload, seconds, tags);
      core.emit('set', { key, ttl: seconds, tags });
      return true;
    } catch (error) {
      this.#fail(core, 'set', key, error);
      return false;
    }
  }

  /** @param {Scope} scope @param {string} key */
  async #forget(scope, key) {
    const core = this.#coreFor(scope);
    const k = core.keys;
    try {
      const deleted = await core.driver.script(
        'cache-delete',
        [k.entry(key), k.reverse(key), k.stale(key), k.keyGen(key)],
        [k.tagPrefix, String(core.config.generationTtl * 1000)],
      );
      core.emit('delete', { key, deleted: deleted === 1 });
      return deleted === 1;
    } catch (error) {
      core.report('forget', key, error);
      throw error;
    }
  }

  /**
   * @param {Scope} scope
   * @param {string} key
   * @param {unknown} ttl
   * @param {Function} callback
   * @param {{ tags: string[], requireLock?: boolean }} options  tags as returned by #entryTags
   */
  async #remember(scope, key, ttl, callback, options) {
    if (typeof callback !== 'function') {
      throw new CacheValidationError('remember() callback must be a function');
    }
    const core = this.#coreFor(scope);
    return remember(core, key, resolveTtl(ttl, core.config.defaultTtl), callback, {
      tags: options.tags,
      requireLock: Boolean(options.requireLock),
    });
  }

  /**
   * The tags an entry is written with: the caller's (already scoped) tags,
   * plus "tenant:<id>" for tenant entries when tenantTag is on. The tenant
   * tag does not count towards maxTagsPerEntry.
   * @param {Scope} scope
   * @param {string[]} tags
   * @returns {string[]}
   */
  #entryTags(scope, tags) {
    const { config } = this.#getCore();
    if (tags.length > config.maxTagsPerEntry) {
      throw new CacheValidationError(`An entry may have at most ${config.maxTagsPerEntry} tags, got ${tags.length}`);
    }
    return scope.tenantTag !== undefined && config.tenantTag ? [...tags, scope.tenantTag] : tags;
  }

  /** @param {Scope} scope @param {string[]} tags */
  async #flushTags(scope, tags) {
    const core = this.#coreFor(scope);
    const k = core.keys;
    const keys = [...tags.map((t) => k.tag(t)), ...tags.map((t) => k.tagGen(t))];
    const baseArgs = [
      String(tags.length),
      String(core.config.tagFlushBatchSize),
      k.entryPrefix,
      k.reversePrefix,
      k.stalePrefix,
      k.tagPrefix,
      k.keyGenPrefix,
      String(core.config.generationTtl * 1000),
    ];
    let count = 0;
    try {
      let first = true;
      let remaining;
      // Each call is atomic and handles at most tagFlushBatchSize members.
      // Bounded so that a tag being written faster than it is flushed cannot loop forever.
      for (let round = 0; round < 10_000 && (first || remaining > 0); round++) {
        const [deleted, left] = await core.driver.script('tag-flush', keys, [...baseArgs, first ? '1' : '0']);
        count += Number(deleted);
        remaining = Number(left);
        first = false;
      }
    } catch (error) {
      core.report('tag-flush', undefined, error);
      throw error;
    }
    core.emit('tag:flush', { tags, count });
    return count;
  }

  /** Apply the failure policy to an error from a read or write. */
  #fail(core, op, key, error) {
    core.report(op, key, error);
    if (!(error instanceof CacheError) || error instanceof CacheValidationError) throw error;
    if (core.config.failurePolicy === 'fail-closed') throw error;
  }

  /**
   * The core for a scope: for a tenant, every event it emits (including
   * those from remember() and the lock) carries the tenantId.
   * @param {Scope} scope
   * @returns {CacheCore}
   */
  #coreFor(scope) {
    const core = this.#getCore();
    if (scope.tenantId === undefined) return core;
    const { tenantId } = scope;
    const emit = (event, payload) => core.emit(event, { ...payload, tenantId });
    /** @type {CacheCore} */
    const scoped = {
      ...core,
      emit,
      report: (op, key, error) => emit('error', { op, key, error }),
      read: (key) => this.#decode(scoped, key, core.driver.get(core.keys.entry(key))),
      readStale: (key) => this.#decode(scoped, key, core.driver.get(core.keys.stale(key))),
    };
    return scoped;
  }

  /** @returns {CacheCore} */
  #getCore() {
    if (this.#core) return this.#core;

    const config = loadConfig(this.#overrides);
    const keys = new KeyGenerator(config.prefix);
    const emit = (event, payload) => this.#emit(event, payload);
    const connection = new RedisConnection(config, emit);
    const driver = new RedisDriver(connection, keys);

    /** @type {CacheCore} */
    const core = {
      config,
      keys,
      driver,
      connection,
      emit,
      report: (op, key, error) => emit('error', { op, key, error }),
      read: (key) => this.#decode(core, key, driver.get(keys.entry(key))),
      readStale: (key) => this.#decode(core, key, driver.get(keys.stale(key))),
      write: (key, payload, ttl, tags, guard) => write(core, key, payload, ttl, tags, guard),
    };
    this.#core = core;
    return core;
  }

  /**
   * A corrupt or unknown-version entry is reported and treated as a miss, so
   * the next write replaces it.
   * @param {CacheCore} core
   * @param {string} key
   * @param {Promise<string|null>} pending
   */
  async #decode(core, key, pending) {
    const raw = await pending;
    if (raw === null) return { hit: false };
    try {
      const decoded = Serializer.deserialize(raw);
      return decoded.ok ? { hit: true, value: decoded.value } : { hit: false };
    } catch (error) {
      if (!(error instanceof SerializationError)) throw error;
      core.report('deserialize', key, error);
      return { hit: false };
    }
  }

  #emit(event, payload) {
    for (const listener of this.#listeners.get(event) ?? []) this.#call(listener, [payload]);
    for (const listener of this.#listeners.get('*') ?? []) this.#call(listener, [event, payload]);

    const logger = this.#core?.config.logger;
    if (!logger) return;
    const tenant = payload.tenantId === undefined ? {} : { tenantId: payload.tenantId };
    if (event === 'error') {
      logger.warn({ err: payload.error, op: payload.op, key: payload.key, ...tenant }, `cache ${payload.op} failed`);
    } else if (event === 'connection:error') {
      logger.warn({ err: payload.error }, 'cache redis connection error');
    } else if (event === 'lock:lost' || event === 'lock:renewal-failed') {
      logger.warn({ err: payload.error, key: payload.key, ...tenant }, `cache ${event}`);
    }
  }

  #call(listener, args) {
    try {
      const result = listener(...args);
      if (result && typeof result.catch === 'function') result.catch((err) => this.#listenerFailed(err));
    } catch (err) {
      this.#listenerFailed(err);
    }
  }

  #listenerFailed(err) {
    this.#core?.config.logger?.error({ err }, 'cache event listener threw');
  }
}

/**
 * @param {CacheCore} core
 * @param {string} key
 * @param {string} payload
 * @param {number} ttl  seconds
 * @param {string[]} tags
 * @param {WriteGuard} [guard]
 * @returns {Promise<number>} 1 written, 0 invalidated meanwhile, -1 lock lost
 */
async function write(core, key, payload, ttl, tags, guard) {
  const k = core.keys;
  const ttlMs = ttl * 1000;
  const staleMs = core.config.staleTtl > 0 ? ttlMs + core.config.staleTtl * 1000 : 0;
  const genKeys = guard?.genKeys ?? [];
  const reply = await core.driver.script(
    'cache-set',
    [k.entry(key), k.reverse(key), k.stale(key), guard ? guard.lockKey : k.lock(key), ...tags.map((t) => k.tag(t)), ...genKeys],
    [
      payload,
      String(ttlMs),
      String(staleMs),
      guard ? guard.token : '',
      String(tags.length),
      String(genKeys.length),
      k.entryPrefix,
      k.tagPrefix,
      ...tags,
      ...(guard?.expected ?? []),
    ],
  );
  return Number(reply);
}

/** @param {unknown} ttl @param {number} fallback @returns {number} */
function resolveTtl(ttl, fallback) {
  if (ttl === undefined || ttl === null) return fallback;
  if (!Number.isSafeInteger(ttl) || ttl <= 0) {
    throw new CacheValidationError(`TTL must be a positive whole number of seconds, got ${String(ttl)}`);
  }
  return ttl;
}

/** @param {string} value */
function escapeGlob(value) {
  return value.replace(/[*?[\]\\]/g, '\\$&');
}

const SHUTDOWN = Symbol.for('cache-remember.shutdown');

/**
 * @param {CacheManager} cache
 * @param {{ signals?: NodeJS.Signals[], timeoutMs?: number }} options
 */
function installShutdownHandlers(cache, { signals = ['SIGTERM', 'SIGINT'], timeoutMs = 5000 } = {}) {
  // Kept on globalThis so two copies of this package in one process share it.
  const registry = (globalThis[SHUTDOWN] ??= { caches: new Set(), signals: new Set(), timeoutMs });
  registry.caches.add(cache);
  registry.timeoutMs = timeoutMs;
  for (const signal of signals) {
    if (registry.signals.has(signal)) continue;
    registry.signals.add(signal);
    process.once(signal, async () => {
      registry.signals.delete(signal);
      await Promise.allSettled([...registry.caches].map((c) => c.disconnect({ timeoutMs: registry.timeoutMs })));
      if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
    });
  }
}
