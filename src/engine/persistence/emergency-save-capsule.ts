import type { GameState } from './migrations/types';

type HexTile = GameState['map']['tiles'][string];
type CivVisibility = GameState['civilizations'][string]['visibility'];
type VisibilityState = CivVisibility['tiles'][string];
type LastSeenTilePresentation = NonNullable<CivVisibility['lastSeen']>[string];
import {
  CURRENT_SAVE_ENVELOPE_VERSION,
  CURRENT_SAVE_SCHEMA_VERSION,
  unwrapSaveEnvelope,
  wrapSaveEnvelope,
  type SaveContinuationMetadata,
  type SaveEnvelope,
} from './save-envelope';
import { canonicalStringify } from '@/kernel/canonical-serialization';
import { isNonNegativeInteger, isRecord } from '@/kernel/guards';
import { compressToUtf16, decompressFromUtf16 } from '@/kernel/lz-utf16';
import type { Result } from '@/kernel/result';
import { tagLandmassRegions } from '@/domain/world';

/**
 * Compact, deterministic, synchronous emergency save capsule (#2458 M1.4).
 *
 * Pipeline:
 *   GameState -> M1.1-2 wrapSaveEnvelope (canonical + checksum)
 *     -> strip regenerable regionKey cache when deterministically rebuildable
 *     -> pack per-seat visibility & exploration in deterministic tile order into Base64 bitsets
 *     -> round-trip per-seat lastSeen facts separately as compact live-tile deltas
 *     -> M1.2 canonicalStringify
 *     -> synchronous dependency-free LZ/UTF-16 compression (`CQEC1:` prefix)
 *
 * Decode reverses every step and verifies the reconstructed envelope through M1.1-2
 * `unwrapSaveEnvelope`, proving bit-exact checksum, schema, and playthrough integrity.
 */

const EMERGENCY_CAPSULE_FORMAT_VERSION = 1 as const;
const EMERGENCY_CAPSULE_PREFIX = 'CQEC1:';
/**
 * Upper bound on UTF-16 characters stored in localStorage for one emergency capsule.
 * 2,000,000 UTF-16 chars = 4 MB UTF-16 storage bytes (safely inside standard 5 MB browser quotas).
 */
const EMERGENCY_CAPSULE_MAX_CHARS = 2_000_000;

export type EmergencyCapsuleErrorCode =
  | 'invalid-format'
  | 'unsupported-version'
  | 'size-limit'
  | 'codec-error'
  | 'envelope-invalid'
  | 'malformed-capsule';

export interface EmergencyCapsuleError {
  readonly code: EmergencyCapsuleErrorCode;
  readonly message: string;
}

export interface EncodedEmergencyCapsule {
  readonly capsule: string;
  readonly playthroughId: string;
  readonly gameId: string;
  readonly turn: number;
  readonly commandSequence: number;
  readonly checksum: string;
  readonly rawEnvelopeChars: number;
  readonly packedJsonChars: number;
  readonly encodedChars: number;
  readonly utf16Bytes: number;
  readonly latencyMs: number;
}

export interface DecodedEmergencyCapsule {
  readonly state: GameState;
  readonly envelope: SaveEnvelope<GameState>;
  readonly playthroughId: string;
  readonly gameId: string;
  readonly turn: number;
  readonly commandSequence: number;
}

export type EncodeEmergencyCapsuleResult = Result<EncodedEmergencyCapsule, EmergencyCapsuleError>;
export type DecodeEmergencyCapsuleResult = Result<DecodedEmergencyCapsule, EmergencyCapsuleError>;

interface PreparedMapContext {
  readonly tileKeys: readonly string[];
  readonly indexByKey: ReadonlyMap<string, number>;
  readonly regenerableRegionKeys: boolean;
}

