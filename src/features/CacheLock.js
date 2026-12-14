import { randomUUID } from 'node:crypto';

/**
 * A Redis lock with an owner token and a renewable lease.
 *
 * Acquire:  SET <lockKey> <token> NX PX <ttl>
 * Release:  lock-release.lua, deletes only if the token still matches
 * Renew:    lock-refresh.lua, extends only if the token still matches
 *
 * While held, the lease is renewed every ttl/3. If a renewal finds another
 * owner (or no lock), `lost` becomes true and renewal stops; the holder must
 * then not assume exclusive access (remember() verifies the token again
 * atomically before it writes).
 */
export class CacheLock {
  /**
   * @param {import('../drivers/RedisDriver.js').RedisDriver} driver
   * @param {string} lockKey   fully namespaced
   * @param {number} ttlMs     lease length
   * @param {(event: string, payload: object) => void} emit
   * @param {string} key       cache key (for events)
   */
  constructor(driver, lockKey, ttlMs, emit, key) {
    this.driver = driver;
    this.lockKey = lockKey;
    this.ttlMs = ttlMs;
    this.emit = emit;
    this.key = key;
    this.token = randomUUID();
    this.held = false;
    this.lost = false;
    /** @type {NodeJS.Timeout | null} */
    this.timer = null;
  }

  /** @returns {Promise<boolean>} */
  async acquire() {
    this.held = await this.driver.acquireLock(this.lockKey, this.token, this.ttlMs);
    return this.held;
  }

  /** Renew the lease every ttl/3 until stop() or release(). */
  startRenewal() {
    const interval = Math.max(250, Math.floor(this.ttlMs / 3));
    this.timer = setInterval(() => void this.#renew(), interval);
    // Never keep the process alive just to renew a lock.
    this.timer.unref?.();
  }

  stopRenewal() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * Stop renewing and delete the lock if this token still owns it.
   * Never throws: if Redis is unreachable the lease simply expires.
   * @returns {Promise<boolean>} true when released by this call
   */
  async release() {
    this.stopRenewal();
    if (!this.held) return false;
    this.held = false;
    try {
      return await this.driver.releaseLock(this.lockKey, this.token);
    } catch (error) {
      this.emit('error', { op: 'lock-release', key: this.key, error });
      return false;
    }
  }

  async #renew() {
    if (!this.held || this.lost) return;
    try {
      const ok = await this.driver.refreshLock(this.lockKey, this.token, this.ttlMs);
      if (!ok && this.held) {
        this.lost = true;
        this.stopRenewal();
        this.emit('lock:lost', { key: this.key });
      }
    } catch (error) {
      // Keep trying on the next tick: the lease may still be valid.
      this.emit('lock:renewal-failed', { key: this.key, error });
    }
  }
}
