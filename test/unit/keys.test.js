import { describe, expect, it } from 'vitest';
import { buildKey, GLOBAL_SCOPE, KeyGenerator, tenantScope, validateName } from '../../src/utils/KeyGenerator.js';
import { CacheValidationError } from '../../src/errors/CacheError.js';

describe('KeyGenerator', () => {
  it('adds a trailing colon to the prefix', () => {
    expect(new KeyGenerator('lms').prefix).toBe('lms:');
    expect(new KeyGenerator('lms:').prefix).toBe('lms:');
  });

  it('keeps entries, tags, locks and indexes in separate segments', () => {
    const k = new KeyGenerator('lms:');
    expect(k.entry('course:101')).toBe('lms:cache:course:101');
    expect(k.tag('courses')).toBe('lms:tag:courses');
    expect(k.lock('course:101')).toBe('lms:lock:course:101');
    expect(k.reverse('course:101')).toBe('lms:keytags:course:101');
    expect(k.stale('course:101')).toBe('lms:stale:course:101');
    expect(k.keyGen('x')).toBe('lms:gen:key:x');
    expect(k.tagGen('x')).toBe('lms:gen:tag:x');
    expect(k.allGenKey).toBe('lms:gen:all');
  });

  it('rejects an empty prefix', () => {
    expect(() => new KeyGenerator('')).toThrow(CacheValidationError);
  });
});

describe('validateName', () => {
  it.each([[''], [null], [undefined], [42], ['a\nb'], ['x'.repeat(513)]])('rejects %j', (value) => {
    expect(() => validateName(value)).toThrow(CacheValidationError);
  });

  it('accepts ordinary keys', () => {
    expect(validateName('tenant:10:course:101')).toBe('tenant:10:course:101');
  });
});

describe('buildKey', () => {
  it('builds global keys', () => {
    expect(buildKey(['course', 101])).toBe('course:101');
    expect(buildKey(['course', 101, 'chapters'])).toBe('course:101:chapters');
  });

  it('encodes ":" inside parts so they cannot forge another key', () => {
    expect(buildKey(['course', 'a:b'])).toBe('course:a%3Ab');
  });

  it('refuses "tenant" as the first part: that segment is reserved for tenant scoping', () => {
    expect(() => buildKey(['tenant', 10, 'course', 101])).toThrow(CacheValidationError);
  });

  it.each([[[]], [['']], [['course', null]], [['course', NaN]], [['course', {}]]])('rejects parts %j', (parts) => {
    expect(() => buildKey(parts)).toThrow(CacheValidationError);
  });
});

describe('scopes', () => {
  it('stores global keys and tags as given', () => {
    expect(GLOBAL_SCOPE.key('course:101')).toBe('course:101');
    expect(GLOBAL_SCOPE.tag('courses')).toBe('courses');
    expect(GLOBAL_SCOPE.tenantId).toBeUndefined();
    expect(GLOBAL_SCOPE.tenantTag).toBeUndefined();
  });

  it('reserves "tenant:" in global keys and tags', () => {
    expect(() => GLOBAL_SCOPE.key('tenant:10:course:101')).toThrow(/reserved/);
    expect(() => GLOBAL_SCOPE.tag('tenant:10')).toThrow(CacheValidationError);
    // Only the "tenant:" segment is reserved, not names that merely start with the word.
    expect(GLOBAL_SCOPE.key('tenants')).toBe('tenants');
    expect(GLOBAL_SCOPE.key('tenant')).toBe('tenant');
  });

  it('scopes tenant keys and tags under "tenant:<id>:"', () => {
    const scope = tenantScope(10);
    expect(scope.tenantId).toBe(10);
    expect(scope.tenantTag).toBe('tenant:10');
    expect(scope.key('course:101')).toBe('tenant:10:course:101');
    expect(scope.tag('course:101')).toBe('tenant:10:course:101');
  });

  it('keeps the same key apart across tenants and from the global key', () => {
    const keys = [GLOBAL_SCOPE.key('course:101'), tenantScope(10).key('course:101'), tenantScope(11).key('course:101')];
    expect(new Set(keys).size).toBe(3);
  });

  it('encodes the tenant id so it cannot reach another tenant', () => {
    // Unencoded, tenant "10:course" with key "101" would equal tenant 10's "course:101".
    expect(tenantScope('10:course').key('101')).toBe('tenant:10%3Acourse:101');
    expect(tenantScope('10:course').key('101')).not.toBe(tenantScope(10).key('course:101'));
  });

  it('never lets a tenant tag equal another tenant\'s tenant tag', () => {
    // tenant 1, tag "0" must not become "tenant:10"
    expect(tenantScope(1).tag('0')).toBe('tenant:1:0');
    expect(tenantScope(1).tag('0')).not.toBe(tenantScope(10).tenantTag);
  });

  it('rejects keys and tags that are already tenant-scoped', () => {
    expect(() => tenantScope(10).key('tenant:10:course:101')).toThrow(/scoped automatically/);
    expect(() => tenantScope(10).tag('tenant:11')).toThrow(CacheValidationError);
  });

  it.each([[undefined], [null], [''], [NaN], [{}], [[]]])('rejects tenant id %j', (id) => {
    expect(() => tenantScope(id)).toThrow(CacheValidationError);
  });

  it('accepts string, number and bigint tenant ids', () => {
    expect(tenantScope('acme').key('k')).toBe('tenant:acme:k');
    expect(tenantScope(7n).key('k')).toBe('tenant:7:k');
  });

  it('enforces the key length limit after scoping', () => {
    expect(() => tenantScope(10).key('x'.repeat(510))).toThrow(/longer than 512/);
  });
});
