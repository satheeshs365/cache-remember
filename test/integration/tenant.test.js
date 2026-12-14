import { afterAll, describe, expect, it } from 'vitest';
import { CacheValidationError } from '../../src/index.js';
import { closeAll, makeCache, rawClient, recordEvents, uniquePrefix } from './helpers.js';

afterAll(closeAll);

/** Members of a tag index, as entry keys without the namespace prefix. */
async function members(raw, prefix, tag) {
  const list = await raw.zRange(`${prefix}tag:${tag}`, 0, -1);
  return list.map((k) => k.slice(`${prefix}cache:`.length)).sort();
}

describe('forTenant()', () => {
  it('keeps tenants and global entries apart under the same key', async () => {
    const prefix = uniquePrefix();
    const cache = makeCache({ prefix });
    const raw = await rawClient();

    await cache.forTenant(10).set('course:101', 't10', 60);
    await cache.forTenant(11).set('course:101', 't11', 60);
    await cache.set('course:101', 'global', 60);

    expect(await cache.forTenant(10).get('course:101')).toBe('t10');
    expect(await cache.forTenant(11).get('course:101')).toBe('t11');
    expect(await cache.get('course:101')).toBe('global');
    expect(await raw.get(`${prefix}cache:tenant:10:course:101`)).toContain('t10');
  });

  it('supports get, has, forget and remember within the tenant', async () => {
    const cache = makeCache();
    const t10 = cache.forTenant(10);

    expect(await t10.get('k', 'MISS')).toBe('MISS');
    expect(await t10.remember('k', 60, async () => ({ n: 1 }))).toEqual({ n: 1 });
    expect(await t10.remember('k', 60, async () => ({ n: 2 }))).toEqual({ n: 1 });
    expect(await t10.has('k')).toBe(true);
    expect(await cache.forTenant(11).has('k')).toBe(false);
    expect(await cache.has('k')).toBe(false);

    expect(await t10.forget('k')).toBe(true);
    expect(await t10.has('k')).toBe(false);
  });

  it('tags every tenant entry with "tenant:<id>" and scopes its own tags', async () => {
    const prefix = uniquePrefix();
    const cache = makeCache({ prefix });
    const raw = await rawClient();

    await cache.forTenant(10).set('plain', 1, 60);
    await cache.forTenant(10).tags(['course:101']).set('course:101', 2, 60);
    await cache.forTenant(10).remember('computed', 60, async () => 3);

    expect(await members(raw, prefix, 'tenant:10')).toEqual(
      ['tenant:10:computed', 'tenant:10:course:101', 'tenant:10:plain'].sort(),
    );
    expect(await members(raw, prefix, 'tenant:10:course:101')).toEqual(['tenant:10:course:101']);
    // Global tags are untouched.
    expect(await raw.exists(`${prefix}tag:course:101`)).toBe(0);
  });

  it('flush() drops one tenant and nothing else', async () => {
    const cache = makeCache();
    await cache.forTenant(10).set('a', 1, 60);
    await cache.forTenant(10).tags(['courses']).set('b', 2, 60);
    await cache.forTenant(11).set('a', 'other tenant', 60);
    await cache.set('a', 'global', 60);

    expect(await cache.forTenant(10).flush()).toBe(2);

    expect(await cache.forTenant(10).has('a')).toBe(false);
    expect(await cache.forTenant(10).has('b')).toBe(false);
    expect(await cache.forTenant(11).get('a')).toBe('other tenant');
    expect(await cache.get('a')).toBe('global');
  });

  it('flushing a tenant tag only affects that tenant', async () => {
    const cache = makeCache();
    await cache.forTenant(10).tags(['course:101']).set('course:101', 't10', 60);
    await cache.forTenant(11).tags(['course:101']).set('course:101', 't11', 60);
    await cache.tags(['course:101']).set('course:101', 'global', 60);

    expect(await cache.forTenant(10).tags(['course:101']).flush()).toBe(1);

    expect(await cache.forTenant(10).has('course:101')).toBe(false);
    expect(await cache.forTenant(11).get('course:101')).toBe('t11');
    expect(await cache.get('course:101')).toBe('global');
  });

  it('does not count the tenant tag towards maxTagsPerEntry', async () => {
    const cache = makeCache({ maxTagsPerEntry: 2 });
    expect(await cache.forTenant(10).tags(['a', 'b']).set('k', 1, 60)).toBe(true);
    await expect(cache.forTenant(10).tags(['a', 'b', 'c']).set('k', 1, 60)).rejects.toBeInstanceOf(
      CacheValidationError,
    );
  });

  it('with tenantTag off, writes no tenant tag and refuses flush()', async () => {
    const prefix = uniquePrefix();
    const cache = makeCache({ prefix, tenantTag: false });
    const raw = await rawClient();

    await cache.forTenant(10).set('a', 1, 60);
    await cache.forTenant(10).tags(['x']).set('b', 2, 60);

    expect(await raw.exists(`${prefix}tag:tenant:10`)).toBe(0);
    expect(await members(raw, prefix, 'tenant:10:x')).toEqual(['tenant:10:b']);
    await expect(cache.forTenant(10).flush()).rejects.toThrow(/tenant tag/);
    expect(await cache.forTenant(10).tags(['x']).flush()).toBe(1);
  });

  it('prevents an in-flight remember() from writing back after the tenant is flushed', async () => {
    const cache = makeCache();
    const t10 = cache.forTenant(10);
    const events = recordEvents(cache);

    const value = await t10.remember('course:101', 60, async () => {
      await cache.forTenant(10).flush();
      return 'read before the flush';
    });

    expect(value).toBe('read before the flush');
    expect(await t10.has('course:101')).toBe(false);
    expect(events.of('write:skipped')).toEqual([{ key: 'tenant:10:course:101', reason: 'invalidated', tenantId: 10 }]);
  });

  it('adds tenantId to the events of tenant calls only', async () => {
    const cache = makeCache();
    const events = recordEvents(cache);

    await cache.forTenant(10).remember('k', 60, async () => 1);
    await cache.get('g');

    const relevant = events.list.filter((e) => !e.name.startsWith('connection:'));
    expect(relevant.map((e) => [e.name, e.payload.tenantId])).toEqual([
      ['miss', 10],
      ['lock:acquired', 10],
      ['set', 10],
      ['miss', undefined],
    ]);
    expect(events.of('set')[0]).toMatchObject({ key: 'tenant:10:k', tags: ['tenant:10'] });
  });

  it('global flush() clears tenant entries too', async () => {
    const cache = makeCache();
    await cache.forTenant(10).set('a', 1, 60);
    await cache.set('b', 2, 60);
    expect(await cache.flush()).toBe(2);
    expect(await cache.forTenant(10).has('a')).toBe(false);
  });
});

describe('runWithTenant()', () => {
  it('scopes Cache.tenant calls to the current tenant, concurrently', async () => {
    const cache = makeCache();
    await Promise.all(
      [1, 2, 3].map((id) =>
        cache.runWithTenant(id, async () => {
          await cache.tenant.remember('profile', 60, async () => `tenant ${id}`);
        }),
      ),
    );
    for (const id of [1, 2, 3]) {
      expect(await cache.forTenant(id).get('profile')).toBe(`tenant ${id}`);
    }
  });
});