interface PackedLastSeenPatch {
  readonly c?: LastSeenTilePresentation['coord'];
  readonly t?: LastSeenTilePresentation['terrain'];
  readonly e?: LastSeenTilePresentation['elevation'];
  readonly r?: LastSeenTilePresentation['resource'];
  readonly i?: LastSeenTilePresentation['improvement'];
  readonly it?: number;
  readonly o?: string | null;
  readonly rv?: boolean;
  readonly w?: string | null;
  readonly rd?: boolean | null;
  readonly rl?: boolean | null;
  readonly ct?: LastSeenTilePresentation['city'];
  readonly ot?: number;
  readonly s?: LastSeenTilePresentation['source'];
  readonly u?: LastSeenTilePresentation['units'];
}

interface PackedLastSeenFact {
  readonly k: number;
  readonly p?: PackedLastSeenPatch;
}

interface PackedCivVisibility {
  readonly e: string; // Base64 explored bitset (fog | visible)
  readonly v: string; // Base64 visible bitset (visible)
  readonly x?: Record<string, VisibilityState>; // rare off-map or explicit 'unexplored' entries
  readonly hl: boolean; // whether lastSeen property existed on visibility
  readonly ls?: readonly PackedLastSeenFact[];
  readonly xl?: Record<string, LastSeenTilePresentation>; // rare off-map lastSeen entries
}

interface CompactEmergencyCapsuleBody {
  readonly fv: typeof EMERGENCY_CAPSULE_FORMAT_VERSION;
  readonly ev: number;
  readonly sv: number;
  readonly pt: string;
  readonly gid: string;
  readonly t: number;
  readonly cs: number;
  readonly chk: string;
  readonly cont?: SaveContinuationMetadata;
  readonly tc: number; // deterministic tile count
  readonly rk: boolean; // true when map tile regionKey was stripped as regenerable cache
  readonly vis: Record<string, PackedCivVisibility>;
  readonly st: GameState;
}

const preparedMapCache = new WeakMap<GameState['map']['tiles'], PreparedMapContext>();
let lastPreparedStateRef: GameState | undefined;
let lastPreparedCapsule: EncodedEmergencyCapsule | undefined;

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_DECODE = new Int16Array(128).fill(-1);
for (let i = 0; i < B64_ALPHABET.length; i++) {
  B64_DECODE[B64_ALPHABET.charCodeAt(i)] = i;
}

function fail(code: EmergencyCapsuleErrorCode, message: string): { readonly ok: false; readonly reason: EmergencyCapsuleError } {
  return { ok: false, reason: { code, message } };
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function encodeBase64(bytes: Uint8Array): string {
  if (bytes.length === 0) return '';
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i] ?? 0;
    const has1 = i + 1 < bytes.length;
    const has2 = i + 2 < bytes.length;
    const b1 = has1 ? (bytes[i + 1] ?? 0) : 0;
    const b2 = has2 ? (bytes[i + 2] ?? 0) : 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    parts.push(
      B64_ALPHABET[(triple >>> 18) & 0x3f] ?? 'A',
      B64_ALPHABET[(triple >>> 12) & 0x3f] ?? 'A',
      has1 ? (B64_ALPHABET[(triple >>> 6) & 0x3f] ?? 'A') : '=',
      has2 ? (B64_ALPHABET[triple & 0x3f] ?? 'A') : '=',
    );
  }
  return parts.join('');
}

