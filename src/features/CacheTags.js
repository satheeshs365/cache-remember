import { CacheValidationError } from '../errors/CacheError.js';

/** Key under which CacheManager exposes internals to the scoped views. Not exported publicly. */
export const INTERNAL = Symbol('cache-remember.internal');

/**
 * Validate, scope and de-duplicate the tags given to tags().
 * @param {string | string[]} tags
 * @param {import('../utils/KeyGenerator.js').Scope} scope
 * @returns {string[]}  tag names as stored
 */
export function scopeTags(tags, scope) {
  const list = Array.isArray(tags) ? tags : [tags];
  if (list.length === 0) throw new CacheValidationError('tags() needs at least one tag');
  return [...new Set(list.map((t) => scope.tag(t)))];
}

/**
 * Cache operations bound to a set of tags. Obtain one with Cache.tags([...])
 * or Cache.forTenant(id).tags([...]).
 *
 * Tags do not change the key an entry is stored under: an entry written as
 * Cache.tags(['courses']).set('course:101', ...) is read back with
 * Cache.get('course:101') as well as Cache.tags([...]).get('course:101').
 *
 * Writing a key replaces its tag set: the entry belongs only to the tags of
 * its latest write (an untagged set() removes it from all tags).
 */
export class TaggedCache {
  #cache;
  #scope;
  #tags;

  /**
   * @param {import('../Cache.js').CacheManager} cache
   * @param {import('../utils/KeyGenerator.js').Scope} scope
   * @param {string[]} tags  already scoped and de-duplicated (see scopeTags)
   */
  constructor(cache, scope, tags) {
    this.#cache = cache;
    this.#scope = scope;
    this.#tags = tags;
  }

  /** The tag names as stored in Redis (tenant tags include "tenant:<id>:"). */
  get tagNames() {
    return [...this.#tags];
  }

  /**
   * Read a value. On a miss: undefined.
   * Name the type you expect: `await Cache.get<Course>('course:101')`.
   * @template [T=unknown]
   * @overload
   * @param {string} key
   * @returns {Promise<T | undefined>}
   */
  /**
   * Read a value. On a miss: defaultValue.
   * @template T
   * @overload
   * @param {string} key
   * @param {T} defaultValue
   * @returns {Promise<T>}
   */
  /**
   * @param {string} key
   * @param {unknown} [defaultValue]
   * @returns {Promise<unknown>}
   */
  async get(key, defaultValue) {
    return this.#cache[INTERNAL].get(this.#scope, this.#scope.key(key), defaultValue);
  }

  /** @param {string} key @returns {Promise<boolean>} */
  async has(key) {
    return this.#cache[INTERNAL].has(this.#scope, this.#scope.key(key));
  }

  /**
   * Store a value and register it under every tag of this instance, atomically.
   * @param {string} key
   * @param {unknown} value
   * @param {number} [ttl] seconds, default CACHE_DEFAULT_TTL
   * @returns {Promise<boolean>} true when stored; false only under fail-open when Redis failed
   */
  async set(key, value, ttl) {
    const internal = this.#cache[INTERNAL];
    return internal.set(this.#scope, this.#scope.key(key), value, ttl, internal.entryTags(this.#scope, this.#tags));
  }

  /**
   * Like Cache.remember(), registering the computed entry under these tags.
   * A tag flush that happens while the callback runs prevents the write.
   * @template T
   * @param {string} key
   * @param {number|null|undefined} ttl
   * @param {() => T | Promise<T>} callback
   * @param {{ requireLock?: boolean }} [options]
   * @returns {Promise<T>}
   */
  async remember(key, ttl, callback, options = {}) {
    const internal = this.#cache[INTERNAL];
    return internal.remember(this.#scope, this.#scope.key(key), ttl, callback, {
      requireLock: options.requireLock,
      tags: internal.entryTags(this.#scope, this.#tags),
    });
  }

  /** @param {string} key @returns {Promise<boolean>} */
  async forget(key) {
    return this.#cache[INTERNAL].forget(this.#scope, this.#scope.key(key));
  }

  /**
   * Invalidate every entry that carries ANY of these tags (union semantics).
   * @returns {Promise<number>} number of live entries deleted
   */
  async flush() {
    return this.#cache[INTERNAL].flushTags(this.#scope, this.#tags);
  }
}
