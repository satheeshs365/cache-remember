import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { CacheValidationError } from '../../src/errors/CacheError.js';

describe('loadConfig', () => {
  it('uses defaults when the environment is empty', () => {
    const c = loadConfig({}, {});
    expect(c.redis).toMatchObject({ host: '127.0.0.1', port: 6379, tls: true });
    expect(c).toMatchObject({
      prefix: 'app:',
      defaultTtl: 300,
      lockTimeout: 10000,
      lockTtl: 30000,
      failurePolicy: 'fail-open',
      onLockTimeout: 'throw',
      tenantTag: true,
    });
  });

  it('reads the documented environment variables', () => {
    const c = loadConfig(
      {},
      {
        REDIS_HOST: 'master.x.cache.amazonaws.com',
        REDIS_PORT: '6380',
        REDIS_USERNAME: 'lms-api',
        REDIS_PASSWORD: 'secret',
        REDIS_TLS: 'false',
        CACHE_PREFIX: 'lms:',
        CACHE_DEFAULT_TTL: '60',
        CACHE_LOCK_TIMEOUT: '2000',
        CACHE_LOCK_RETRY_DELAY: '50',
        CACHE_LOCK_MAX_RETRY_DELAY: '400',
        CACHE_LOCK_TTL: '15000',
        CACHE_FAILURE_POLICY: 'fail-closed',
        CACHE_TENANT_TAG: 'false',
      },
    );
    expect(c.redis).toMatchObject({
      host: 'master.x.cache.amazonaws.com',
      port: 6380,
      username: 'lms-api',
      password: 'secret',
      tls: false,
    });
    expect(c).toMatchObject({
      prefix: 'lms:',
      defaultTtl: 60,
      lockTimeout: 2000,
      lockRetryDelay: 50,
      lockMaxRetryDelay: 400,
      tenantTag: false,
      lockTtl: 15000,
      failurePolicy: 'fail-closed',
    });
  });

  it('lets code override the environment, including nested redis options', () => {
    const c = loadConfig({ prefix: 'quiz:', redis: { port: 7000 } }, { CACHE_PREFIX: 'lms:', REDIS_HOST: 'h' });
    expect(c.prefix).toBe('quiz:');
    expect(c.redis).toMatchObject({ host: 'h', port: 7000 });
  });

  it.each([
    [{ failurePolicy: 'sometimes' }],
    [{ onLockTimeout: 'retry' }],
    [{ defaultTtl: 0 }],
    [{ lockTtl: 500 }],
    [{ staleTtl: -1 }],
    [{ logger: {} }],
  ])('rejects %j', (override) => {
    expect(() => loadConfig(override, {})).toThrow(CacheValidationError);
  });

  it('rejects a non-numeric number variable', () => {
    expect(() => loadConfig({}, { CACHE_DEFAULT_TTL: 'five' })).toThrow(CacheValidationError);
  });

  it('accepts logger: null to disable logging', () => {
    expect(loadConfig({ logger: null }, {}).logger).toBeNull();
  });
});