function decodeBase64(encoded: string, expectedBytes: number): Uint8Array | null {
  if (expectedBytes === 0) {
    return encoded.length === 0 ? new Uint8Array(0) : null;
  }
  if (encoded.length === 0 || encoded.length % 4 !== 0) return null;
  const pad = encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0;
  const outLen = (encoded.length / 4) * 3 - pad;
  if (outLen !== expectedBytes) return null;

  const out = new Uint8Array(outLen);
  let outPos = 0;
  for (let i = 0; i < encoded.length; i += 4) {
    const c0 = encoded.charCodeAt(i);
    const c1 = encoded.charCodeAt(i + 1);
    const c2 = encoded.charCodeAt(i + 2);
    const c3 = encoded.charCodeAt(i + 3);
    if (c0 >= 128 || c1 >= 128 || c2 >= 128 || c3 >= 128) return null;
    const v0 = B64_DECODE[c0] ?? -1;
    const v1 = B64_DECODE[c1] ?? -1;
    const isPad2 = c2 === 61;
    const isPad3 = c3 === 61;
    const v2 = isPad2 ? 0 : (B64_DECODE[c2] ?? -1);
    const v3 = isPad3 ? 0 : (B64_DECODE[c3] ?? -1);
    if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0) return null;
    if (isPad2 && !isPad3) return null;
    if ((isPad2 || isPad3) && i + 4 !== encoded.length) return null;

    const triple = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    out[outPos++] = (triple >>> 16) & 0xff;
    if (!isPad2) out[outPos++] = (triple >>> 8) & 0xff;
    if (!isPad3) out[outPos++] = triple & 0xff;
  }
  return out;
}

function buildDeterministicTileOrder(tiles: Readonly<Record<string, HexTile>>): {
  readonly tileKeys: readonly string[];
  readonly indexByKey: ReadonlyMap<string, number>;
} {
  const tileKeys = Object.keys(tiles).sort((leftKey, rightKey) => {
    const left = tiles[leftKey];
    const right = tiles[rightKey];
    const rDiff = (left?.coord.r ?? 0) - (right?.coord.r ?? 0);
    if (rDiff !== 0) return rDiff;
    const qDiff = (left?.coord.q ?? 0) - (right?.coord.q ?? 0);
    if (qDiff !== 0) return qDiff;
    return compareCodeUnits(leftKey, rightKey);
  });
  const indexByKey = new Map<string, number>();
  for (let i = 0; i < tileKeys.length; i++) {
    const key = tileKeys[i];
    if (key !== undefined) indexByKey.set(key, i);
  }
  return { tileKeys, indexByKey };
}

function areRegionKeysDeterministicallyRegenerable(map: GameState['map']): boolean {
  const keys = Object.keys(map.tiles);
  if (keys.length === 0) return false;
  let hasAnyRegionKey = false;
  for (const key of keys) {
    if (map.tiles[key]?.regionKey !== undefined) {
      hasAnyRegionKey = true;
      break;
    }
  }
  if (!hasAnyRegionKey) return false;

  const strippedTiles: Record<string, HexTile> = {};
  for (const key of keys) {
    const tile = map.tiles[key];
    if (!tile) continue;
    const { regionKey: _regionKey, ...rest } = tile;
    strippedTiles[key] = rest;
  }
  const regenerated = tagLandmassRegions({ ...map, tiles: strippedTiles });
  for (const key of keys) {
    if (map.tiles[key]?.regionKey !== regenerated[key]?.regionKey) {
      return false;
    }
  }
  return true;
}

function getPreparedMapContext(map: GameState['map']): PreparedMapContext {
  const cached = preparedMapCache.get(map.tiles);
  if (cached) return cached;
  const { tileKeys, indexByKey } = buildDeterministicTileOrder(map.tiles);
  const regenerableRegionKeys = areRegionKeysDeterministicallyRegenerable(map);
  const context: PreparedMapContext = { tileKeys, indexByKey, regenerableRegionKeys };
  preparedMapCache.set(map.tiles, context);
  return context;
}

/**
 * Pre-warms deterministic tile-index order and regenerable cache metadata ahead of tab
 * suspension so `visibilitychange` / `pagehide` does minimal synchronous work (#2458 M1.4).
 */
export function prepareEmergencyCapsuleContext(state: GameState): void {
  if (!state.map?.tiles) return;
  getPreparedMapContext(state.map);
}

