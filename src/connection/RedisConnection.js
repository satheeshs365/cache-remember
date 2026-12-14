import { isIP } from 'node:net';
import { createClient } from 'redis';
import { CacheConnectionError } from '../errors/CacheError.js';

/**
 * Owns one node-redis client for the process (one per Cache instance; the
 * exported Cache facade is a singleton, so one per process in practice).
 *
 * - Connects lazily on first use, in the background. While Redis is down,
 *   commands fail fast with CacheConnectionError instead of queueing
 *   (disableOfflineQueue), so the failure policy decides what happens.
 * - Reconnects forever with exponential backoff and full jitter, capped at
 *   reconnectMaxDelay. It never exits the process.
 * - Every command carries a timeout (commandTimeout), also after it was sent.
 */
export class RedisConnection {
  /**
   * @param {import('../config.js').CacheConfig} config
   * @param {(event: string, payload: object) => void} emit
   */
  constructor(config, emit) {
    this.config = config;
    this.emit = emit;
    /** @type {import('redis').RedisClientType | null} */
    this.client = null;
    /** Client handed in by the application: we never connect or close it. */
    this.external = Boolean(config.client);
    /** @type {Promise<unknown> | null} */
    this.connecting = null;
    /**
     * Settles when the first connection attempt has an outcome (ready, error
     * or connectTimeout). Until then commands wait instead of failing, so the
     * first requests after boot are not treated as an outage.
     * @type {Promise<void> | null}
     */
    this.firstAttempt = null;
    this.closed = false;
  }

  /**
   * The client, ready for commands if Redis is reachable. On the first call
   * it waits for the first connection attempt; afterwards it never waits, so
   * an outage fails fast (ClientOfflineError -> CacheConnectionError).
   * @returns {Promise<import('redis').RedisClientType>}
   */
  async acquire() {
    const client = this.getClient();
    if (!client.isReady && this.firstAttempt) await this.firstAttempt;
    return client;
  }

  /**
   * The client, connecting it in the background on first call.
   * Commands sent while it is not ready reject with ClientOfflineError.
   * @returns {import('redis').RedisClientType}
   */
  getClient() {
    if (this.closed) {
      throw new CacheConnectionError('Cache has been disconnected');
    }
    if (!this.client) {
      this.client = this.external ? this.config.client : this.#create();
    }
    if (!this.external && !this.client.isOpen && !this.connecting) {
      this.firstAttempt = this.#firstOutcome(this.client);
      this.connecting = this.client.connect().catch((err) => {
        // connect() only rejects when the client is closed while connecting
        // (reconnectStrategy never gives up). Nothing to do but record it.
        if (!this.closed) this.emit('connection:error', { error: err });
      });
    }
    return this.client;
  }

  /**
   * Connect and wait until Redis is ready, or until `timeoutMs` passes.
   * Optional: operations connect on their own. Use it at startup when the
   * service should not take traffic before the cache works.
   *
   * @param {{ timeoutMs?: number }} [options]
   * @returns {Promise<void>}
   * @throws {CacheConnectionError} when not ready in time (connecting continues in the background)
   */
  async connect({ timeoutMs = this.config.redis.connectTimeout } = {}) {
    const client = this.getClient();
    if (client.isReady) return;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        client.off('ready', onReady);
        reject(new CacheConnectionError(`Redis not ready after ${timeoutMs} ms`));
      }, timeoutMs);
      timer.unref?.();
      const onReady = () => {
        clearTimeout(timer);
        resolve();
      };
      client.once('ready', onReady);
    });
  }

  /** @returns {boolean} */
  get isReady() {
    return Boolean(this.client?.isReady);
  }

  /**
   * Close the connection gracefully: pending replies are awaited, then the
   * socket closes. Falls back to destroy() if that takes over `timeoutMs`.
   * An external client is left open. Safe to call more than once.
   *
   * @param {{ timeoutMs?: number }} [options]
   */
  async disconnect({ timeoutMs = 5000 } = {}) {
    if (this.closed) return;
    this.closed = true;
    const client = this.client;
    if (!client || this.external) return;
    if (!client.isOpen) return;
    if (!client.isReady) {
      // Still trying to (re)connect: nothing in flight worth waiting for.
      client.destroy();
      await this.connecting;
      return;
    }
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(resolve, timeoutMs, 'timeout');
      timer.unref?.();
    });
    const outcome = await Promise.race([client.close().then(() => 'closed', () => 'failed'), timeout]);
    clearTimeout(timer);
    if (outcome !== 'closed' && client.isOpen) client.destroy();
  }

  /**
   * @param {import('redis').RedisClientType} client
   * @returns {Promise<void>}
   */
  #firstOutcome(client) {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        client.off('ready', done);
        client.off('error', done);
        client.off('end', done);
        this.firstAttempt = null;
        resolve();
      };
      const timer = setTimeout(done, this.config.redis.connectTimeout);
      timer.unref?.();
      client.once('ready', done);
      client.once('error', done);
      client.once('end', done);
    });
  }

  /** @returns {import('redis').RedisClientType} */
  #create() {
    const r = this.config.redis;
    const socket = {
      host: r.host,
      port: r.port,
      connectTimeout: r.connectTimeout,
      reconnectStrategy: (retries) => reconnectDelay(retries, r.reconnectBaseDelay, r.reconnectMaxDelay),
      // SNI must be a hostname (RFC 6066); ElastiCache endpoints always are.
      ...(r.tls ? { tls: true, ...(isIP(r.host) ? {} : { servername: r.host }) } : {}),
      ...(r.socket ?? {}),
    };

    const client = createClient({
      socket,
      username: r.username,
      password: r.password,
      database: r.db,
      // RESP2 replies are the same on every Redis/ElastiCache version.
      RESP: 2,
      disableOfflineQueue: true,
      pingInterval: r.pingInterval > 0 ? r.pingInterval : undefined,
      commandOptions: { timeout: r.commandTimeout, rejectInFlight: true },
    });

    // node-redis emits 'error' on every failed (re)connect attempt; without a
    // listener EventEmitter would throw and crash the process.
    client.on('error', (error) => this.emit('connection:error', { error }));
    client.on('reconnecting', () => this.emit('connection:reconnecting', {}));
    client.on('ready', () => this.emit('connection:ready', {}));
    client.on('end', () => this.emit('connection:end', {}));
    return client;
  }
}

/**
 * Exponential backoff with full jitter, floored at the base delay:
 * max(base, random(0, min(max, base * 2^retries))). The floor keeps a fast
 * retry loop from hammering a Redis that is coming back up.
 * @param {number} retries
 * @param {number} base
 * @param {number} max
 * @returns {number}
 */
export function reconnectDelay(retries, base, max) {
  const ceiling = Math.min(max, base * 2 ** Math.min(retries, 30));
  return Math.max(base, Math.floor(Math.random() * ceiling));
}
