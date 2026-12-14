/**
 * Base class for every error this library throws.
 *
 * `code` tells the kinds apart without `instanceof`:
 *   CACHE_ERROR        a Redis command failed (the server replied with an error)
 *   CACHE_CONNECTION   Redis could not be reached, or the command timed out
 *   CACHE_SERIALIZATION a value could not be encoded or decoded
 *   CACHE_VALIDATION   a key, tag or TTL argument was invalid
 *   CACHE_LOCK_TIMEOUT remember() gave up waiting for another process's lock
 */
export class CacheError extends Error {
  /**
   * @param {string} message
   * @param {{ cause?: unknown, code?: string }} [options]
   */
  constructor(message, { cause, code = 'CACHE_ERROR' } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'CacheError';
    this.code = code;
  }
}

/** Redis was unreachable, the client was closed, or a command timed out. */
export class CacheConnectionError extends CacheError {
  /**
   * @param {string} message
   * @param {{ cause?: unknown }} [options]
   */
  constructor(message, { cause } = {}) {
    super(message, { cause, code: 'CACHE_CONNECTION' });
    this.name = 'CacheConnectionError';
  }
}

/** A value could not be serialized to, or deserialized from, the cache format. */
export class SerializationError extends CacheError {
  /**
   * @param {string} message
   * @param {{ cause?: unknown }} [options]
   */
  constructor(message, { cause } = {}) {
    super(message, { cause, code: 'CACHE_SERIALIZATION' });
    this.name = 'SerializationError';
  }
}

/** An argument (key, tag, TTL, callback) was invalid. Always thrown, whatever the failure policy. */
export class CacheValidationError extends CacheError {
  /** @param {string} message */
  constructor(message) {
    super(message, { code: 'CACHE_VALIDATION' });
    this.name = 'CacheValidationError';
  }
}
