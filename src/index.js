import { CacheManager } from './Cache.js';

/**
 * The process-wide cache. Configure it with environment variables, or call
 * Cache.configure({...}) before the first operation.
 */
export const Cache = new CacheManager();

/**
 * Create a separate cache (own config and connection), e.g. for tests or a
 * second namespace. Most services only need the shared `Cache`.
 * @param {Partial<import('./config.js').CacheConfig>} [config]
 * @returns {CacheManager}
 */
export function createCache(config = {}) {
  return new CacheManager(config);
}

export default Cache;
export { CacheManager };
export { TaggedCache } from './features/CacheTags.js';
export { TenantCache } from './features/TenantCache.js';
export { loadConfig } from './config.js';
export {
  CacheError,
  CacheConnectionError,
  SerializationError,
  CacheValidationError,
} from './errors/CacheError.js';
export { LockTimeoutError } from './errors/LockTimeoutError.js';

// Types only (no runtime values), for TypeScript users:
//   import type { CacheConfig, CacheEventMap } from 'cache-remember';
/** @typedef {import('./config.js').CacheConfig} CacheConfig */
/** @typedef {import('./config.js').RedisOptions} RedisOptions */
/** @typedef {import('./config.js').Logger} Logger */
/** @typedef {import('./types.js').TenantId} TenantId */
/** @typedef {import('./types.js').CacheEventMap} CacheEventMap */
/** @typedef {import('./types.js').CacheEventName} CacheEventName */
/** @typedef {import('./types.js').CacheEventArgs} CacheEventArgs */
