import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CacheLock } from '../../src/features/CacheLock.js';

/** In-memory stand-in for the driver's lock commands. */
function fakeDriver() {
  const store = new Map();
  return {
    store,
    acquireLock: vi.fn(async (key, token) => {
      if (store.has(key)) return false;
      store.set(key, token);
      return true;
    }),
    refreshLock: vi.fn(async (key, token) => store.get(key) === token),
    releaseLock: vi.fn(async (key, token) => {
      if (store.get(key) !== token) return false;
      store.delete(key);
      return true;
    }),
  };
}

describe('CacheLock', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('uses a random UUID token per lock', () => {
    const d = fakeDriver();
    const a = new CacheLock(d, 'l', 3000, () => {}, 'k');
    const b = new CacheLock(d, 'l', 3000, () => {}, 'k');
    expect(a.token).toMatch(/^[0-9a-f-]{36}$/);
    expect(a.token).not.toBe(b.token);
  });

  it('renews the lease every third of the TTL while held', async () => {
    const d = fakeDriver();
    const lock = new CacheLock(d, 'l', 3000, () => {}, 'k');
    await lock.acquire();
    lock.startRenewal();
    await vi.advanceTimersByTimeAsync(3100);
    expect(d.refreshLock).toHaveBeenCalledTimes(3);
    expect(d.refreshLock).toHaveBeenCalledWith('l', lock.token, 3000);
    await lock.release();
    await vi.advanceTimersByTimeAsync(5000);
    expect(d.refreshLock).toHaveBeenCalledTimes(3);
  });

  it('marks the lock lost and stops renewing when another owner took it', async () => {
    const d = fakeDriver();
    const events = [];
    const lock = new CacheLock(d, 'l', 3000, (name) => events.push(name), 'k');
    await lock.acquire();
    lock.startRenewal();
    d.store.set('l', 'someone-else');
    await vi.advanceTimersByTimeAsync(1100);
    expect(lock.lost).toBe(true);
    expect(events).toContain('lock:lost');
    await vi.advanceTimersByTimeAsync(5000);
    expect(d.refreshLock).toHaveBeenCalledTimes(1);
  });

  it('reports renewal errors and keeps trying', async () => {
    const d = fakeDriver();
    const events = [];
    const lock = new CacheLock(d, 'l', 3000, (name) => events.push(name), 'k');
    await lock.acquire();
    d.refreshLock.mockRejectedValueOnce(new Error('offline'));
    lock.startRenewal();
    await vi.advanceTimersByTimeAsync(2100);
    expect(events).toEqual(['lock:renewal-failed']);
    expect(lock.lost).toBe(false);
    expect(d.refreshLock).toHaveBeenCalledTimes(2);
    await lock.release();
  });

  it('does not delete a lock owned by someone else', async () => {
    const d = fakeDriver();
    const lock = new CacheLock(d, 'l', 3000, () => {}, 'k');
    await lock.acquire();
    d.store.set('l', 'someone-else');
    expect(await lock.release()).toBe(false);
    expect(d.store.get('l')).toBe('someone-else');
  });

  it('never throws from release(), even when Redis fails', async () => {
    const d = fakeDriver();
    const events = [];
    const lock = new CacheLock(d, 'l', 3000, (name) => events.push(name), 'k');
    await lock.acquire();
    d.releaseLock.mockRejectedValueOnce(new Error('offline'));
    await expect(lock.release()).resolves.toBe(false);
    expect(events).toEqual(['error']);
  });
});
