import { createClient } from 'redis';
import { REDIS_PORT } from './helpers.js';

/** Fail fast with a clear message when the test Redis is not running. */
export default async function setup() {
  const client = createClient({ socket: { host: '127.0.0.1', port: REDIS_PORT, reconnectStrategy: false } });
  client.on('error', () => {});
  try {
    await client.connect();
    await client.ping();
  } catch {
    throw new Error(
      `Integration tests need Redis on 127.0.0.1:${REDIS_PORT}. Start it with: npm run redis:up`,
    );
  } finally {
    if (client.isOpen) await client.close();
  }
}
