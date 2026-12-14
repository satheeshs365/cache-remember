import { afterAll, describe, expect, it, vi } from 'vitest';
import { LockTimeoutError } from '../../src/index.js';
import { closeAll, makeCache, rawClient, recordEvents, sleep, uniquePrefix, waitFor } from './helpers.js';

afterAll(closeAll);

describe('remember()', () => {
  it('returns a cached value without running the callback', async () => {
    const cache = makeCache();
    await cache.set('course:101', { id: 101 }, 60);
    const callback = vi.fn();
    expect(await cache.remember('course:101', 60, callback)).toEqual({ id: 101 });
    expect(callback).not.toHaveBeenCalled();
  });

  it('runs the callback on a miss and caches the result', async () => {
    const cache = makeCache();
    const callback = vi.fn(async () => ({ id: 101 }));
    expect(await cache.remember('course:101', 60, callback)).toEqual({ id: 101 });
    expect(await cache.remember('course:101', 60, callback)).toEqual({ id: 101 });
    expect(callback).toHaveBeenCalledTimes(1);
    expect(await cache.get('course:101')).toEqual({ id: 101 });
  });

  it.each([
    ['null', null],
    ['false', false],
    ['zero', 0],
    ['empty string', ''],
  ])('caches a %s result', async (_label, value) => {
    const cache = makeCache();
    const callback = vi.fn(async () => value);
    expect(await cache.remember('k', 60, callback)).toBe(value);
    expect(await cache.remember('k', 60, callback)).toBe(value);
    expect(callback).toHaveBeenCalledTimes(1);
  });

  it('returns the same shape on a miss as on a later hit', async () => {
    const cache = makeCache();
    const miss = await cache.remember('d', 60, async () => ({ at: new Date(0) }));
    const hit = await cache.remember('d', 60, async () => ({ at: new Date(1) }));
    expect(miss).toEqual({ at: '1970-01-01T00:00:00.000Z' });
    expect(hit).toEqual(miss);
  });

  it('runs the callback once for many concurrent callers on several instances', async () => {
    const prefix = uniquePrefix();
    const instances = [makeCache({ prefix }), makeCache({ prefix }), makeCache({ prefix })];
    const callback = vi.fn(async () => {
      await sleep(300);
      return { id: 101, computedAt: Date.now() };
    });

    const results = await Promise.all(
      Array.from({ length: 30 }, (_, i) => instances[i % 3].remember('course:101', 60, callback)),
    );

    expect(callback).toHaveBeenCalledTimes(1);
    expect(new Set(results.map((r) => JSON.stringify(r))).size).toBe(1);
  });

  it('propagates a callback error, releases the lock and lets the next call retry', async () => {
    const prefix = uniquePrefix();
    const cache = makeCache({ prefix });
    const raw = await rawClient();

    await expect(
      cache.remember('k', 60, async () => {
        throw new Error('database down');
      }),
    ).rejects.toThrow('database down');

    expect(await raw.exists(`${prefix}lock:k`)).toBe(0);
    expect(await cache.has('k')).toBe(false);
    expect(await cache.remember('k', 60, async () => 'ok')).toBe('ok');
  });

  it('waits for an expired lock of a crashed process, then takes over', async () => {
    const prefix = uniquePrefix();
    const cache = makeCache({ prefix, lockTimeout: 3000 });
    const raw = await rawClient();
    // A process that crashed while holding the lock: nobody will release it.
    await raw.set(`${prefix}lock:k`, 'crashed-owner', { expiration: { type: 'PX', value: 400 } });

    const callback = vi.fn(async () => 'fresh');
    const started = Date.now();
    expect(await cache.remember('k', 60, callback)).toBe('fresh');
    expect(Date.now() - started).toBeGreaterThanOrEqual(350);
    expect(callback).toHaveBeenCalledTimes(1);
  });

  it('renews the lock while a long callback runs, so nobody else runs it', async () => {
    const prefix = uniquePrefix();
    const owner = makeCache({ prefix, lockTtl: 1000 });
    const other = makeCache({ prefix, lockTtl: 1000, lockTimeout: 5000 });
    const raw = await rawClient();
    const events = recordEvents(other);

    const slow = vi.fn(async () => {
      await sleep(2500);
      return 'slow-result';
    });
    const ownerCall = owner.remember('k', 60, slow);
    await waitFor(async () => (await raw.exists(`${prefix}lock:k`)) === 1);

    const otherCallback = vi.fn(async () => 'other-result');
    const otherCall = other.remember('k', 60, otherCallback);

    await sleep(1500); // past the 1000 ms lease: only renewal keeps the lock alive
    expect(await raw.exists(`${prefix}lock:k`)).toBe(1);

    expect(await ownerCall).toBe('slow-result');
    expect(await otherCall).toBe('slow-result');
    expect(slow).toHaveBeenCalledTimes(1);
    expect(otherCallback).not.toHaveBeenCalled();
    expect(events.names()).toContain('lock:contention');
  });

  it('never deletes a lock it no longer owns, and does not write after losing it', async () => {
    const prefix = uniquePrefix();
    const cache = makeCache({ prefix, lockTtl: 1000 });
    const raw = await rawClient();
    const events = recordEvents(cache);

    const result = await cache.remember('k', 60, async () => {
      // Simulate the lease expiring and another process taking the lock.
      await raw.set(`${prefix}lock:k`, 'other-owner', { expiration: { type: 'PX', value: 10_000 } });
      return 'computed';
    });

    expect(result).toBe('computed');
    expect(await raw.get(`${prefix}lock:k`)).toBe('other-owner');
    expect(await cache.has('k')).toBe(false);
    expect(events.of('write:skipped')).toEqual([{ key: 'k', reason: 'lock-lost' }]);
  });

  it('throws LockTimeoutError without running the callback when the wait is too long', async () => {
    const prefix = uniquePrefix();
    const cache = makeCache({ prefix, lockTimeout: 300 });
    const raw = await rawClient();
    const events = recordEvents(cache);
    await raw.set(`${prefix}lock:k`, 'busy-owner', { expiration: { type: 'PX', value: 10_000 } });

    const callback = vi.fn(async () => 'should not run');
    const error = await cache.remember('k', 60, callback).catch((e) => e);

    expect(error).toBeInstanceOf(LockTimeoutError);
    expect(error.key).toBe('k');
    expect(error.waitedMs).toBeGreaterThanOrEqual(300);
    expect(callback).not.toHaveBeenCalled();
    expect(events.names()).toContain('lock:timeout');
  });

  it('returns a value written by the lock owner while waiting', async () => {
    const prefix = uniquePrefix();
    const cache = makeCache({ prefix, lockTimeout: 3000 });
    const writer = makeCache({ prefix });
    const raw = await rawClient();
    await raw.set(`${prefix}lock:k`, 'busy-owner', { expiration: { type: 'PX', value: 10_000 } });
    setTimeout(() => void writer.set('k', 'from-owner', 60), 300);

    const events = recordEvents(cache);
    const callback = vi.fn();
    expect(await cache.remember('k', 60, callback)).toBe('from-owner');
    expect(callback).not.toHaveBeenCalled();
    // One call, one hit/miss event: it missed, then waited.
    expect(events.of('miss')).toHaveLength(1);
    expect(events.of('hit')).toHaveLength(0);
  });

  it('serves a stale copy on lock timeout when configured', async () => {
    const prefix = uniquePrefix();
    const cache = makeCache({ prefix, lockTimeout: 300, staleTtl: 60, onLockTimeout: 'stale' });
    const raw = await rawClient();
    const events = recordEvents(cache);

    await cache.remember('k', 1, async () => 'v1');
    await sleep(1150); // entry expired, stale copy still there
    expect(await cache.get('k', 'MISS')).toBe('MISS');

    await raw.set(`${prefix}lock:k`, 'busy-owner', { expiration: { type: 'PX', value: 10_000 } });
    const callback = vi.fn();
    expect(await cache.remember('k', 60, callback)).toBe('v1');
    expect(callback).not.toHaveBeenCalled();
    expect(events.names()).toContain('stale:served');
  });

  it('still throws on lock timeout in stale mode when there is no stale copy', async () => {
    const prefix = uniquePrefix();
    const cache = makeCache({ prefix, lockTimeout: 200, staleTtl: 60, onLockTimeout: 'stale' });
    const raw = await rawClient();
    await raw.set(`${prefix}lock:k`, 'busy-owner', { expiration: { type: 'PX', value: 10_000 } });
    await expect(cache.remember('k', 60, vi.fn())).rejects.toBeInstanceOf(LockTimeoutError);
  });

  it('does not write back a value when the key is forgotten during the callback', async () => {
    const prefix = uniquePrefix();
    const cache = makeCache({ prefix });
    const other = makeCache({ prefix });
    const events = recordEvents(cache);

    const result = await cache.remember('course:101', 60, async () => {
      const staleRead = 'old title';
      await other.forget('course:101'); // another instance updates the DB and invalidates
      return staleRead;
    });

    expect(result).toBe('old title');
    expect(await cache.has('course:101')).toBe(false);
    expect(events.of('write:skipped')).toEqual([{ key: 'course:101', reason: 'invalidated' }]);
  });

  it('does not write back a value when one of its tags is flushed during the callback', async () => {
    const prefix = uniquePrefix();
    const cache = makeCache({ prefix });
    const other = makeCache({ prefix });

    await cache.tags(['courses', 'org:10']).remember('course:101', 60, async () => {
      await other.tags(['org:10']).flush();
      return 'old';
    });
    expect(await cache.has('course:101')).toBe(false);

    // Without interference it is cached as usual.
    await cache.tags(['courses', 'org:10']).remember('course:101', 60, async () => 'new');
    expect(await cache.get('course:101')).toBe('new');
  });

  it('does not write back a value when the whole namespace is flushed during the callback', async () => {
    const prefix = uniquePrefix();
    const cache = makeCache({ prefix });
    await cache.remember('k', 60, async () => {
      await makeCache({ prefix }).flush();
      return 'old';
    });
    expect(await cache.has('k')).toBe(false);
  });

  it('emits miss, lock:acquired and set for a computed value', async () => {
    const cache = makeCache();
    const events = recordEvents(cache);
    await cache.remember('k', 60, async () => 1);
    expect(events.names().filter((n) => !n.startsWith('connection:'))).toEqual(['miss', 'lock:acquired', 'set']);
  });
});
