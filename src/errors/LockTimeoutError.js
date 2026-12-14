import { CacheError } from './CacheError.js';

/**
 * remember() waited the configured maximum time for another process to finish
 * computing a value, the value never appeared, and no stale copy was usable.
 * The callback was NOT executed by this process.
 */
export class LockTimeoutError extends CacheError {
  /**
   * @param {string} key   the cache key (without prefix)
   * @param {number} waitedMs
   */
  constructor(key, waitedMs) {
    super(`Timed out after ${waitedMs} ms waiting for the lock on cache key "${key}"`, {
      code: 'CACHE_LOCK_TIMEOUT',
    });
    this.name = 'LockTimeoutError';
    this.key = key;
    this.waitedMs = waitedMs;
  }
}
