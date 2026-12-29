import { fnv1a32, rolling31Signed } from '@/kernel/deterministic-hash';
import { isRecord } from '@/kernel/guards';

const CANONICAL_TYPE_KEY = '__canonicalType';
const CANONICAL_INTEGER_KEY = /^(?:0|[1-9]\d*)$/;
const CANONICAL_HEX_KEY = /^(-?(?:0|[1-9]\d*)),(-?(?:0|[1-9]\d*))$/;
const CANONICAL_ENTITY_ID_KEY = /^([a-z][a-z-]*)-(0|[1-9]\d*)$/;

/**
 * Explicit non-locale UTF-16 code-unit string comparator (#2456 M1.2).
 * Never delegates to `localeCompare`, so ordering is invariant across host locales.
 */
export function compareCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

type CanonicalKeyClass =
  | { readonly rank: 0; readonly num: number }
  | { readonly rank: 1; readonly q: number; readonly r: number }
  | { readonly rank: 2; readonly prefix: string; readonly num: number }
  | { readonly rank: 3; readonly raw: string };

function classifyCanonicalKey(key: string): CanonicalKeyClass {
  if (CANONICAL_INTEGER_KEY.test(key)) {
    return { rank: 0, num: Number(key) };
  }
  const hex = CANONICAL_HEX_KEY.exec(key);
  if (hex) {
    return { rank: 1, q: Number(hex[1]), r: Number(hex[2]) };
  }
  const entity = CANONICAL_ENTITY_ID_KEY.exec(key);
  if (entity && entity[1] !== undefined && entity[2] !== undefined) {
    return { rank: 2, prefix: entity[1], num: Number(entity[2]) };
  }
  return { rank: 3, raw: key };
}

/**
 * Deterministic, locale-independent strict total order over object keys (#2456 M1.2):
 *   0. Canonical non-negative integers (`0`, `1`, `2`, ..., `10`) — numeric order.
 *   1. Canonical hex coordinate keys (`q,r`) — row-major `(r, q)` numeric order,
 *      matching map generation so `mapTileKeys` traversal is invariant across reloads.
 *   2. Canonical numeric-suffixed entity IDs (`unit-1`, `unit-2`, ..., `unit-10`,
 *      `city-1`, ..., `city-10`) — `(codeUnit(prefix), numericId)` order, matching
 *      monotonic `idCounters` allocation order.
 *   3. All other strings — explicit UTF-16 code-unit order (never `localeCompare`).
 */
export function compareCanonicalKey(a: string, b: string): number {
  if (a === b) return 0;
  const ca = classifyCanonicalKey(a);
  const cb = classifyCanonicalKey(b);
  if (ca.rank !== cb.rank) return ca.rank - cb.rank;
  switch (ca.rank) {
    case 0:
      return ca.num - (cb as Extract<CanonicalKeyClass, { rank: 0 }>).num;
    case 1: {
      const other = cb as Extract<CanonicalKeyClass, { rank: 1 }>;
      return ca.r !== other.r ? ca.r - other.r : ca.q - other.q;
    }
    case 2: {
      const other = cb as Extract<CanonicalKeyClass, { rank: 2 }>;
      const prefixDiff = compareCodeUnit(ca.prefix, other.prefix);
      return prefixDiff !== 0 ? prefixDiff : ca.num - other.num;
    }
    case 3:
      return compareCodeUnit(ca.raw, (cb as Extract<CanonicalKeyClass, { rank: 3 }>).raw);
  }
}

export interface CanonicalizeOptions {
  /**
   * Dotted object paths (e.g. `'civilizations'`) whose own direct key order carries
   * domain sequence semantics (such as turn-roster visiting order) and must be
   * preserved verbatim while all nested unordered dictionaries are sorted.
   */
  readonly preserveKeyOrderPaths?: ReadonlySet<string>;
}

function joinPath(prefix: string, segment: string): string {
  return prefix.length === 0 ? segment : `${prefix}.${segment}`;
}

function canonicalizeNode(
  value: unknown,
  path: string,
  preserveKeyOrderPaths: ReadonlySet<string> | undefined,
): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'number') {
    // Normalize -0 to 0 so canonical bytes match JSON.stringify semantics.
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value !== 'object') return value;

  if (Array.isArray(value)) {
    // Arrays carry sequence semantics (queues, histories, turn order, paths):
    // preserve exact element order while canonicalizing each element.
    return value.map(item => canonicalizeNode(item, `${path}[]`, preserveKeyOrderPaths));
  }

  if (value instanceof Map) {
    const encodedEntries: Array<[unknown, unknown, string]> = [];
    for (const [entryKey, entryVal] of value.entries()) {
      const canonKey = canonicalizeNode(entryKey, `${path}.$mapKey`, preserveKeyOrderPaths);
      const canonVal = canonicalizeNode(entryVal, `${path}.$mapVal`, preserveKeyOrderPaths);
      encodedEntries.push([canonKey, canonVal, JSON.stringify(canonKey)]);
    }
    encodedEntries.sort((left, right) => compareCodeUnit(left[2], right[2]));
    return {
      [CANONICAL_TYPE_KEY]: 'Map',
      entries: encodedEntries.map(([k, v]) => [k, v]),
    };
  }

  if (value instanceof Set) {
    const encodedValues: Array<[unknown, string]> = [];
    for (const item of value.values()) {
      const canonItem = canonicalizeNode(item, `${path}.$setItem`, preserveKeyOrderPaths);
      encodedValues.push([canonItem, JSON.stringify(canonItem)]);
    }
    encodedValues.sort((left, right) => compareCodeUnit(left[1], right[1]));
    return {
      [CANONICAL_TYPE_KEY]: 'Set',
      values: encodedValues.map(([v]) => v),
    };
  }

  const record = value as Record<string, unknown>;
  const rawKeys = Object.keys(record);
  const preserveThis = preserveKeyOrderPaths?.has(path) === true;
  const keys = preserveThis ? rawKeys : rawKeys.sort(compareCanonicalKey);

  const out: Record<string, unknown> = {};
  for (const key of keys) {
    const entry = record[key];
    // JSON drops undefined object properties; omitting them keeps pre- and post-JSON canonical bytes identical.
    if (entry === undefined) continue;
    out[key] = canonicalizeNode(entry, joinPath(path, key), preserveKeyOrderPaths);
  }
  return out;
}

