import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { ErrorReply } from 'redis';
import { CacheConnectionError, CacheError } from '../errors/CacheError.js';

/** @typedef {'cache-set'|'cache-delete'|'tag-flush'|'lock-release'|'lock-refresh'} ScriptName */

const SCRIPT_NAMES = ['cache-set', 'cache-delete', 'tag-flush', 'lock-release', 'lock-refresh'];

/** @type {Record<ScriptName, { source: string, sha: string }>} */
const SCRIPTS = Object.fromEntries(
  SCRIPT_NAMES.map((name) => {
    const source = readFileSync(new URL(`../scripts/${name}.lua`, import.meta.url), 'utf8');
    return [name, { source, sha: createHash('sha1').update(source).digest('hex') }];
  }),
);

/**
 * The only module that talks to Redis. Every method takes fully namespaced
 * Redis keys (see KeyGenerator) and converts client errors to CacheError /
 * CacheConnectionError. It applies no failure policy: callers decide.
 */
export class RedisDriver {
  /**
   * @param {import('../connection/RedisConnection.js').RedisConnection} connection
   * @param {import('../utils/KeyGenerator.js').KeyGenerator} keys
   */
  constructor(connection, keys) {
    this.connection = connection;
    this.keys = keys;
  }

  /** @param {string} redisKey @returns {Promise<string|null>} */
  get(redisKey) {
    return this.#run('GET', (c) => c.get(redisKey));
  }

  /**
   * MGET that maps missing keys to "0" (used for generation counters).
   * @param {string[]} redisKeys
   * @returns {Promise<string[]>}
   */
  async generations(redisKeys) {
    const values = await this.#run('MGET', (c) => c.mGet(redisKeys));
    return values.map((v) => v ?? '0');
  }

  /**
   * SET key token NX PX ttl.
   * @param {string} lockKey @param {string} token @param {number} ttlMs
   * @returns {Promise<boolean>} true when acquired
   */
  async acquireLock(lockKey, token, ttlMs) {
    const reply = await this.#run('SET NX', (c) =>
      c.set(lockKey, token, { condition: 'NX', expiration: { type: 'PX', value: ttlMs } }),
    );
    return reply === 'OK';
  }

  /** @returns {Promise<boolean>} true when this token owned the lock and released it */
  async releaseLock(lockKey, token) {
    return (await this.script('lock-release', [lockKey], [token])) === 1;
  }

  /** @returns {Promise<boolean>} true when this token owned the lock and extended it */
  async refreshLock(lockKey, token, ttlMs) {
    return (await this.script('lock-refresh', [lockKey], [token, String(ttlMs)])) === 1;
  }

  /**
   * Iterate keys matching a pattern with SCAN (never KEYS) and UNLINK them in batches.
   * @param {string} pattern  glob pattern for MATCH
   * @param {(key: string) => boolean} filter
   * @returns {Promise<number>} number of keys unlinked
   */
  async scanUnlink(pattern, filter) {
    let cursor = '0';
    let total = 0;
    do {
      const reply = await this.#run('SCAN', (c) => c.scan(cursor, { MATCH: pattern, COUNT: 500 }));
      cursor = String(reply.cursor);
      const batch = reply.keys.filter(filter);
      if (batch.length > 0) {
        total += await this.#run('UNLINK', (c) => c.unlink(batch));
      }
    } while (cursor !== '0');
    return total;
  }

  /** INCR + PEXPIRE a generation counter. @param {string} genKey @param {number} ttlMs */
  async bumpGeneration(genKey, ttlMs) {
    await this.#run('INCR', (c) => c.multi().incr(genKey).pExpire(genKey, ttlMs).exec());
  }

  /**
   * Run a Lua script by SHA, loading it with EVAL when Redis does not know it
   * (first use, after a restart or failover, or after SCRIPT FLUSH).
   *
   * @param {ScriptName} name
   * @param {string[]} keys
   * @param {string[]} args
   * @returns {Promise<any>}
   */
  script(name, keys, args) {
    const { sha, source } = SCRIPTS[name];
    const options = { keys, arguments: args };
    return this.#run(name, async (c) => {
      try {
        return await c.evalSha(sha, options);
      } catch (err) {
        if (err instanceof ErrorReply && err.message.startsWith('NOSCRIPT')) {
          return c.eval(source, options);
        }
        throw err;
      }
    });
  }

  /**
   * @template T
   * @param {string} op
   * @param {(client: import('redis').RedisClientType) => Promise<T>} fn
   * @returns {Promise<T>}
   */
  async #run(op, fn) {
    let client;
    try {
      client = await this.connection.acquire();
    } catch (err) {
      throw toCacheError(err, op);
    }
    try {
      return await fn(client);
    } catch (err) {
      throw toCacheError(err, op);
    }
  }
}

/**
 * A reply from the server (ErrorReply: WRONGTYPE, OOM, script error, ...) is a
 * command error; anything else (offline, closed, timeout, socket error) means
 * Redis could not be reached.
 *
 * @param {unknown} err
 * @param {string} op
 * @returns {CacheError}
 */
export function toCacheError(err, op) {
  if (err instanceof CacheError) return err;
  const message = err instanceof Error ? err.message : String(err);
  if (err instanceof ErrorReply) {
    return new CacheError(`Redis ${op} failed: ${message}`, { cause: err });
  }
  return new CacheConnectionError(`Redis ${op} failed: ${message}`, { cause: err });
}
