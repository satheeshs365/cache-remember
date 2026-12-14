import { SerializationError } from '../errors/CacheError.js';

/** Version of the stored envelope. Bump it when the format changes. */
export const FORMAT_VERSION = 1;

/**
 * Values are stored as a JSON envelope: {"v":1,"d":<value>}.
 *
 * The envelope is what lets a cached `null` be told apart from a missing key:
 * a missing key has no envelope at all. The version lets a later release
 * change the format; envelopes with an unknown version are treated as misses.
 *
 * `undefined` at the top level is stored as `null` (JSON has no undefined).
 * Inside objects, JSON rules apply: undefined properties are dropped, Dates
 * become ISO strings, class instances become plain objects (via toJSON).
 */
export const Serializer = {
  /**
   * @param {unknown} value
   * @returns {string}
   * @throws {SerializationError}
   */
  serialize(value) {
    if (typeof value === 'function' || typeof value === 'symbol') {
      throw new SerializationError(`Cannot cache a value of type ${typeof value}`);
    }
    let json;
    try {
      json = JSON.stringify({ v: FORMAT_VERSION, d: value === undefined ? null : value });
    } catch (err) {
      throw new SerializationError(`Cannot serialize value: ${err.message}`, { cause: err });
    }
    return json;
  },

  /**
   * @param {string} raw
   * @returns {{ ok: true, value: unknown } | { ok: false, reason: 'version' }}
   *   ok:false means the envelope has a version this release does not read.
   * @throws {SerializationError} when the stored text is not a valid envelope
   */
  deserialize(raw) {
    let envelope;
    try {
      envelope = JSON.parse(raw);
    } catch (err) {
      throw new SerializationError(`Cached value is not valid JSON: ${err.message}`, { cause: err });
    }
    if (envelope === null || typeof envelope !== 'object' || !('v' in envelope)) {
      throw new SerializationError('Cached value is not a cache envelope');
    }
    if (envelope.v !== FORMAT_VERSION) {
      return { ok: false, reason: 'version' };
    }
    return { ok: true, value: envelope.d ?? null };
  },
};
