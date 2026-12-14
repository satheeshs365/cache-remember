import { randomUUID } from 'node:crypto';
import net from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { createClient } from 'redis';
import { createCache } from '../../src/index.js';

export const REDIS_PORT = Number(process.env.TEST_REDIS_PORT ?? 6390);
export const REDIS_TLS_PORT = Number(process.env.TEST_REDIS_TLS_PORT ?? 6391);
export const BASE_REDIS = { host: '127.0.0.1', port: REDIS_PORT, tls: false };

export { sleep };

/** A unique namespace per test so suites never see each other's keys. */
export function uniquePrefix() {
  return `t-${randomUUID().slice(0, 8)}:`;
}

const opened = new Set();

/**
 * A cache on the test Redis with its own prefix. Pass the same prefix to
 * several makeCache() calls to simulate several application instances.
 */
export function makeCache(overrides = {}) {
  const cache = createCache({
    prefix: overrides.prefix ?? uniquePrefix(),
    logger: null,
    lockRetryDelay: 20,
    lockMaxRetryDelay: 60,
    ...overrides,
    redis: { ...BASE_REDIS, ...overrides.redis },
  });
  opened.add(cache);
  return cache;
}

/** Plain node-redis client for inspecting and tampering with keys. */
export async function rawClient() {
  const client = createClient({ socket: { host: '127.0.0.1', port: REDIS_PORT } });
  client.on('error', () => {});
  await client.connect();
  opened.add({ disconnect: () => client.isOpen && client.close() });
  return client;
}

export async function closeAll() {
  await Promise.allSettled([...opened].map((c) => c.disconnect()));
  opened.clear();
}

/** Collect events of one cache: events.names(), events.of('lock:lost'). */
export function recordEvents(cache) {
  const list = [];
  cache.on('*', (name, payload) => list.push({ name, payload }));
  return {
    list,
    names: () => list.map((e) => e.name),
    of: (name) => list.filter((e) => e.name === name).map((e) => e.payload),
  };
}

/**
 * TCP proxy in front of the test Redis. Lets a test cut the connection
 * (down), restore it (up) or swallow traffic without answering (blackhole).
 */
export async function startProxy(targetPort = REDIS_PORT) {
  const sockets = new Set();
  let blackhole = false;
  let server;
  let port = 0;

  const listen = () =>
    new Promise((resolve) => {
      server = net.createServer((client) => {
        sockets.add(client);
        client.on('close', () => sockets.delete(client));
        client.on('error', () => {});
        if (blackhole) {
          client.on('data', () => {});
          return;
        }
        const upstream = net.connect(targetPort, '127.0.0.1');
        sockets.add(upstream);
        upstream.on('close', () => sockets.delete(upstream));
        upstream.on('error', () => client.destroy());
        client.on('close', () => upstream.destroy());
        upstream.on('close', () => client.destroy());
        client.on('data', (chunk) => {
          if (!blackhole) upstream.write(chunk);
        });
        upstream.on('data', (chunk) => client.write(chunk));
      });
      server.listen(port, '127.0.0.1', () => {
        port = server.address().port;
        resolve();
      });
    });

  await listen();

  const proxy = {
    get port() {
      return port;
    },
    /** Stop accepting and drop every open connection. */
    async down() {
      await new Promise((resolve) => {
        server.close(() => resolve());
        for (const s of sockets) s.destroy();
      });
    },
    /** Listen again on the same port. */
    async up() {
      await listen();
    },
    /** Keep connections open but never forward or answer. */
    setBlackhole(value) {
      blackhole = value;
    },
  };
  opened.add({ disconnect: () => proxy.down().catch(() => {}) });
  return proxy;
}

/** Poll until fn() is truthy or timeoutMs passes. */
export async function waitFor(fn, timeoutMs = 5000, stepMs = 25) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    if (await fn()) return;
    if (Date.now() > until) throw new Error('waitFor timed out');
    await sleep(stepMs);
  }
}
