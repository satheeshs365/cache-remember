import { afterAll, describe, expect, it, vi } from 'vitest';
import { CacheValidationError } from '../../src/index.js';
import { closeAll, makeCache, rawClient, recordEvents, sleep, uniquePrefix } from './helpers.js';

afterAll(closeAll);

async function setup(overrides = {}) {
  const prefix = uniquePrefix();
  const cache = makeCache({ prefix, ...overrides });
  const raw = await rawClient();
  const members = (tag) => raw.zRange(`${prefix}tag:${tag}`, 0, -1);
  const tagsOf = async (key) => (await raw.sMembers(`${prefix}keytags:${key}`)).sort();
  return { prefix, cache, raw, members, tagsOf };
}

describe('cache tags', () => {
  it('reads a tagged entry with and without tags', async () => {
    const { cache } = await setup();
    await cache.tags(['courses', 'org:10', 'course:101']).set('course:101', { id: 101 }, 60);
    expect(await cache.get('course:101')).toEqual({ id: 101 });
    expect(await cache.tags(['courses']).get('course:101')).toEqual({ id: 101 });
    expect(await cache.tags(['anything']).has('course:101')).toBe(true);
  });

  it('indexes one entry under several tags, with a reverse index', async () => {
    const { prefix, cache, members, tagsOf } = await setup();
    await cache.tags(['courses', 'org:10']).set('course:101', 1, 60);
    expect(await members('courses')).toEqual([`${prefix}cache:course:101`]);
    expect(await members('org:10')).toEqual([`${prefix}cache:course:101`]);
    expect(await tagsOf('course:101')).toEqual(['courses', 'org:10']);
  });

  it('indexes several entries under one tag', async () => {
    const { cache, members } = await setup();
    await cache.tags(['courses']).set('course:1', 1, 60);
    await cache.tags(['courses']).set('course:2', 2, 60);
    expect((await members('courses')).length).toBe(2);
  });

  it('flushes one tag: only its entries go', async () => {
    const { cache } = await setup();
    await cache.tags(['courses', 'org:10']).set('course:101', 1, 60);
    await cache.tags(['courses', 'org:11']).set('course:201', 2, 60);
    await cache.tags(['users']).set('user:1', 3, 60);

    expect(await cache.tags(['org:10']).flush()).toBe(1);
    expect(await cache.has('course:101')).toBe(false);
    expect(await cache.has('course:201')).toBe(true);
    expect(await cache.has('user:1')).toBe(true);
  });

  it('flushes several tags with union semantics', async () => {
    const { cache } = await setup();
    await cache.tags(['org:10']).set('a', 1, 60);
    await cache.tags(['org:11']).set('b', 2, 60);
    await cache.tags(['org:10', 'org:11']).set('both', 3, 60);
    await cache.tags(['org:12']).set('c', 4, 60);

    expect(await cache.tags(['org:10', 'org:11']).flush()).toBe(3);
    expect(await cache.has('c')).toBe(true);
  });

  it('removes a flushed entry from the indexes of its other tags', async () => {
    const { prefix, cache, raw, members } = await setup();
    await cache.tags(['courses', 'org:10']).set('course:101', 1, 60);
    await cache.tags(['courses']).set('course:102', 2, 60);
    await cache.tags(['org:10']).flush();

    expect(await members('courses')).toEqual([`${prefix}cache:course:102`]);
    expect(await raw.exists(`${prefix}keytags:course:101`)).toBe(0);
    expect(await raw.exists(`${prefix}tag:org:10`)).toBe(0);
  });

  it('cleans every index when one entry is forgotten', async () => {
    const { prefix, cache, raw, members } = await setup();
    await cache.tags(['courses', 'org:10']).set('course:101', 1, 60);
    await cache.tags(['courses']).set('course:102', 2, 60);

    expect(await cache.forget('course:101')).toBe(true);
    expect(await members('courses')).toEqual([`${prefix}cache:course:102`]);
    expect(await raw.exists(`${prefix}tag:org:10`)).toBe(0);
    expect(await raw.exists(`${prefix}keytags:course:101`)).toBe(0);
  });

  it('moves an entry to its new tags when it is rewritten', async () => {
    const { prefix, cache, members, tagsOf } = await setup();
    await cache.tags(['old']).set('k', 1, 60);
    await cache.tags(['new']).set('k', 2, 60);
    expect(await members('old')).toEqual([]);
    expect(await members('new')).toEqual([`${prefix}cache:k`]);
    expect(await tagsOf('k')).toEqual(['new']);

    await cache.set('k', 3, 60); // untagged write: no tags at all
    expect(await members('new')).toEqual([]);
    expect(await tagsOf('k')).toEqual([]);
  });

  it('expires the tag index together with its longest-lived entry', async () => {
    const { prefix, cache, raw } = await setup();
    await cache.tags(['t']).set('short', 1, 10);
    await cache.tags(['t']).set('long', 1, 100);
    const pttl = await raw.pTTL(`${prefix}tag:t`);
    expect(pttl).toBeGreaterThan(98_000);
    expect(pttl).toBeLessThanOrEqual(100_000);
    expect(await raw.pTTL(`${prefix}keytags:long`)).toBeGreaterThan(98_000);
  });

  it('prunes references to expired entries on the next write to the tag', async () => {
    const { prefix, cache, members } = await setup();
    await cache.tags(['courses']).set('gone', 1, 1);
    await cache.tags(['courses']).set('stays', 1, 60);
    await sleep(1150);
    expect((await members('courses')).length).toBe(2); // not pruned yet
    await cache.tags(['courses']).set('new', 1, 60);
    expect((await members('courses')).sort()).toEqual([`${prefix}cache:new`, `${prefix}cache:stays`]);
  });

  it('flushes a tag whose entries have all expired without error', async () => {
    const { cache } = await setup();
    await cache.tags(['t']).set('a', 1, 1);
    await sleep(1150);
    expect(await cache.tags(['t']).flush()).toBe(0);
  });

  it('flushes a tag larger than one batch completely', async () => {
    const { prefix, cache, raw } = await setup({ tagFlushBatchSize: 10 });
    await Promise.all(Array.from({ length: 35 }, (_, i) => cache.tags(['big', `own:${i}`]).set(`k${i}`, i, 60)));
    const events = recordEvents(cache);

    expect(await cache.tags(['big']).flush()).toBe(35);
    for (let i = 0; i < 35; i++) expect(await cache.has(`k${i}`)).toBe(false);
    expect(await raw.exists(`${prefix}tag:big`)).toBe(0);
    expect(await raw.exists(`${prefix}tag:own:7`)).toBe(0);
    expect(events.of('tag:flush')).toEqual([{ tags: ['big'], count: 35 }]);
  });

  it('invalidates across application instances', async () => {
    const prefix = uniquePrefix();
    const a = makeCache({ prefix });
    const b = makeCache({ prefix });
    await a.tags(['courses']).set('course:101', 1, 60);
    expect(await b.get('course:101')).toBe(1);
    await b.tags(['courses']).flush();
    expect(await a.get('course:101', 'MISS')).toBe('MISS');
  });

  it('never leaves an orphaned entry when writes and flushes race', async () => {
    const prefix = uniquePrefix();
    const writer = makeCache({ prefix });
    const flusher = makeCache({ prefix });
    const raw = await rawClient();

    const ops = [];
    for (let i = 0; i < 200; i++) {
      ops.push(writer.tags(['race', `item:${i % 20}`]).set(`k${i % 20}`, i, 60));
      if (i % 7 === 0) ops.push(flusher.tags(['race']).flush());
    }
    await Promise.all(ops);

    // Invariant: every live entry is indexed under each tag its reverse index lists.
    for (let i = 0; i < 20; i++) {
      const entryKey = `${prefix}cache:k${i}`;
      if (!(await raw.exists(entryKey))) continue;
      const tags = await raw.sMembers(`${prefix}keytags:k${i}`);
      expect(tags.sort()).toEqual(['item:' + i, 'race'].sort());
      for (const tag of tags) expect(await raw.zScore(`${prefix}tag:${tag}`, entryKey)).not.toBeNull();
    }

    // Hence one final flush leaves nothing behind.
    await flusher.tags(['race']).flush();
    for (let i = 0; i < 20; i++) expect(await writer.has(`k${i}`)).toBe(false);
  });

  it('runs a tagged remember callback once across instances', async () => {
    const prefix = uniquePrefix();
    const a = makeCache({ prefix });
    const b = makeCache({ prefix });
    const callback = vi.fn(async () => {
      await sleep(200);
      return { id: 101 };
    });
    const results = await Promise.all([
      a.tags(['courses', 'course:101']).remember('course:101', 60, callback),
      b.tags(['courses', 'course:101']).remember('course:101', 60, callback),
      a.tags(['courses', 'course:101']).remember('course:101', 60, callback),
    ]);
    expect(callback).toHaveBeenCalledTimes(1);
    expect(results).toEqual([{ id: 101 }, { id: 101 }, { id: 101 }]);

    await b.tags(['course:101']).flush();
    expect(await a.has('course:101')).toBe(false);
  });

  it('rejects more tags than maxTagsPerEntry for writes, but not for flush', async () => {
    const { cache } = await setup({ maxTagsPerEntry: 2 });
    await expect(cache.tags(['a', 'b', 'c']).set('k', 1, 60)).rejects.toBeInstanceOf(CacheValidationError);
    await expect(cache.tags(['a', 'b', 'c']).remember('k', 60, async () => 1)).rejects.toBeInstanceOf(
      CacheValidationError,
    );
    await expect(cache.tags(['a', 'b', 'c']).flush()).resolves.toBe(0);
  });

  it('de-duplicates tags and rejects invalid ones', async () => {
    const { cache, tagsOf } = await setup();
    await cache.tags(['a', 'a', 'b']).set('k', 1, 60);
    expect(await tagsOf('k')).toEqual(['a', 'b']);
    expect(() => cache.tags(['ok', ''])).toThrow(CacheValidationError);
  });

  it('accepts a single tag as a string', async () => {
    const { cache, tagsOf } = await setup();
    await cache.tags('courses').set('k', 1, 60);
    expect(await tagsOf('k')).toEqual(['courses']);
  });

  it('removes stale copies when a tag is flushed', async () => {
    const { prefix, cache, raw } = await setup({ staleTtl: 60 });
    await cache.tags(['t']).set('k', 1, 60);
    expect(await raw.exists(`${prefix}stale:k`)).toBe(1);
    await cache.tags(['t']).flush();
    expect(await raw.exists(`${prefix}stale:k`)).toBe(0);
  });
});
