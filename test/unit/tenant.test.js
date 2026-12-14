import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { CacheValidationError, createCache, TenantCache } from '../../src/index.js';

// Nothing here reaches Redis: tenant views, context and argument checks are
// all resolved before the first command. (Redis behaviour is covered by
// test/integration/tenant.test.js.)
const cache = () => createCache({ logger: null });

describe('forTenant()', () => {
  it('returns an immutable view bound to the tenant', () => {
    const view = cache().forTenant(10);
    expect(view).toBeInstanceOf(TenantCache);
    expect(view.tenantId).toBe(10);
    expect(() => {
      view.tenantId = 11;
    }).toThrow(TypeError);
  });

  it.each([[undefined], [null], [''], [{}]])('rejects tenant id %j', (id) => {
    expect(() => cache().forTenant(id)).toThrow(CacheValidationError);
  });

  it('rejects already-scoped keys and tags before touching Redis', async () => {
    const view = cache().forTenant(10);
    await expect(view.get('tenant:10:course:101')).rejects.toBeInstanceOf(CacheValidationError);
    expect(() => view.tags(['tenant:10'])).toThrow(CacheValidationError);
  });
});

describe('global API', () => {
  it('rejects keys and tags in the reserved "tenant:" segment', async () => {
    const c = cache();
    await expect(c.get('tenant:10:course:101')).rejects.toThrow(/reserved/);
    await expect(c.set('tenant:10:x', 1, 60)).rejects.toBeInstanceOf(CacheValidationError);
    await expect(c.has('tenant:10:x')).rejects.toBeInstanceOf(CacheValidationError);
    await expect(c.forget('tenant:10:x')).rejects.toBeInstanceOf(CacheValidationError);
    await expect(c.remember('tenant:10:x', 60, () => 1)).rejects.toBeInstanceOf(CacheValidationError);
    expect(() => c.tags(['tenant:10'])).toThrow(CacheValidationError);
  });

  it('points Cache.key({ tenantId }) users to forTenant()', () => {
    expect(() => cache().key('course', 101, { tenantId: 10 })).toThrow(/forTenant/);
  });
});

describe('runWithTenant() and Cache.tenant', () => {
  it('throws outside a tenant context instead of falling back to global', () => {
    const c = cache();
    expect(() => c.tenant).toThrow(/No tenant in the current context/);
    expect(c.currentTenantId).toBeUndefined();
  });

  it('exposes the tenant inside the callback, and returns its result', async () => {
    const c = cache();
    const result = await c.runWithTenant(10, async () => {
      expect(c.tenant.tenantId).toBe(10);
      await sleep(1);
      expect(c.currentTenantId).toBe(10);
      return 'done';
    });
    expect(result).toBe('done');
    expect(c.currentTenantId).toBeUndefined();
  });

  it('keeps concurrent tenants apart across awaits', async () => {
    const c = cache();
    const seen = await Promise.all(
      [1, 2, 3, 4, 5].map((id) =>
        c.runWithTenant(id, async () => {
          const before = c.tenant.tenantId;
          await sleep(10 - id); // finish in the reverse order of starting
          await Promise.resolve();
          return [before, c.tenant.tenantId];
        }),
      ),
    );
    expect(seen).toEqual([1, 2, 3, 4, 5].map((id) => [id, id]));
  });

  it('follows timers and nested contexts', async () => {
    const c = cache();
    await c.runWithTenant('a', async () => {
      const fromTimer = await new Promise((resolve) => setTimeout(() => resolve(c.currentTenantId), 1));
      expect(fromTimer).toBe('a');
      await c.runWithTenant('b', async () => expect(c.currentTenantId).toBe('b'));
      expect(c.currentTenantId).toBe('a');
    });
  });

  it('keeps contexts of separate caches independent', () => {
    const one = cache();
    const two = cache();
    one.runWithTenant(1, () => {
      expect(one.currentTenantId).toBe(1);
      expect(two.currentTenantId).toBeUndefined();
    });
  });

  it('validates its arguments', () => {
    const c = cache();
    expect(() => c.runWithTenant(10)).toThrow(CacheValidationError);
    expect(() => c.runWithTenant(undefined, () => {})).toThrow(CacheValidationError);
  });
});
