import { CacheValidationError } from './errors/CacheError.js';

/**
 * @typedef {object} RedisOptions
 * @property {string}  [host]              REDIS_HOST, default "127.0.0.1"
 * @property {number}  [port]              REDIS_PORT, default 6379
 * @property {string}  [username]          REDIS_USERNAME (ElastiCache RBAC user)
 * @property {string}  [password]          REDIS_PASSWORD (RBAC password or AUTH token)
 * @property {boolean} [tls]               REDIS_TLS, default true
 * @property {number}  [db]                REDIS_DB, default 0
 * @property {number}  [connectTimeout]    REDIS_CONNECT_TIMEOUT ms, default 5000
 * @property {number}  [commandTimeout]    REDIS_COMMAND_TIMEOUT ms, default 2000
 * @property {number}  [reconnectBaseDelay] REDIS_RECONNECT_BASE_DELAY ms, default 100
 * @property {number}  [reconnectMaxDelay] REDIS_RECONNECT_MAX_DELAY ms, default 5000
 * @property {number}  [pingInterval]      REDIS_PING_INTERVAL ms, default 30000 (0 disables)
 * @property {object}  [socket]            extra node-redis socket options (e.g. a CA bundle)
 */

/**
 * @typedef {object} Logger
 * Anything with pino/winston-style methods; console works too.
 * @property {(obj: object, msg?: string) => void} warn
 * @property {(obj: object, msg?: string) => void} error
 */

/**
 * @typedef {object} CacheConfig
 * @property {RedisOptions} redis
 * @property {string}  prefix              CACHE_PREFIX, default "app:"
 * @property {number}  defaultTtl          CACHE_DEFAULT_TTL seconds, default 300
 * @property {number}  lockTimeout         CACHE_LOCK_TIMEOUT ms remember() waits for another process, default 10000
 * @property {number}  lockRetryDelay      CACHE_LOCK_RETRY_DELAY ms, first backoff step, default 100
 * @property {number}  lockMaxRetryDelay   CACHE_LOCK_MAX_RETRY_DELAY ms, backoff cap, default 500
 * @property {number}  lockTtl             CACHE_LOCK_TTL ms lock lease (renewed while running), default 30000
 * @property {'fail-open'|'fail-closed'} failurePolicy  CACHE_FAILURE_POLICY, default "fail-open"
 * @property {'throw'|'stale'} onLockTimeout  CACHE_ON_LOCK_TIMEOUT, default "throw"
 * @property {number}  staleTtl            CACHE_STALE_TTL seconds a stale copy outlives the entry, default 0 (off)
 * @property {number}  maxTagsPerEntry     CACHE_MAX_TAGS_PER_ENTRY, default 10
 * @property {number}  tagFlushBatchSize   CACHE_TAG_FLUSH_BATCH_SIZE index members per Lua call, default 500
 * @property {number}  generationTtl       CACHE_GENERATION_TTL seconds invalidation counters live, default 86400
 * @property {boolean} tenantTag           CACHE_TENANT_TAG, default true: tenant entries also carry the
 *                                          tag "tenant:<id>", so Cache.forTenant(id).flush() can drop them
 * @property {Logger|null} logger          default console; null disables logging (events still fire)
 * @property {import('redis').RedisClientType<any, any, any, any, any>} [client]  use an existing client instead of creating one
 */

/**
 * Read configuration from the environment, then apply programmatic overrides.
 * The environment is read when this is called, not when the module loads,
 * so dotenv may be loaded first.
 *
 * @param {Partial<CacheConfig> & { redis?: RedisOptions }} [overrides]
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {CacheConfig}
 */
