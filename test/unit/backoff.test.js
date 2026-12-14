import { describe, expect, it } from 'vitest';
import { backoff } from '../../src/features/Remember.js';
import { reconnectDelay } from '../../src/connection/RedisConnection.js';

describe('lock wait backoff', () => {
  it('grows exponentially, stays between half and all of the step, and is capped', () => {
    for (let attempt = 0; attempt < 12; attempt++) {
      const ceiling = Math.min(500, 100 * 2 ** attempt);
      for (let i = 0; i < 50; i++) {
        const d = backoff(attempt, 100, 500);
        expect(d).toBeGreaterThanOrEqual(ceiling / 2);
        expect(d).toBeLessThanOrEqual(ceiling);
      }
    }
  });

  it('is jittered', () => {
    const values = new Set(Array.from({ length: 20 }, () => backoff(3, 100, 5000)));
    expect(values.size).toBeGreaterThan(1);
  });
});

describe('reconnect delay', () => {
  it('never exceeds the maximum and never drops below the base', () => {
    for (let retries = 0; retries < 100; retries++) {
      const d = reconnectDelay(retries, 100, 5000);
      expect(d).toBeGreaterThanOrEqual(100);
      expect(d).toBeLessThanOrEqual(5000);
    }
  });

  it('does not overflow for very large retry counts', () => {
    expect(reconnectDelay(10_000, 100, 5000)).toBeLessThanOrEqual(5000);
  });
});
