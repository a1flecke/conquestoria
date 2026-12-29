import { describe, expect, it } from 'vitest';
import {
  canonicalBytes,
  canonicalHash,
  canonicalStringify,
  canonicalizeValue,
  compareCanonicalKey,
  compareCodeUnit,
  decodeCanonicalJson,
  decodeCanonicalValue,
} from '@/kernel/canonical-serialization';

describe('#2456 (M1.2) — canonical serialization and canonicalHash', () => {
  it('produces identical canonical bytes and hash for permuted unordered dictionaries', () => {
    const a = {
      zeta: 1,
      alpha: { y: true, x: false, m: 0 },
      beta: { '10': 'ten', '2': 'two', '1': 'one' },
      omitted: undefined,
    };
    const b = {
      beta: { '1': 'one', '10': 'ten', '2': 'two' },
      alpha: { m: -0, x: false, y: true },
      zeta: 1,
    };

    expect(canonicalStringify(a)).toBe(canonicalStringify(b));
    expect(Array.from(canonicalBytes(a))).toEqual(Array.from(canonicalBytes(b)));
    expect(canonicalHash(a)).toBe(canonicalHash(b));
    // Numeric integer keys sort numerically (1, 2, 10), not lexicographically (1, 10, 2).
    expect(Object.keys((canonicalizeValue(a) as { beta: Record<string, string> }).beta)).toEqual(['1', '2', '10']);
  });

  it('produces distinct bytes and hash when sequence order changes (queues, histories, paths)', () => {
    const queueA = { productionQueue: ['warrior', 'granary', 'archer'], path: [{ q: 0, r: 0 }, { q: 1, r: 0 }] };
    const queueB = { productionQueue: ['granary', 'warrior', 'archer'], path: [{ q: 0, r: 0 }, { q: 1, r: 0 }] };
    const pathB = { productionQueue: ['warrior', 'granary', 'archer'], path: [{ q: 1, r: 0 }, { q: 0, r: 0 }] };

    expect(canonicalStringify(queueA)).not.toBe(canonicalStringify(queueB));
    expect(canonicalHash(queueA)).not.toBe(canonicalHash(queueB));
    expect(canonicalBytes(queueA)).not.toEqual(canonicalBytes(pathB));
    expect(canonicalHash(queueA)).not.toBe(canonicalHash(pathB));
  });

  it('encodes typed Map and Set as sorted entries and decodes them on a fresh graph', () => {
    const mapA = new Map<unknown, unknown>([
      ['b', { v: 2, a: 1 }],
      ['a', new Set(['z', 'm', 'a'])],
    ]);
    const mapB = new Map<unknown, unknown>([
      ['a', new Set(['a', 'z', 'm'])],
      ['b', { a: 1, v: 2 }],
    ]);

    const jsonA = canonicalStringify(mapA);
    const jsonB = canonicalStringify(mapB);
    expect(jsonA).toBe(jsonB);
    expect(canonicalHash(mapA)).toBe(canonicalHash(mapB));

    const decoded = decodeCanonicalJson(jsonA) as Map<string, unknown>;
    expect(decoded).toBeInstanceOf(Map);
    expect(Array.from(decoded.keys())).toEqual(['a', 'b']);
    const restoredSet = decoded.get('a') as Set<string>;
    expect(restoredSet).toBeInstanceOf(Set);
    expect(Array.from(restoredSet.values())).toEqual(['a', 'm', 'z']);
    expect(decoded.get('b')).toEqual({ a: 1, v: 2 });

    // Fresh graph guarantee: mutating original does not affect decoded output.
    (mapA.get('a') as Set<string>).add('mutated');
    expect(restoredSet.has('mutated')).toBe(false);
  });

  it('rejects malformed canonical Map/Set type tags on decode', () => {
    expect(() => decodeCanonicalValue({ __canonicalType: 'Map', entries: 'not-array' })).toThrow(TypeError);
    expect(() => decodeCanonicalValue({ __canonicalType: 'Map', entries: [['only-key']] })).toThrow(TypeError);
    expect(() => decodeCanonicalValue({ __canonicalType: 'Set', values: {} })).toThrow(TypeError);
    expect(() => decodeCanonicalValue({ __canonicalType: 'Unknown', values: [] })).toThrow(TypeError);
  });

  it('uses explicit non-locale UTF-16 code-unit order independent of host locale', () => {
    // Under en-US/tr-TR localeCompare, 'a' vs 'A' or 'i' vs 'I' vs 'İ' vs 'ä' varies by locale;
    // UTF-16 code-unit order strictly follows character code points: 'A'(65) < 'I'(73) < 'Z'(90) < 'a'(97) < 'i'(105) < 'ä'(228) < 'İ'(304).
    const keys = ['İ', 'ä', 'i', 'a', 'Z', 'I', 'A'];
    const sorted = [...keys].sort(compareCodeUnit);
    expect(sorted).toEqual(['A', 'I', 'Z', 'a', 'i', 'ä', 'İ']);
    expect([...['10', '2', 'a', 'A', '0', '1,0', '0,1', 'unit-10', 'unit-2']].sort(compareCanonicalKey)).toEqual([
      '0', '2', '10', '1,0', '0,1', 'unit-2', 'unit-10', 'A', 'a',
    ]);
  });

  it('compareCanonicalKey is a strict total order (antisymmetric and transitive) across all key classes', () => {
    const sample = ['0', '2', '10', '0,0', '2,0', '0,1', '10,1', 'city-1', 'city-2', 'city-10', 'unit-2', 'unit-10', 'A', 'a', 'ä', 'İ'];
    for (const a of sample) {
      expect(compareCanonicalKey(a, a)).toBe(0);
      for (const b of sample) {
        const ab = Math.sign(compareCanonicalKey(a, b));
        const ba = Math.sign(compareCanonicalKey(b, a));
        expect(ab + ba).toBe(0);
        if (ab < 0) {
          for (const c of sample) {
            if (compareCanonicalKey(b, c) < 0) {
              expect(compareCanonicalKey(a, c)).toBeLessThan(0);
            }
          }
        }
      }
    }
  });

  it('preserves key order only for explicitly configured sequence-bearing paths', () => {
    const stateLike = {
      civilizations: {
        player: { units: { 'u-2': 2, 'u-1': 1 } },
        'ai-1': { units: { 'u-9': 9, 'u-3': 3 } },
      },
      units: { 'u-9': 9, 'u-1': 1 },
    };

    const canon = canonicalizeValue(stateLike, { preserveKeyOrderPaths: new Set(['civilizations']) }) as typeof stateLike;
    // Top-level civilizations keeps turn-roster order ['player', 'ai-1'], while unordered dictionaries sort.
    expect(Object.keys(canon.civilizations)).toEqual(['player', 'ai-1']);
    expect(Object.keys(canon.units)).toEqual(['u-1', 'u-9']);
    expect(Object.keys(canon.civilizations.player.units)).toEqual(['u-1', 'u-2']);
  });
});