export function loadConfig(overrides = {}, env = process.env) {
  const redis = {
    host: str(env.REDIS_HOST, '127.0.0.1'),
    port: int(env.REDIS_PORT, 6379, 'REDIS_PORT'),
    username: str(env.REDIS_USERNAME, undefined),
    password: str(env.REDIS_PASSWORD, undefined),
    tls: bool(env.REDIS_TLS, true),
    db: int(env.REDIS_DB, 0, 'REDIS_DB'),
    connectTimeout: int(env.REDIS_CONNECT_TIMEOUT, 5000, 'REDIS_CONNECT_TIMEOUT'),
    commandTimeout: int(env.REDIS_COMMAND_TIMEOUT, 2000, 'REDIS_COMMAND_TIMEOUT'),
    reconnectBaseDelay: int(env.REDIS_RECONNECT_BASE_DELAY, 100, 'REDIS_RECONNECT_BASE_DELAY'),
    reconnectMaxDelay: int(env.REDIS_RECONNECT_MAX_DELAY, 5000, 'REDIS_RECONNECT_MAX_DELAY'),
    pingInterval: int(env.REDIS_PING_INTERVAL, 30000, 'REDIS_PING_INTERVAL'),
    ...(overrides.redis ?? {}),
  };

  /** @type {CacheConfig} */
  const config = {
    prefix: str(env.CACHE_PREFIX, 'app:'),
    defaultTtl: int(env.CACHE_DEFAULT_TTL, 300, 'CACHE_DEFAULT_TTL'),
    lockTimeout: int(env.CACHE_LOCK_TIMEOUT, 10000, 'CACHE_LOCK_TIMEOUT'),
    lockRetryDelay: int(env.CACHE_LOCK_RETRY_DELAY, 100, 'CACHE_LOCK_RETRY_DELAY'),
    lockMaxRetryDelay: int(env.CACHE_LOCK_MAX_RETRY_DELAY, 500, 'CACHE_LOCK_MAX_RETRY_DELAY'),
    lockTtl: int(env.CACHE_LOCK_TTL, 30000, 'CACHE_LOCK_TTL'),
    failurePolicy: str(env.CACHE_FAILURE_POLICY, 'fail-open'),
    onLockTimeout: str(env.CACHE_ON_LOCK_TIMEOUT, 'throw'),
    staleTtl: int(env.CACHE_STALE_TTL, 0, 'CACHE_STALE_TTL'),
    maxTagsPerEntry: int(env.CACHE_MAX_TAGS_PER_ENTRY, 10, 'CACHE_MAX_TAGS_PER_ENTRY'),
    tagFlushBatchSize: int(env.CACHE_TAG_FLUSH_BATCH_SIZE, 500, 'CACHE_TAG_FLUSH_BATCH_SIZE'),
    generationTtl: int(env.CACHE_GENERATION_TTL, 86400, 'CACHE_GENERATION_TTL'),
    tenantTag: bool(env.CACHE_TENANT_TAG, true),
    logger: console,
    ...overrides,
    redis,
  };

  validate(config);
  return config;
}

/** @param {CacheConfig} c */
function validate(c) {
  if (!['fail-open', 'fail-closed'].includes(c.failurePolicy)) {
    throw new CacheValidationError(`failurePolicy must be "fail-open" or "fail-closed", got "${c.failurePolicy}"`);
  }
  if (!['throw', 'stale'].includes(c.onLockTimeout)) {
    throw new CacheValidationError(`onLockTimeout must be "throw" or "stale", got "${c.onLockTimeout}"`);
  }
  positive(c.defaultTtl, 'defaultTtl');
  positive(c.lockTimeout, 'lockTimeout');
  positive(c.lockRetryDelay, 'lockRetryDelay');
  positive(c.lockMaxRetryDelay, 'lockMaxRetryDelay');
  positive(c.lockTtl, 'lockTtl');
  positive(c.maxTagsPerEntry, 'maxTagsPerEntry');
  positive(c.tagFlushBatchSize, 'tagFlushBatchSize');
  positive(c.generationTtl, 'generationTtl');
  if (!Number.isInteger(c.staleTtl) || c.staleTtl < 0) {
    throw new CacheValidationError('staleTtl must be an integer >= 0');
  }
  if (typeof c.tenantTag !== 'boolean') {
    throw new CacheValidationError('tenantTag must be true or false');
  }
  if (c.lockTtl < 1000) {
    throw new CacheValidationError('lockTtl must be at least 1000 ms so the lease can be renewed in time');
  }
  if (c.logger !== null && (typeof c.logger?.warn !== 'function' || typeof c.logger?.error !== 'function')) {
    throw new CacheValidationError('logger must have warn() and error() methods, or be null');
  }
}

/** @param {number} value @param {string} name */
function positive(value, name) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new CacheValidationError(`${name} must be a positive integer`);
  }
}

/** @param {string|undefined} value @param {string|undefined} fallback */
function str(value, fallback) {
  return value === undefined || value === '' ? fallback : value;
}

/** @param {string|undefined} value @param {number} fallback @param {string} name */
function int(value, fallback, name) {
  if (value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n)) throw new CacheValidationError(`${name} must be an integer, got "${value}"`);
  return n;
}

/** @param {string|undefined} value @param {boolean} fallback */
function bool(value, fallback) {
  if (value === undefined || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(value.toLowerCase());
}