/**
 * Produces a fresh canonicalized plain-JSON-compatible graph where unordered
 * dictionaries are sorted by `compareCanonicalKey`, `Map` and `Set` values are
 * encoded as sorted typed entries, and arrays preserve sequence order.
 */
export function canonicalizeValue(value: unknown, options?: CanonicalizeOptions): unknown {
  return canonicalizeNode(value, '', options?.preserveKeyOrderPaths);
}

/**
 * Serializes `value` to compact canonical JSON text with deterministic key ordering
 * and typed `Map`/`Set` encodings.
 */
export function canonicalStringify(value: unknown, options?: CanonicalizeOptions): string {
  return JSON.stringify(canonicalizeValue(value, options));
}

const utf8Encoder = new TextEncoder();

/**
 * Encodes `value` to canonical UTF-8 bytes (#2456 M1.2). Two semantically equivalent
 * unordered collections (permuted dicts, Maps, Sets) produce byte-identical output;
 * reordered sequences (arrays, queues, histories, paths) produce distinct bytes.
 */
export function canonicalBytes(value: unknown, options?: CanonicalizeOptions): Uint8Array {
  return utf8Encoder.encode(canonicalStringify(value, options));
}

/**
 * Deterministic 64-bit-equivalent hex digest (FNV-1a 32-bit + rolling-31 32-bit)
 * over the canonical representation of `value` (#2456 M1.2).
 */
export function canonicalHash(value: unknown, options?: CanonicalizeOptions): string {
  const text = canonicalStringify(value, options);
  const hi = fnv1a32(text).toString(16).padStart(8, '0');
  const lo = (rolling31Signed(text) >>> 0).toString(16).padStart(8, '0');
  return `${hi}${lo}`;
}

function decodeCanonicalNode(
  value: unknown,
  path: string,
  preserveKeyOrderPaths: ReadonlySet<string> | undefined,
): unknown {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map(item => decodeCanonicalNode(item, `${path}[]`, preserveKeyOrderPaths));
  }

  if (!isRecord(value)) return value;

  if (Object.prototype.hasOwnProperty.call(value, CANONICAL_TYPE_KEY)) {
    const tag = value[CANONICAL_TYPE_KEY];
    if (tag === 'Map') {
      if (!Array.isArray(value.entries)) {
        throw new TypeError('Malformed canonical Map encoding: entries must be an array.');
      }
      const map = new Map<unknown, unknown>();
      for (const pair of value.entries) {
        if (!Array.isArray(pair) || pair.length !== 2) {
          throw new TypeError('Malformed canonical Map encoding: each entry must be a [key, value] pair.');
        }
        map.set(
          decodeCanonicalNode(pair[0], `${path}.$mapKey`, preserveKeyOrderPaths),
          decodeCanonicalNode(pair[1], `${path}.$mapVal`, preserveKeyOrderPaths),
        );
      }
      return map;
    }
    if (tag === 'Set') {
      if (!Array.isArray(value.values)) {
        throw new TypeError('Malformed canonical Set encoding: values must be an array.');
      }
      const set = new Set<unknown>();
      for (const item of value.values) {
        set.add(decodeCanonicalNode(item, `${path}.$setItem`, preserveKeyOrderPaths));
      }
      return set;
    }
    throw new TypeError(`Unsupported canonical collection type: ${String(tag)}`);
  }

  const rawKeys = Object.keys(value);
  const preserveThis = preserveKeyOrderPaths?.has(path) === true;
  const keys = preserveThis ? rawKeys : rawKeys.sort(compareCanonicalKey);

  const out: Record<string, unknown> = {};
  for (const key of keys) {
    const entry = value[key];
    if (entry === undefined) continue;
    out[key] = decodeCanonicalNode(entry, joinPath(path, key), preserveKeyOrderPaths);
  }
  return out;
}

/**
 * Decodes a canonicalized plain JSON structure onto a fresh object graph,
 * reconstructing typed `Map` and `Set` instances and canonically ordering
 * unordered dictionary keys while preserving sequence arrays and optional
 * key-order-preserving paths.
 */
export function decodeCanonicalValue(value: unknown, options?: CanonicalizeOptions): unknown {
  return decodeCanonicalNode(value, '', options?.preserveKeyOrderPaths);
}

/** Parses canonical JSON text and decodes typed collections onto a fresh graph. */
export function decodeCanonicalJson(raw: string, options?: CanonicalizeOptions): unknown {
  return decodeCanonicalValue(JSON.parse(raw), options);
}
