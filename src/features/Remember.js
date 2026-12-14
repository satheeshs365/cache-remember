import { setTimeout as sleep } from 'node:timers/promises';
import { CacheLock } from './CacheLock.js';
import { CacheError } from '../errors/CacheError.js';
import { LockTimeoutError } from '../errors/LockTimeoutError.js';
import { Serializer } from '../utils/Serializer.js';

/**
 * remember() with stampede protection.
 *
 *  1. Read the key. Hit: return it.
 *  2. Miss: try SET lock NX PX. Got it: become the owner (below).
 *  3. Lock held elsewhere: sleep with exponential backoff + jitter, then go
 *     back to 1 (re-read first, then retry the lock), until lockTimeout.
 *  4. Timed out: return a stale copy if onLockTimeout = "stale" and one
 *     exists, otherwise throw LockTimeoutError. The callback is never run
 *     without the lock.
 *
 * Owner:
 *  - renews the lease every lockTtl/3 while the callback runs;
 *  - snapshots the invalidation generations (namespace, key, each tag), then
 *    re-reads the key (another owner may have just written it);
 *  - runs the callback once;
 *  - writes through cache-set.lua, which in one atomic step checks that the
 *    lock token still owns the lock and that no generation changed. If the
 *    lock was lost or the data was invalidated meanwhile, nothing is written
 *    and the computed value is still returned to the caller;
 *  - releases the lock (token-checked) in `finally`, also when the callback throws.
 *
 * Redis unreachable (CacheError other than LockTimeoutError):
 *  - fail-closed, or options.requireLock: the error is thrown;
 *  - fail-open: the callback runs without coordination and its result is
 *    returned uncached. During an outage every caller does this, so the
 *    callback can run many times concurrently.
 *
 * The value returned is always what a later cache hit would return (it goes
 * through the serializer), so hits and misses look the same to the caller.
 *
 * @param {import('../Cache.js').CacheCore} core
 * @param {string} key          validated cache key
 * @param {number} ttl          validated TTL in seconds
 * @param {() => unknown | Promise<unknown>} callback
 * @param {{ tags?: string[], requireLock?: boolean }} [options]
 * @returns {Promise<unknown>}
 */
export async function remember(core, key, ttl, callback, { tags = [], requireLock = false } = {}) {
  const { config, emit } = core;
  const started = performance.now();
  const deadline = started + config.lockTimeout;
  let contended = false;

  for (let attempt = 0; ; attempt++) {
    let lookup;
    let lock;
    try {
      lookup = await core.read(key);
      if (lookup.hit) {
        // Each call emits exactly one of hit/miss: a value found after waiting
        // for another process was still a miss for this caller.
        if (attempt === 0) emit('hit', { key });
        return lookup.value;
      }
      if (attempt === 0) emit('miss', { key });

      lock = new CacheLock(core.driver, core.keys.lock(key), config.lockTtl, emit, key);
      await lock.acquire();
    } catch (error) {
      return runUncoordinated(core, key, callback, error, requireLock);
    }

    if (lock.held) {
      emit('lock:acquired', { key, waitedMs: Math.round(performance.now() - started) });
      return runAsOwner(core, key, ttl, callback, tags, lock, requireLock);
    }

    if (!contended) {
      contended = true;
      emit('lock:contention', { key });
    }

    const remaining = deadline - performance.now();
    if (remaining <= 0) break;
    await sleep(Math.min(backoff(attempt, config.lockRetryDelay, config.lockMaxRetryDelay), remaining));
  }

  const waitedMs = Math.round(performance.now() - started);
  emit('lock:timeout', { key, waitedMs });

  if (config.onLockTimeout === 'stale') {
    try {
      const stale = await core.readStale(key);
      if (stale.hit) {
        emit('stale:served', { key });
        return stale.value;
      }
    } catch (error) {
      core.report('remember', key, error);
    }
  }
  throw new LockTimeoutError(key, waitedMs);
}

/**
 * @param {import('../Cache.js').CacheCore} core
 * @param {string} key
 * @param {number} ttl
 * @param {() => unknown | Promise<unknown>} callback
 * @param {string[]} tags
 * @param {CacheLock} lock
 * @param {boolean} requireLock
 */
async function runAsOwner(core, key, ttl, callback, tags, lock, requireLock) {
  const { keys, config, emit } = core;
  lock.startRenewal();
  try {
    const genKeys = [keys.allGenKey, keys.keyGen(key), ...tags.map((t) => keys.tagGen(t))];
    let expected;
    try {
      expected = await core.driver.generations(genKeys);
      // Another owner may have written the value just before we took the lock.
      // The miss was already emitted, so no hit event here.
      const lookup = await core.read(key);
      if (lookup.hit) return lookup.value;
    } catch (error) {
      core.report('remember', key, error);
      if (config.failurePolicy === 'fail-closed' || requireLock) throw error;
      return roundTrip(await callback());
    }
    const snapshotAt = performance.now();

    const value = await callback();
    const payload = Serializer.serialize(value);
    const result = Serializer.deserialize(payload).value;

    if (lock.lost) {
      emit('write:skipped', { key, reason: 'lock-lost' });
      return result;
    }
    // Generation counters expire after generationTtl. A callback that ran
    // longer than that could miss an invalidation, so its result is not cached.
    if (performance.now() - snapshotAt >= config.generationTtl * 1000) {
      emit('write:skipped', { key, reason: 'callback-too-slow' });
      return result;
    }

    try {
      const outcome = await core.write(key, payload, ttl, tags, {
        lockKey: lock.lockKey,
        token: lock.token,
        genKeys,
        expected,
      });
      if (outcome === 1) emit('set', { key, ttl, tags });
      else if (outcome === 0) emit('write:skipped', { key, reason: 'invalidated' });
      else {
        lock.lost = true;
        emit('lock:lost', { key });
        emit('write:skipped', { key, reason: 'lock-lost' });
      }
    } catch (error) {
      core.report('remember', key, error);
      if (config.failurePolicy === 'fail-closed') throw error;
    }
    return result;
  } finally {
    await lock.release();
  }
}

/**
 * Redis failed before coordination was possible.
 * @param {import('../Cache.js').CacheCore} core
 */
async function runUncoordinated(core, key, callback, error, requireLock) {
  if (!(error instanceof CacheError)) throw error;
  core.report('remember', key, error);
  if (core.config.failurePolicy === 'fail-closed' || requireLock) throw error;
  core.emit('remember:uncached', { key });
  return roundTrip(await callback());
}

/** @param {unknown} value */
function roundTrip(value) {
  return Serializer.deserialize(Serializer.serialize(value)).value;
}

/**
 * Exponential backoff with "equal jitter": half fixed, half random, so a
 * waiter always makes progress but waiters do not retry in lockstep.
 * @param {number} attempt @param {number} base @param {number} max
 */
export function backoff(attempt, base, max) {
  const ceiling = Math.min(max, base * 2 ** Math.min(attempt, 30));
  return ceiling / 2 + Math.random() * (ceiling / 2);
}