function packLastSeenEntry(
  liveTile: HexTile,
  entry: LastSeenTilePresentation,
): PackedLastSeenPatch | undefined {
  const patch: Record<string, unknown> = {};
  let hasField = false;

  if (entry.coord.q !== liveTile.coord.q || entry.coord.r !== liveTile.coord.r) {
    patch.c = entry.coord;
    hasField = true;
  }
  if (entry.terrain !== liveTile.terrain) {
    patch.t = entry.terrain;
    hasField = true;
  }
  if (entry.elevation !== liveTile.elevation) {
    patch.e = entry.elevation;
    hasField = true;
  }
  if (entry.resource !== liveTile.resource) {
    patch.r = entry.resource;
    hasField = true;
  }
  if (entry.improvement !== liveTile.improvement) {
    patch.i = entry.improvement;
    hasField = true;
  }
  if (entry.improvementTurnsLeft !== liveTile.improvementTurnsLeft) {
    patch.it = entry.improvementTurnsLeft;
    hasField = true;
  }
  if (entry.owner !== liveTile.owner) {
    patch.o = entry.owner;
    hasField = true;
  }
  if (entry.hasRiver !== liveTile.hasRiver) {
    patch.rv = entry.hasRiver;
    hasField = true;
  }
  if (entry.wonder !== liveTile.wonder) {
    patch.w = entry.wonder;
    hasField = true;
  }
  if (entry.hasRoad !== liveTile.hasRoad) {
    patch.rd = entry.hasRoad === undefined ? null : entry.hasRoad;
    hasField = true;
  }
  if (entry.hasRail !== undefined) {
    patch.rl = entry.hasRail;
    hasField = true;
  }
  if (entry.city !== undefined) {
    patch.ct = entry.city;
    hasField = true;
  }
  if (entry.observedTurn !== undefined) {
    patch.ot = entry.observedTurn;
    hasField = true;
  }
  if (entry.source !== undefined) {
    patch.s = entry.source;
    hasField = true;
  }
  if (entry.units !== undefined) {
    patch.u = entry.units;
    hasField = true;
  }

  return hasField ? (patch as PackedLastSeenPatch) : undefined;
}

function unpackLastSeenEntry(
  liveTile: HexTile,
  patch: PackedLastSeenPatch | undefined,
): LastSeenTilePresentation {
  const hasRoad = patch && Object.prototype.hasOwnProperty.call(patch, 'rd')
    ? (patch.rd === null ? undefined : patch.rd)
    : liveTile.hasRoad;
  const hasRail = patch && Object.prototype.hasOwnProperty.call(patch, 'rl')
    ? (patch.rl === null ? undefined : patch.rl)
    : undefined;

  return {
    coord: patch?.c ?? { q: liveTile.coord.q, r: liveTile.coord.r },
    terrain: patch?.t ?? liveTile.terrain,
    elevation: patch?.e ?? liveTile.elevation,
    resource: patch && Object.prototype.hasOwnProperty.call(patch, 'r') ? (patch.r ?? null) : liveTile.resource,
    improvement: patch?.i ?? liveTile.improvement,
    improvementTurnsLeft: patch?.it ?? liveTile.improvementTurnsLeft,
    owner: patch && Object.prototype.hasOwnProperty.call(patch, 'o') ? (patch.o ?? null) : liveTile.owner,
    hasRiver: patch?.rv ?? liveTile.hasRiver,
    wonder: patch && Object.prototype.hasOwnProperty.call(patch, 'w') ? (patch.w ?? null) : liveTile.wonder,
    ...(hasRoad !== undefined ? { hasRoad } : {}),
    ...(hasRail !== undefined ? { hasRail } : {}),
    ...(patch?.ct !== undefined ? { city: patch.ct } : {}),
    ...(patch?.ot !== undefined ? { observedTurn: patch.ot } : {}),
    ...(patch?.s !== undefined ? { source: patch.s } : {}),
    ...(patch?.u !== undefined ? { units: patch.u } : {}),
  };
}

