import { readFileSync } from 'node:fs';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { createClient } from 'redis';
import { CacheConnectionError, createCache } from '../../src/index.js';
import {
  closeAll,
  makeCache,
  rawClient,
  recordEvents,
  REDIS_PORT,
  REDIS_TLS_PORT,
  startProxy,
  uniquePrefix,
  waitFor,
} from './helpers.js';

afterAll(closeAll);

// A port with nothing listening: connection refused immediately.
const DEAD = { host: '127.0.0.1', port: 1, connectTimeout: 500 };

describe('Redis unreachable, fail-open', () => {
  const cache = makeCache({ redis: DEAD, failurePolicy: 'fail-open' });
  const events = recordEvents(cache);

  it('reads miss, writes report false, and errors are reported', async () => {
    expect(await cache.get('k', 'fallback')).toBe('fallback');
    expect(await cache.has('k')).toBe(false);
    expect(await cache.set('k', 1, 60)).toBe(false);
    const errors = events.of('error');
    expect(errors.length).toBeGreaterThanOrEqual(3);
    expect(errors.every((e) => e.error instanceof CacheConnectionError)).toBe(true);
  });

  it('remember() runs the callback uncached', async () => {
    const callback = vi.fn(async () => ({ id: 1 }));
    expect(await cache.remember('k', 60, callback)).toEqual({ id: 1 });
    expect(callback).toHaveBeenCalledTimes(1);
    expect(events.names()).toContain('remember:uncached');
  });

  it('remember() with requireLock refuses to run without the lock', async () => {
    const callback = vi.fn();
    await expect(cache.remember('k', 60, callback, { requireLock: true })).rejects.toBeInstanceOf(
      CacheConnectionError,
    );
    expect(callback).not.toHaveBeenCalled();
  });

  it('invalidation still throws: a failed delete never looks successful', async () => {
    await expect(cache.forget('k')).rejects.toBeInstanceOf(CacheConnectionError);
    await expect(cache.tags(['t']).flush()).rejects.toBeInstanceOf(CacheConnectionError);
    await expect(cache.flush()).rejects.toBeInstanceOf(CacheConnectionError);
  });

  it('fails fast once the first connection attempt has failed', async () => {
    const started = Date.now();
    await cache.get('k');
    expect(Date.now() - started).toBeLessThan(200);
  });

  it('connect() rejects after its timeout instead of hanging', async () => {
    await expect(cache.connect({ timeoutMs: 300 })).rejects.toBeInstanceOf(CacheConnectionError);
  });
});

describe('Redis unreachable, fail-closed', () => {
  const cache = makeCache({ redis: DEAD, failurePolicy: 'fail-closed' });

  it('propagates CacheConnectionError from every operation', async () => {
    await expect(cache.get('k')).rejects.toBeInstanceOf(CacheConnectionError);
    await expect(cache.has('k')).rejects.toBeInstanceOf(CacheConnectionError);
    await expect(cache.set('k', 1, 60)).rejects.toBeInstanceOf(CacheConnectionError);
    const callback = vi.fn();
    await expect(cache.remember('k', 60, callback)).rejects.toBeInstanceOf(CacheConnectionError);
    expect(callback).not.toHaveBeenCalled();
  });
});

describe('outage and reconnection', () => {
  it('fails during an outage and recovers on its own when Redis returns', async () => {
    const proxy = await startProxy();
    const cache = makeCache({
      redis: { port: proxy.port, reconnectBaseDelay: 20, reconnectMaxDelay: 100 },
      failurePolicy: 'fail-closed',
    });
    const events = recordEvents(cache);

    await cache.set('k', 'before', 60);
    expect(await cache.get('k')).toBe('before');

    await proxy.down();
    await waitFor(() => events.names().includes('connection:reconnecting'));
    await expect(cache.get('k')).rejects.toBeInstanceOf(CacheConnectionError);

    await proxy.up();
    await waitFor(() => cache.isReady, 5000);
    expect(await cache.get('k')).toBe('before');
    expect(events.names().filter((n) => n === 'connection:ready').length).toBe(2);
  });

  it('times out commands to a Redis that stops answering', async () => {
    const proxy = await startProxy();
    const cache = makeCache({ redis: { port: proxy.port, commandTimeout: 300 }, failurePolicy: 'fail-open' });
    await cache.connect();
    expect(await cache.set('k', 1, 60)).toBe(true);

    proxy.setBlackhole(true);
    const started = Date.now();
    expect(await cache.get('k', 'fallback')).toBe('fallback');
    expect(Date.now() - started).toBeLessThan(1500);
  });
});

