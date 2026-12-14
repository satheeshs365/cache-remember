import { afterAll, describe, expect, it } from 'vitest';
import { CacheValidationError, SerializationError } from '../../src/index.js';
import { closeAll, makeCache, rawClient, recordEvents, sleep, uniquePrefix } from './helpers.js';

afterAll(closeAll);

describe('basic operations', () => {
  it('sets and gets a value', async () => {
    const cache = makeCache();
    expect(await cache.set('course:101', { id: 101, title: 'Algebra' }, 60)).toBe(true);
    expect(await cache.get('course:101')).toEqual({ id: 101, title: 'Algebra' });
  });

  it('returns undefined, or the default, on a miss', async () => {
    const cache = makeCache();
    expect(await cache.get('missing')).toBeUndefined();
    expect(await cache.get('missing', 'fallback')).toBe('fallback');
  });

  it('distinguishes a cached null from a missing key', async () => {
    const cache = makeCache();
    await cache.set('nothing', null, 60);
    expect(await cache.get('nothing', 'MISS')).toBeNull();
    expect(await cache.has('nothing')).toBe(true);
    expect(await cache.has('really-missing')).toBe(false);
  });

  it.each([
    ['false', false],
    ['zero', 0],
    ['empty string', ''],
    ['empty array', []],
    ['empty object', {}],
  ])('caches %s as a hit', async (_label, value) => {
    const cache = makeCache();
    await cache.set('falsy', value, 60);
    expect(await cache.get('falsy', 'MISS')).toEqual(value);
  });

  it('stores undefined as null', async () => {
    const cache = makeCache();
    await cache.set('u', undefined, 60);
    expect(await cache.get('u', 'MISS')).toBeNull();
  });

  it('expires entries after their TTL', async () => {
    const cache = makeCache();
    await cache.set('short', 'v', 1);
    expect(await cache.get('short')).toBe('v');
    await sleep(1150);
    expect(await cache.get('short', 'MISS')).toBe('MISS');
    expect(await cache.has('short')).toBe(false);
  });

  it('sets the Redis TTL in milliseconds from seconds', async () => {
    const prefix = uniquePrefix();
    const cache = makeCache({ prefix });
    const raw = await rawClient();
    await cache.set('ttl', 1, 120);
    const pttl = await raw.pTTL(`${prefix}cache:ttl`);
    expect(pttl).toBeGreaterThan(119_000);
    expect(pttl).toBeLessThanOrEqual(120_000);
  });

  it('uses CACHE_DEFAULT_TTL when no TTL is given', async () => {
    const prefix = uniquePrefix();
    const cache = makeCache({ prefix, defaultTtl: 42 });
    const raw = await rawClient();
    await cache.set('d', 1);
    expect(await raw.pTTL(`${prefix}cache:d`)).toBeGreaterThan(41_000);
  });

  it('forgets a key and reports whether it existed', async () => {
    const cache = makeCache();
    await cache.set('k', 1, 60);
    expect(await cache.forget('k')).toBe(true);
    expect(await cache.get('k', 'MISS')).toBe('MISS');
    expect(await cache.forget('k')).toBe(false);
  });

  it('throws SerializationError and stores nothing for unserializable values', async () => {
    const cache = makeCache();
    await expect(cache.set('bad', { n: 1n }, 60)).rejects.toBeInstanceOf(SerializationError);
    expect(await cache.has('bad')).toBe(false);
  });

  it.each([
    ['empty key', () => makeCache().get('')],
    ['non-string key', () => makeCache().set(5, 1, 60)],
    ['zero TTL', () => makeCache().set('k', 1, 0)],
    ['negative TTL', () => makeCache().set('k', 1, -5)],
    ['fractional TTL', () => makeCache().set('k', 1, 1.5)],
    ['string TTL', () => makeCache().set('k', 1, '60')],
    ['no tags', () => makeCache().tags([])],
    ['remember without callback', () => makeCache().remember('k', 60, 'nope')],
  ])('rejects %s with CacheValidationError', async (_label, call) => {
    await expect((async () => call())()).rejects.toBeInstanceOf(CacheValidationError);
  });

  it('treats a corrupt entry as a miss and reports it', async () => {
    const prefix = uniquePrefix();
    const cache = makeCache({ prefix });
    const events = recordEvents(cache);
    const raw = await rawClient();
    await raw.set(`${prefix}cache:corrupt`, 'not-json', { expiration: { type: 'EX', value: 60 } });
    expect(await cache.get('corrupt', 'MISS')).toBe('MISS');
    expect(events.of('error')[0]).toMatchObject({ op: 'deserialize', key: 'corrupt' });
    expect(await cache.has('corrupt')).toBe(false);
  });

  it('treats an envelope from a future format version as a miss', async () => {
    const prefix = uniquePrefix();
    const cache = makeCache({ prefix });
    const raw = await rawClient();
    await raw.set(`${prefix}cache:future`, '{"v":2,"d":1}');
    expect(await cache.get('future', 'MISS')).toBe('MISS');
    expect(await cache.has('future')).toBe(false);
  });

  it('writes keys under the configured namespace only', async () => {
    const prefix = uniquePrefix();
    const cache = makeCache({ prefix });
    const raw = await rawClient();
    await cache.set('course:101', 1, 60);
    expect(await raw.get(`${prefix}cache:course:101`)).toBe('{"v":1,"d":1}');
  });

  it('keeps namespaces apart', async () => {
    const a = makeCache();
    const b = makeCache();
    await a.set('same', 'a', 60);
    await b.set('same', 'b', 60);
    expect(await a.get('same')).toBe('a');
    expect(await b.get('same')).toBe('b');
  });
});

describe('flush()', () => {
  it('removes every entry, tag index and stale copy in the namespace, and nothing else', async () => {
    const prefix = uniquePrefix();
    const cache = makeCache({ prefix, staleTtl: 60 });
    const other = makeCache();
    const raw = await rawClient();

    await cache.set('a', 1, 60);
    await cache.tags(['t']).set('b', 2, 60);
    await other.set('a', 'other', 60);
    await raw.set(`${prefix}lock:held`, 'token', { expiration: { type: 'PX', value: 60_000 } });

    expect(await cache.flush()).toBe(2);

    const left = [];
    for await (const keys of raw.scanIterator({ MATCH: `${prefix}*` })) left.push(...keys);
    expect(left.sort()).toEqual([`${prefix}gen:all`, `${prefix}lock:held`].sort());
    expect(await other.get('a')).toBe('other');
  });
});
