import { describe, expect, it } from 'vitest';
import { FORMAT_VERSION, Serializer } from '../../src/utils/Serializer.js';
import { SerializationError } from '../../src/errors/CacheError.js';

const roundTrip = (v) => Serializer.deserialize(Serializer.serialize(v));

describe('Serializer', () => {
  it.each([
    ['null', null],
    ['false', false],
    ['true', true],
    ['zero', 0],
    ['empty string', ''],
    ['string', 'hello'],
    ['empty array', []],
    ['array', [1, 'a', null]],
    ['object', { id: 101, title: 'Algebra', tags: ['math'], meta: null }],
  ])('round-trips %s exactly', (_label, value) => {
    expect(roundTrip(value)).toEqual({ ok: true, value });
  });

  it('stores top-level undefined as null', () => {
    expect(roundTrip(undefined)).toEqual({ ok: true, value: null });
  });

  it('wraps values in a versioned envelope', () => {
    expect(JSON.parse(Serializer.serialize(null))).toEqual({ v: FORMAT_VERSION, d: null });
  });

  it('applies JSON rules inside objects (Dates become strings)', () => {
    expect(roundTrip({ at: new Date(0) }).value).toEqual({ at: '1970-01-01T00:00:00.000Z' });
  });

  it.each([
    ['a function', () => 1],
    ['a symbol', Symbol('x')],
    ['a BigInt', 10n],
    ['a circular object', (() => { const o = {}; o.self = o; return o; })()],
  ])('throws SerializationError for %s', (_label, value) => {
    expect(() => Serializer.serialize(value)).toThrow(SerializationError);
  });

  it('throws SerializationError for text that is not JSON', () => {
    expect(() => Serializer.deserialize('not json')).toThrow(SerializationError);
  });

  it('throws SerializationError for JSON that is not an envelope', () => {
    expect(() => Serializer.deserialize('{"id":1}')).toThrow(SerializationError);
    expect(() => Serializer.deserialize('42')).toThrow(SerializationError);
  });

  it('reports an unknown envelope version instead of decoding it', () => {
    expect(Serializer.deserialize('{"v":99,"d":1}')).toEqual({ ok: false, reason: 'version' });
  });
});