describe('connection lifecycle', () => {
  it('connects lazily: the first operation works without connect()', async () => {
    const cache = makeCache();
    expect(await cache.set('k', 1, 60)).toBe(true);
    expect(cache.isReady).toBe(true);
  });

  it('disconnects gracefully and idempotently; later operations fail per policy', async () => {
    const cache = makeCache({ failurePolicy: 'fail-closed' });
    await cache.set('k', 1, 60);
    await cache.disconnect();
    await cache.disconnect();
    expect(cache.isReady).toBe(false);
    await expect(cache.get('k')).rejects.toBeInstanceOf(CacheConnectionError);
  });

  it('disconnect() before any operation is a no-op', async () => {
    await expect(makeCache().disconnect()).resolves.toBeUndefined();
  });

  it('disconnect() while Redis is unreachable returns promptly', async () => {
    const cache = makeCache({ redis: DEAD });
    await cache.get('k');
    const started = Date.now();
    await cache.disconnect();
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('refuses configure() after first use', async () => {
    const cache = makeCache();
    await cache.get('k');
    expect(() => cache.configure({ prefix: 'x:' })).toThrow(/before the first cache operation/);
  });

  it('can use a client the application already owns, and leaves it open', async () => {
    const client = createClient({ socket: { host: '127.0.0.1', port: REDIS_PORT } });
    await client.connect();
    const cache = createCache({ client, prefix: uniquePrefix(), logger: null });
    await cache.set('k', 'shared', 60);
    expect(await cache.get('k')).toBe('shared');
    await cache.disconnect();
    expect(client.isReady).toBe(true);
    await client.close();
  });
});

describe('authentication and TLS', () => {
  it('authenticates with an ACL username and password', async () => {
    const cache = makeCache({ redis: { username: 'cacheuser', password: 'cachepass' } });
    await cache.connect();
    expect(await cache.set('k', 1, 60)).toBe(true);
  });

  it('never becomes ready with a wrong password, and reports why', async () => {
    const cache = makeCache({ redis: { username: 'cacheuser', password: 'wrong', connectTimeout: 1000 } });
    const events = recordEvents(cache);
    await expect(cache.connect({ timeoutMs: 1000 })).rejects.toBeInstanceOf(CacheConnectionError);
    expect(events.of('connection:error').some((e) => /WRONGPASS|invalid/i.test(e.error.message))).toBe(true);
  });

  it('connects over TLS with a custom CA', async () => {
    const ca = readFileSync(new URL('../../docker/certs/ca.crt', import.meta.url));
    const cache = makeCache({
      redis: {
        host: 'localhost',
        port: REDIS_TLS_PORT,
        tls: true,
        username: 'cacheuser',
        password: 'cachepass',
        socket: { ca },
      },
    });
    await cache.connect();
    await cache.tags(['t']).set('k', 'over-tls', 60);
    expect(await cache.get('k')).toBe('over-tls');
  });

  it('rejects a TLS server whose certificate it cannot verify', async () => {
    const cache = makeCache({
      redis: { host: 'localhost', port: REDIS_TLS_PORT, tls: true, connectTimeout: 1000 },
    });
    const events = recordEvents(cache);
    await expect(cache.connect({ timeoutMs: 1000 })).rejects.toBeInstanceOf(CacheConnectionError);
    expect(events.of('connection:error').some((e) => /certificate/i.test(e.error.message))).toBe(true);
  });
});

describe('scripts', () => {
  it('reloads Lua scripts after Redis loses its script cache', async () => {
    const cache = makeCache();
    const raw = await rawClient();
    await cache.set('k', 1, 60);
    await raw.scriptFlush();
    expect(await cache.set('k', 2, 60)).toBe(true);
    expect(await cache.forget('k')).toBe(true);
  });
});

describe('concurrency', () => {
  it('handles many parallel operations on one connection', async () => {
    const cache = makeCache();
    await Promise.all(Array.from({ length: 300 }, (_, i) => cache.tags([`t${i % 5}`]).set(`k${i}`, i, 60)));
    const values = await Promise.all(Array.from({ length: 300 }, (_, i) => cache.get(`k${i}`)));
    expect(values).toEqual(Array.from({ length: 300 }, (_, i) => i));
    const flushed = await Promise.all([0, 1, 2, 3, 4].map((t) => cache.tags([`t${t}`]).flush()));
    expect(flushed.reduce((a, b) => a + b, 0)).toBe(300);
  });
});

describe('shutdown handlers', () => {
  const SHUTDOWN = Symbol.for('cache-remember.shutdown');
  const before = process.listeners('SIGTERM').slice();

  afterEach(() => {
    for (const l of process.listeners('SIGTERM')) if (!before.includes(l)) process.off('SIGTERM', l);
    for (const l of process.listeners('SIGINT')) if (!before.includes(l)) process.off('SIGINT', l);
    delete globalThis[SHUTDOWN];
  });

  it('registers one listener per signal however often it is installed', () => {
    const a = makeCache();
    const b = makeCache();
    const count = process.listenerCount('SIGTERM');
    a.installShutdownHandlers();
    a.installShutdownHandlers();
    b.installShutdownHandlers();
    expect(process.listenerCount('SIGTERM')).toBe(count + 1);
    expect(globalThis[SHUTDOWN].caches.size).toBe(2);
  });

  it('disconnects every registered cache when the signal arrives', async () => {
    const a = makeCache();
    await a.set('k', 1, 60);
    a.installShutdownHandlers({ signals: ['SIGTERM'] });
    // Keep the test process alive: another listener means the signal is not re-raised.
    const keepAlive = () => {};
    process.on('SIGTERM', keepAlive);
    const ours = process.listeners('SIGTERM').find((l) => !before.includes(l) && l !== keepAlive);
    await ours('SIGTERM');
    expect(a.isReady).toBe(false);
  });
});

describe('instrumentation', () => {
  it('keeps working when a listener throws', async () => {
    const cache = makeCache();
    cache.on('set', () => {
      throw new Error('broken metrics');
    });
    expect(await cache.set('k', 1, 60)).toBe(true);
  });

  it('unsubscribes', async () => {
    const cache = makeCache();
    const listener = vi.fn();
    const off = cache.on('hit', listener);
    await cache.set('k', 1, 60);
    await cache.get('k');
    off();
    await cache.get('k');
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('logs failures through the configured logger', async () => {
    const logger = { warn: vi.fn(), error: vi.fn() };
    const cache = createCache({ redis: DEAD, logger, prefix: uniquePrefix() });
    await cache.get('k');
    await cache.disconnect();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ op: 'get', key: 'k', err: expect.any(CacheConnectionError) }),
      'cache get failed',
    );
  });
});
