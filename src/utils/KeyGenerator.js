import { CacheValidationError } from '../errors/CacheError.js';

const MAX_KEY_LENGTH = 512;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/**
 * @param {unknown} value
 * @param {string} what  'key' or 'tag', for error messages
 * @returns {string}
 */
export function validateName(value, what = 'key') {
  if (typeof value !== 'string' || value.length === 0) {
    throw new CacheValidationError(`Cache ${what} must be a non-empty string`);
  }
  if (value.length > MAX_KEY_LENGTH) {
    throw new CacheValidationError(`Cache ${what} is longer than ${MAX_KEY_LENGTH} characters`);
  }
  if (CONTROL_CHARS.test(value)) {
    throw new CacheValidationError(`Cache ${what} must not contain control characters`);
  }
  return value;
}

/**
 * Builds every Redis key the library uses from one namespace prefix.
 *
 *   <prefix>cache:<key>       the entry
 *   <prefix>stale:<key>       stale copy kept for the lock-timeout fallback
 *   <prefix>keytags:<key>     Set of the entry's tag names (reverse index)
 *   <prefix>tag:<tag>         Sorted Set of entry keys carrying the tag
 *   <prefix>lock:<key>        remember() lock
 *   <prefix>gen:key:<key>     invalidation generation of one key
 *   <prefix>gen:tag:<tag>     invalidation generation of one tag
 *   <prefix>gen:all           invalidation generation of the whole namespace
 *
 * Each kind has its own segment, so a user key can never collide with a tag,
 * lock or index key.
 */
export class KeyGenerator {
  /** @param {string} prefix  e.g. "lms:"; a trailing ":" is added when missing */
  constructor(prefix) {
    if (typeof prefix !== 'string' || prefix.length === 0) {
      throw new CacheValidationError('Cache prefix must be a non-empty string');
    }
    this.prefix = prefix.endsWith(':') ? prefix : `${prefix}:`;
    this.entryPrefix = `${this.prefix}cache:`;
    this.stalePrefix = `${this.prefix}stale:`;
    this.reversePrefix = `${this.prefix}keytags:`;
    this.tagPrefix = `${this.prefix}tag:`;
    this.lockPrefix = `${this.prefix}lock:`;
    this.keyGenPrefix = `${this.prefix}gen:key:`;
    this.tagGenPrefix = `${this.prefix}gen:tag:`;
    this.allGenKey = `${this.prefix}gen:all`;
  }

  /** @param {string} key */ entry(key) { return this.entryPrefix + key; }
  /** @param {string} key */ stale(key) { return this.stalePrefix + key; }
  /** @param {string} key */ reverse(key) { return this.reversePrefix + key; }
  /** @param {string} tag */ tag(tag) { return this.tagPrefix + tag; }
  /** @param {string} key */ lock(key) { return this.lockPrefix + key; }
  /** @param {string} key */ keyGen(key) { return this.keyGenPrefix + key; }
  /** @param {string} tag */ tagGen(tag) { return this.tagGenPrefix + tag; }
}

/**
 * Build a cache key from parts.
 *
 *   buildKey(['course', 101])            -> "course:101"
 *   buildKey(['course', 101, 'chapters']) -> "course:101:chapters"
 *
 * Each part is URI-encoded, so a part containing ":" cannot forge another
 * key's shape. The first part may not be "tenant": that segment is reserved
 * for tenant scoping (see tenantScope), which Cache.forTenant() applies.
 *
 * @param {Array<string|number>} parts
 * @returns {string}
 */
export function buildKey(parts) {
  if (parts.length === 0) {
    throw new CacheValidationError('Cache.key() needs at least one part');
  }
  const encoded = parts.map((part) => encodePart(part, 'key part'));
  if (encoded[0] === 'tenant') {
    throw new CacheValidationError(
      'The first key part must not be "tenant"; it is reserved. Use Cache.forTenant(id) to scope keys to a tenant',
    );
  }
  return validateName(encoded.join(':'));
}

/**
 * @param {unknown} part
 * @param {string} what
 * @returns {string}
 */
export function encodePart(part, what) {
  if (typeof part === 'number' && Number.isFinite(part)) return String(part);
  if (typeof part === 'bigint') return part.toString();
  if (typeof part === 'string' && part.length > 0) return encodeURIComponent(part);
  throw new CacheValidationError(`Each ${what} must be a non-empty string or a finite number`);
}

// ------------------------------------------------------------------ scopes

const TENANT = 'tenant:';

/**
 * Turns the keys and tags a caller passes into the names stored in Redis.
 *
 * @typedef {object} Scope
 * @property {string|number|bigint|undefined} tenantId  undefined for the global scope
 * @property {string|undefined} tenantTag  tag carried by every entry of the tenant ("tenant:<id>")
 * @property {(key: string) => string} key
 * @property {(tag: string) => string} tag
 */

/**
 * @param {string} name
 * @param {string} what  'key' or 'tag'
 * @param {string} hint
 */
function assertUnscoped(name, what, hint) {
  if (name.startsWith(TENANT)) {
    throw new CacheValidationError(`Cache ${what} "${name}" starts with "${TENANT}", which is reserved; ${hint}`);
  }
  return name;
}

const GLOBAL_HINT = 'use Cache.forTenant(id) for tenant data';
const TENANT_HINT = 'tenant keys and tags are scoped automatically, so pass them without the tenant';

/**
 * Global entries: keys and tags are stored as given. Names starting with
 * "tenant:" are rejected, so global code can never read, write or flush a
 * tenant's data by spelling out its key.
 * @type {Readonly<Scope>}
 */
export const GLOBAL_SCOPE = Object.freeze({
  tenantId: undefined,
  tenantTag: undefined,
  key: (key) => assertUnscoped(validateName(key), 'key', GLOBAL_HINT),
  tag: (tag) => assertUnscoped(validateName(tag, 'tag'), 'tag', GLOBAL_HINT),
});

/**
 * One tenant's entries: key "course:101" is stored as "tenant:<id>:course:101",
 * tag "course:101" as "tenant:<id>:course:101". The id is URI-encoded, so it
 * contains no ":" and "tenant:<id>:" identifies exactly one tenant.
 *
 * @param {unknown} tenantId  non-empty string, finite number or bigint
 * @returns {Readonly<Scope>}
 */
export function tenantScope(tenantId) {
  const id = encodePart(tenantId, 'tenant id');
  const prefix = `${TENANT}${id}:`;
  return Object.freeze({
    tenantId: /** @type {string|number|bigint} */ (tenantId),
    tenantTag: `${TENANT}${id}`,
    key: (key) => validateName(prefix + assertUnscoped(validateName(key), 'key', TENANT_HINT)),
    tag: (tag) => validateName(prefix + assertUnscoped(validateName(tag, 'tag'), 'tag', TENANT_HINT), 'tag'),
  });
}