function packCivVisibility(
  visibility: GameState['civilizations'][string]['visibility'],
  mapTiles: GameState['map']['tiles'],
  tileKeys: readonly string[],
  indexByKey: ReadonlyMap<string, number>,
): PackedCivVisibility {
  const bitByteCount = Math.ceil(tileKeys.length / 8);
  const exploredBytes = new Uint8Array(bitByteCount);
  const visibleBytes = new Uint8Array(bitByteCount);
  let extraTiles: Record<string, VisibilityState> | undefined;

  for (const [key, status] of Object.entries(visibility.tiles)) {
    const idx = indexByKey.get(key);
    if (idx === undefined || status === 'unexplored') {
      extraTiles ??= {};
      extraTiles[key] = status;
      continue;
    }
    const byteIdx = idx >>> 3;
    const mask = 1 << (idx & 7);
    if (status === 'visible') {
      exploredBytes[byteIdx] = (exploredBytes[byteIdx] ?? 0) | mask;
      visibleBytes[byteIdx] = (visibleBytes[byteIdx] ?? 0) | mask;
    } else if (status === 'fog') {
      exploredBytes[byteIdx] = (exploredBytes[byteIdx] ?? 0) | mask;
    }
  }

  const hasLastSeen = visibility.lastSeen !== undefined;
  let lastSeenFacts: PackedLastSeenFact[] | undefined;
  let extraLastSeen: Record<string, LastSeenTilePresentation> | undefined;

  if (visibility.lastSeen) {
    const facts: PackedLastSeenFact[] = [];
    for (const [key, entry] of Object.entries(visibility.lastSeen)) {
      const idx = indexByKey.get(key);
      const liveTile = mapTiles[key];
      if (idx === undefined || !liveTile) {
        extraLastSeen ??= {};
        extraLastSeen[key] = entry;
        continue;
      }
      const patch = packLastSeenEntry(liveTile, entry);
      facts.push(patch ? { k: idx, p: patch } : { k: idx });
    }
    facts.sort((left, right) => left.k - right.k);
    if (facts.length > 0) {
      lastSeenFacts = facts;
    }
  }

  return {
    e: encodeBase64(exploredBytes),
    v: encodeBase64(visibleBytes),
    ...(extraTiles ? { x: extraTiles } : {}),
    hl: hasLastSeen,
    ...(lastSeenFacts ? { ls: lastSeenFacts } : {}),
    ...(extraLastSeen ? { xl: extraLastSeen } : {}),
  };
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

export function encodeEmergencySaveCapsule(
  state: GameState,
  options: { readonly maxChars?: number; readonly measureRawEnvelope?: boolean } = {},
): EncodeEmergencyCapsuleResult {
  const maxChars = options.maxChars ?? EMERGENCY_CAPSULE_MAX_CHARS;

  if (
    lastPreparedStateRef === state
    && lastPreparedCapsule !== undefined
    && lastPreparedCapsule.encodedChars <= maxChars
    && !options.measureRawEnvelope
  ) {
    return { ok: true, ...lastPreparedCapsule, latencyMs: 0 };
  }

  const startedAt = nowMs();
  let envelope: SaveEnvelope<GameState>;
  try {
    envelope = wrapSaveEnvelope(state);
  } catch (error) {
    return fail(
      'envelope-invalid',
      error instanceof Error ? error.message : 'Failed to wrap save envelope for emergency capsule.',
    );
  }

  const payload = envelope.payload;
  const mapCtx = getPreparedMapContext(payload.map);
  const { tileKeys, indexByKey, regenerableRegionKeys } = mapCtx;

  const packedVisByCiv: Record<string, PackedCivVisibility> = {};
  const slimCivs: Record<string, GameState['civilizations'][string]> = {};
  for (const [civId, civ] of Object.entries(payload.civilizations)) {
    packedVisByCiv[civId] = packCivVisibility(civ.visibility, payload.map.tiles, tileKeys, indexByKey);
    slimCivs[civId] = {
      ...civ,
      visibility: { tiles: {} },
    };
  }

  let slimMap = payload.map;
  if (regenerableRegionKeys) {
    const strippedTiles: Record<string, HexTile> = {};
    for (const [key, tile] of Object.entries(payload.map.tiles)) {
      const { regionKey: _regionKey, ...rest } = tile;
      strippedTiles[key] = rest;
    }
    slimMap = { ...payload.map, tiles: strippedTiles };
  }

  const body: CompactEmergencyCapsuleBody = {
    fv: EMERGENCY_CAPSULE_FORMAT_VERSION,
    ev: envelope.envelopeVersion,
    sv: envelope.schemaVersion,
    pt: envelope.playthroughId,
    gid: envelope.gameId,
    t: envelope.turn,
    cs: envelope.commandSequence,
    chk: envelope.checksum,
    ...(envelope.continuation ? { cont: envelope.continuation } : {}),
    tc: tileKeys.length,
    rk: regenerableRegionKeys,
    vis: packedVisByCiv,
    st: {
      ...payload,
      map: slimMap,
      civilizations: slimCivs,
    },
  };

  // `payload` was already canonicalized by M1.1-2 `wrapSaveEnvelope` and all capsule objects
  // above are constructed in deterministic key order, so `JSON.stringify` is deterministic
  // without a redundant second full-tree canonicalization pass.
  const packedJson = JSON.stringify(body);
  const compressed = compressToUtf16(packedJson, {
    maxOutputChars: Math.max(0, maxChars - EMERGENCY_CAPSULE_PREFIX.length),
  });
  if (!compressed.ok) {
    const code = compressed.reason.code === 'length-limit' ? 'size-limit' : 'codec-error';
    return fail(code, compressed.reason.message);
  }

  const capsule = `${EMERGENCY_CAPSULE_PREFIX}${compressed.encoded}`;
  if (capsule.length > maxChars) {
    return fail('size-limit', `Emergency save capsule (${capsule.length} chars) exceeds limit (${maxChars}).`);
  }

  const latencyMs = nowMs() - startedAt;
  const rawEnvelopeChars = options.measureRawEnvelope
    ? canonicalStringify(envelope, { preserveKeyOrderPaths: new Set(['payload.civilizations']) }).length
    : 0;

  const result: EncodedEmergencyCapsule = {
    capsule,
    playthroughId: envelope.playthroughId,
    gameId: envelope.gameId,
    turn: envelope.turn,
    commandSequence: envelope.commandSequence,
    checksum: envelope.checksum,
    rawEnvelopeChars,
    packedJsonChars: packedJson.length,
    encodedChars: capsule.length,
    utf16Bytes: capsule.length * 2,
    latencyMs,
  };

  lastPreparedStateRef = state;
  lastPreparedCapsule = result;
  return { ok: true, ...result };
}

function isMinimalPackedState(value: unknown): value is GameState {
  return isRecord(value)
    && isRecord(value.map)
    && isRecord(value.map.tiles)
    && isRecord(value.civilizations);
}

export function decodeEmergencySaveCapsule(
  raw: string,
  options: { readonly maxChars?: number } = {},
): DecodeEmergencyCapsuleResult {
  if (!raw.startsWith(EMERGENCY_CAPSULE_PREFIX)) {
    return fail('invalid-format', 'Emergency save capsule is missing required CQEC1 prefix.');
  }
  const maxChars = options.maxChars ?? EMERGENCY_CAPSULE_MAX_CHARS;
  if (raw.length > maxChars) {
    return fail('size-limit', `Emergency save capsule (${raw.length} chars) exceeds limit (${maxChars}).`);
  }

  const compressedBody = raw.slice(EMERGENCY_CAPSULE_PREFIX.length);
  const decompressed = decompressFromUtf16(compressedBody, { maxInputChars: maxChars });
  if (!decompressed.ok) {
    const code = decompressed.reason.code === 'unsupported-version'
      ? 'unsupported-version'
      : decompressed.reason.code === 'length-limit'
        ? 'size-limit'
        : 'codec-error';
    return fail(code, decompressed.reason.message);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(decompressed.text);
  } catch {
    return fail('malformed-capsule', 'Emergency save capsule JSON could not be parsed.');
  }

  if (!isRecord(parsed)) {
    return fail('malformed-capsule', 'Emergency save capsule body must be an object.');
  }
  if (parsed.fv !== EMERGENCY_CAPSULE_FORMAT_VERSION) {
    return fail('unsupported-version', `Unsupported emergency capsule format version: ${String(parsed.fv)}.`);
  }
  if (
    !isNonNegativeInteger(parsed.ev) || parsed.ev < 1 || parsed.ev > CURRENT_SAVE_ENVELOPE_VERSION
    || !isNonNegativeInteger(parsed.sv) || parsed.sv > CURRENT_SAVE_SCHEMA_VERSION
    || typeof parsed.pt !== 'string' || parsed.pt.length === 0
    || typeof parsed.gid !== 'string' || parsed.gid.length === 0
    || !Number.isFinite(parsed.t) || (parsed.t as number) < 0
    || !isNonNegativeInteger(parsed.cs)
    || typeof parsed.chk !== 'string' || parsed.chk.length === 0
    || !isNonNegativeInteger(parsed.tc)
    || typeof parsed.rk !== 'boolean'
    || !isRecord(parsed.vis)
    || !isRecord(parsed.st)
  ) {
    return fail('malformed-capsule', 'Emergency save capsule header fields are missing or invalid.');
  }

  if (!isMinimalPackedState(parsed.st)) {
    return fail('malformed-capsule', 'Emergency save capsule state is missing map or civilizations.');
  }
  const rawState = parsed.st;

  const { tileKeys } = buildDeterministicTileOrder(rawState.map.tiles);
  if (tileKeys.length !== parsed.tc) {
    return fail('malformed-capsule', `Emergency save capsule tile count mismatch (expected ${parsed.tc}, got ${tileKeys.length}).`);
  }

  const restoredMap = parsed.rk
    ? { ...rawState.map, tiles: tagLandmassRegions(rawState.map) }
    : rawState.map;
  const expectedBitBytes = Math.ceil(tileKeys.length / 8);

  const restoredCivs: Record<string, GameState['civilizations'][string]> = {};
  for (const [civId, civ] of Object.entries(rawState.civilizations)) {
    const packedVis: unknown = parsed.vis[civId];
    if (
      !isRecord(packedVis)
      || typeof packedVis.e !== 'string'
      || typeof packedVis.v !== 'string'
      || typeof packedVis.hl !== 'boolean'
    ) {
      return fail('malformed-capsule', `Emergency save capsule visibility data for ${civId} is malformed.`);
    }

    const exploredBytes = decodeBase64(packedVis.e, expectedBitBytes);
    const visibleBytes = decodeBase64(packedVis.v, expectedBitBytes);
    if (!exploredBytes || !visibleBytes) {
      return fail('malformed-capsule', `Emergency save capsule visibility bitsets for ${civId} are corrupted.`);
    }

    const tilesVis: Record<string, VisibilityState> = {};
    for (let i = 0; i < tileKeys.length; i++) {
      const byteIdx = i >>> 3;
      const mask = 1 << (i & 7);
      const isVisible = ((visibleBytes[byteIdx] ?? 0) & mask) !== 0;
      const isExplored = ((exploredBytes[byteIdx] ?? 0) & mask) !== 0;
      const tileKey = tileKeys[i];
      if (!tileKey || (!isVisible && !isExplored)) continue;
      // Deserializing persisted visibility alongside its persisted lastSeen facts (not a live sight write, #1985).
      const persistedState: VisibilityState = isVisible ? 'visible' : 'fog';
      tilesVis[tileKey] = persistedState;
    }

    if (packedVis.x !== undefined) {
      if (!isRecord(packedVis.x)) {
        return fail('malformed-capsule', `Emergency save capsule extra visibility entries for ${civId} are malformed.`);
      }
      for (const [extraKey, extraStatus] of Object.entries(packedVis.x)) {
        if (extraStatus !== 'unexplored' && extraStatus !== 'fog' && extraStatus !== 'visible') {
          return fail('malformed-capsule', `Invalid extra visibility state for ${civId} at ${extraKey}.`);
        }
        tilesVis[extraKey] = extraStatus;
      }
    }

    let restoredLastSeen: Record<string, LastSeenTilePresentation> | undefined;
    if (packedVis.hl) {
      restoredLastSeen = {};
      if (packedVis.ls !== undefined) {
        if (!Array.isArray(packedVis.ls)) {
          return fail('malformed-capsule', `Emergency save capsule lastSeen facts for ${civId} must be an array.`);
        }
        const factsList: readonly unknown[] = packedVis.ls;
        for (const item of factsList) {
          if (!isRecord(item) || !isNonNegativeInteger(item.k) || item.k >= tileKeys.length) {
            return fail('malformed-capsule', `Invalid lastSeen tile index for ${civId}.`);
          }
          const tileKey = tileKeys[item.k];
          const liveTile = tileKey !== undefined ? restoredMap.tiles[tileKey] : undefined;
          if (!tileKey || !liveTile) {
            return fail('malformed-capsule', `Missing live map tile for lastSeen index ${item.k}.`);
          }
          const patch = item.p === undefined ? undefined : (isRecord(item.p) ? (item.p as PackedLastSeenPatch) : null);
          if (patch === null) {
            return fail('malformed-capsule', `Malformed lastSeen patch for ${civId} at index ${item.k}.`);
          }
          restoredLastSeen[tileKey] = unpackLastSeenEntry(liveTile, patch);
        }
      }
      if (packedVis.xl !== undefined) {
        if (!isRecord(packedVis.xl)) {
          return fail('malformed-capsule', `Malformed extra lastSeen entries for ${civId}.`);
        }
        for (const [extraKey, entry] of Object.entries(packedVis.xl)) {
          restoredLastSeen[extraKey] = entry as LastSeenTilePresentation;
        }
      }
    }

    restoredCivs[civId] = {
      ...civ,
      visibility: restoredLastSeen !== undefined
        ? { tiles: tilesVis, lastSeen: restoredLastSeen }
        : { tiles: tilesVis },
    };
  }

  const reconstructedState: GameState = {
    ...rawState,
    map: restoredMap,
    civilizations: restoredCivs,
  };

  const reconstructedEnvelope: SaveEnvelope<GameState> = {
    envelopeVersion: parsed.ev,
    schemaVersion: parsed.sv,
    playthroughId: parsed.pt,
    gameId: parsed.gid,
    turn: parsed.t as number,
    commandSequence: parsed.cs,
    encoding: 'json',
    ...(parsed.cont !== undefined ? { continuation: parsed.cont as SaveContinuationMetadata } : {}),
    payload: reconstructedState,
    checksum: parsed.chk,
  };

  const unwrapped = unwrapSaveEnvelope(reconstructedEnvelope);
  if (!unwrapped.ok || !unwrapped.envelope) {
    return fail(
      'envelope-invalid',
      unwrapped.ok ? 'Emergency save capsule did not yield a versioned SaveEnvelope.' : unwrapped.message,
    );
  }

  return {
    ok: true,
    state: unwrapped.payload,
    envelope: unwrapped.envelope,
    playthroughId: unwrapped.envelope.playthroughId,
    gameId: unwrapped.envelope.gameId,
    turn: unwrapped.envelope.turn,
    commandSequence: unwrapped.envelope.commandSequence,
  };
}
