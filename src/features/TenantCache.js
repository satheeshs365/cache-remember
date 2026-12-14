import { CacheValidationError } from '../errors/CacheError.js';
import { INTERNAL, scopeTags, TaggedCache } from './CacheTags.js';

/**
 * The cache as seen by one tenant. Obtain one with Cache.forTenant(id), or
 * use Cache.tenant inside Cache.runWithTenant(id, fn).
 *
 * Immutable and cheap (no I/O): create one per request. Everything is scoped
 * automatically, so pass keys and tags without the tenant:
 *
 *   key "course:101"  -> stored as "tenant:<id>:course:101"
 *   tag "course:101"  -> stored as "tenant:<id>:course:101"
 *
 * With tenantTag on (the default), every entry also carries the tag
 * "tenant:<id>", which is what flush() uses to drop the tenant's cache.
 */
export class TenantCache {
  #cache;
  #scope;

  /**
   * @param {import('../Cache.js').CacheManager} cache
   * @param {import('../utils/KeyGenerator.js').Scope} scope  from tenantScope()
   */
  constructor(cache, scope) {
    this.#cache = cache;
    this.#scope = scope;
  }

  /** The tenant id this view was created with. */
  get tenantId() {
    return this.#scope.tenantId;
  }

  /**
   * @template T
   * @param {string} key
   * @param {T} [defaultValue]  returned on a miss
   * @returns {Promise<unknown | T>}
   */
  async get(key, defaultValue = undefined) {
    return this.#cache[INTERNAL].get(this.#scope, this.#scope.key(key), defaultValue);
  }

  /**
   * @param {string} key
   * @param {unknown} value
   * @param {number} [ttl]  seconds, default CACHE_DEFAULT_TTL
   * @returns {Promise<boolean>}
   */
  async set(key, value, ttl) {
    const internal = this.#cache[INTERNAL];
    return internal.set(this.#scope, this.#scope.key(key), value, ttl, internal.entryTags(this.#scope, []));
  }

  /** @param {string} key @returns {Promise<boolean>} */
  async has(key) {
    return this.#cache[INTERNAL].has(this.#scope, this.#scope.key(key));
  }

  /** @param {string} key @returns {Promise<boolean>} */
  async forget(key) {
    return this.#cache[INTERNAL].forget(this.#scope, this.#scope.key(key));
  }

  /**
   * Same as Cache.remember(), scoped to this tenant.
   * @template T
   * @param {string} key
   * @param {number|null|undefined} ttl
   * @param {() => T | Promise<T>} callback
   * @param {{ requireLock?: boolean }} [options]
   */
  async remember(key, ttl, callback, options = {}) {
    const internal = this.#cache[INTERNAL];
    return internal.remember(this.#scope, this.#scope.key(key), ttl, callback, {
      requireLock: options.requireLock,
      tags: internal.entryTags(this.#scope, []),
    });
  }

  /**
   * Scope operations to tags of this tenant. Flushing them affects only this tenant.
   * @param {string | string[]} tags
   * @returns {TaggedCache}
   */
  tags(tags) {
    return new TaggedCache(this.#cache, this.#scope, scopeTags(tags, this.#scope));
  }

  /**
   * Drop every entry of this tenant, by flushing the "tenant:<id>" tag.
   * Needs tenantTag (on by default); throws CacheValidationError when it is off.
   * @returns {Promise<number>} number of live entries deleted
   */
  async flush() {
    const internal = this.#cache[INTERNAL];
    if (!internal.tenantTagEnabled()) {
      throw new CacheValidationError(
        'forTenant(id).flush() needs the tenant tag, which is turned off (tenantTag: false / CACHE_TENANT_TAG=false)',
      );
    }
    return internal.flushTags(this.#scope, [this.#scope.tenantTag]);
  }
}
