import type { DbClient, DbWriteOp } from './db';
import type { GameState, SaveSlotMeta } from '@/engine/persistence/save-state-normalization';
import { unwrapSaveEnvelope, type SaveEnvelope } from '@/engine/persistence/save-envelope';
import { isNonNegativeInteger, isRecord } from '@/kernel/guards';
import type { Result } from '@/kernel/result';

const AUTOSAVE_HEAD_PREFIX = 'autosave-head:';
const AUTOSAVE_GEN_PREFIX = 'autosave-gen:';
export const AUTOSAVE_FORMAT_VERSION = 1 as const;

export type AutosaveGenerationSlot = 'A' | 'B';

export interface AutosaveGenerationRecord {
  readonly formatVersion: typeof AUTOSAVE_FORMAT_VERSION;
  readonly playthroughId: string;
  readonly slot: AutosaveGenerationSlot;
  readonly generation: number;
  readonly turn: number;
  readonly commandSequence: number;
  readonly entryId: string;
  readonly checksum: string;
  readonly writtenAt: string;
  readonly meta: SaveSlotMeta;
  readonly envelope: SaveEnvelope<GameState>;
}

export interface AutosaveHeadPointer {
  readonly formatVersion: typeof AUTOSAVE_FORMAT_VERSION;
  readonly playthroughId: string;
  readonly activeSlot: AutosaveGenerationSlot;
  readonly generation: number;
  readonly turn: number;
  readonly commandSequence: number;
  readonly entryId: string;
  readonly checksum: string;
  readonly updatedAt: string;
  readonly meta: SaveSlotMeta;
  readonly deleted?: false;
}

export interface AutosaveDeletedTombstone {
  readonly formatVersion: typeof AUTOSAVE_FORMAT_VERSION;
  readonly playthroughId: string;
  readonly deleted: true;
  readonly generation: number;
  readonly deletedAt: string;
}

export type ParsedAutosaveHead =
  | { readonly kind: 'missing' }
  | { readonly kind: 'corrupt'; readonly reason: string }
  | { readonly kind: 'deleted'; readonly tombstone: AutosaveDeletedTombstone }
  | { readonly kind: 'active'; readonly pointer: AutosaveHeadPointer };

export type ValidatedAutosaveGeneration = Result<
  { readonly record: AutosaveGenerationRecord; readonly payload: GameState },
  string
>;

class StaleAutosaveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StaleAutosaveError';
  }
}

class AutosaveValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AutosaveValidationError';
  }
}

export function getAutosaveHeadKey(playthroughId: string): string {
  return `${AUTOSAVE_HEAD_PREFIX}${playthroughId}`;
}

export function getAutosaveGenKey(playthroughId: string, slot: AutosaveGenerationSlot): string {
  return `${AUTOSAVE_GEN_PREFIX}${playthroughId}:${slot}`;
}

export function oppositeGenerationSlot(slot: AutosaveGenerationSlot): AutosaveGenerationSlot {
  return slot === 'A' ? 'B' : 'A';
}

function parseAutosaveHeadKey(key: string): string | null {
  if (!key.startsWith(AUTOSAVE_HEAD_PREFIX)) return null;
  const playthroughId = key.slice(AUTOSAVE_HEAD_PREFIX.length);
  return playthroughId.length > 0 ? playthroughId : null;
}

function parseAutosaveGenKey(key: string): { readonly playthroughId: string; readonly slot: AutosaveGenerationSlot } | null {
  if (!key.startsWith(AUTOSAVE_GEN_PREFIX)) return null;
  const rest = key.slice(AUTOSAVE_GEN_PREFIX.length);
  if (rest.endsWith(':A') && rest.length > 2) {
    return { playthroughId: rest.slice(0, -2), slot: 'A' };
  }
  if (rest.endsWith(':B') && rest.length > 2) {
    return { playthroughId: rest.slice(0, -2), slot: 'B' };
  }
  return null;
}

export function parsePlaythroughIdFromAutoSaveEntryId(entryId: string): string | null {
  if (!entryId.startsWith('autosave:')) return null;
  const rest = entryId.slice('autosave:'.length);
  const lastColon = rest.lastIndexOf(':');
  if (lastColon <= 0) return null;
  const playthroughId = rest.slice(0, lastColon);
  return playthroughId.length > 0 ? playthroughId : null;
}

function isPositiveInteger(value: unknown): value is number {
  return isNonNegativeInteger(value) && value > 0;
}

function isGenerationSlot(value: unknown): value is AutosaveGenerationSlot {
  return value === 'A' || value === 'B';
}

function isValidSaveMeta(value: unknown): value is SaveSlotMeta {
  return isRecord(value)
    && typeof value.id === 'string' && value.id.length > 0
    && typeof value.name === 'string'
    && Number.isFinite(value.turn);
}

export function parseAutosaveHead(raw: unknown, expectedPlaythroughId: string): ParsedAutosaveHead {
  if (raw === undefined) {
    return { kind: 'missing' };
  }
  if (!isRecord(raw) || raw.formatVersion !== AUTOSAVE_FORMAT_VERSION) {
    return { kind: 'corrupt', reason: 'head record is missing valid formatVersion' };
  }
  if (raw.playthroughId !== expectedPlaythroughId) {
    return { kind: 'corrupt', reason: 'head playthroughId mismatch' };
  }
  if (!isPositiveInteger(raw.generation)) {
    return { kind: 'corrupt', reason: 'head generation is invalid' };
  }

  if (raw.deleted === true) {
    if (typeof raw.deletedAt !== 'string' || raw.deletedAt.length === 0) {
      return { kind: 'corrupt', reason: 'tombstone deletedAt is invalid' };
    }
    return {
      kind: 'deleted',
      tombstone: {
        formatVersion: AUTOSAVE_FORMAT_VERSION,
        playthroughId: expectedPlaythroughId,
        deleted: true,
        generation: raw.generation,
        deletedAt: raw.deletedAt,
      },
    };
  }

  if (
    !isGenerationSlot(raw.activeSlot)
    || !isNonNegativeInteger(raw.turn)
    || !isNonNegativeInteger(raw.commandSequence)
    || typeof raw.entryId !== 'string' || raw.entryId.length === 0
    || typeof raw.checksum !== 'string' || raw.checksum.length === 0
    || typeof raw.updatedAt !== 'string' || raw.updatedAt.length === 0
    || !isValidSaveMeta(raw.meta)
  ) {
    return { kind: 'corrupt', reason: 'active head pointer fields are malformed or torn' };
  }

  return {
    kind: 'active',
    pointer: {
      formatVersion: AUTOSAVE_FORMAT_VERSION,
      playthroughId: expectedPlaythroughId,
      activeSlot: raw.activeSlot,
      generation: raw.generation,
      turn: raw.turn,
      commandSequence: raw.commandSequence,
      entryId: raw.entryId,
      checksum: raw.checksum,
      updatedAt: raw.updatedAt,
      meta: raw.meta,
    },
  };
}

function validateAutosaveGeneration(
  raw: unknown,
  expected: {
    readonly playthroughId: string;
    readonly slot: AutosaveGenerationSlot;
    readonly generation?: number;
    readonly checksum?: string;
    readonly turn?: number;
    readonly commandSequence?: number;
  },
): ValidatedAutosaveGeneration {
  if (!isRecord(raw) || raw.formatVersion !== AUTOSAVE_FORMAT_VERSION) {
    return { ok: false, reason: 'generation record is missing valid formatVersion' };
  }
  if (raw.playthroughId !== expected.playthroughId) {
    return { ok: false, reason: 'generation playthroughId mismatch' };
  }
  if (raw.slot !== expected.slot) {
    return { ok: false, reason: 'generation slot mismatch' };
  }
  if (!isPositiveInteger(raw.generation)) {
    return { ok: false, reason: 'generation counter is invalid' };
  }
  if (expected.generation !== undefined && raw.generation !== expected.generation) {
    return { ok: false, reason: `generation mismatch (expected ${expected.generation}, got ${raw.generation})` };
  }
  if (!isNonNegativeInteger(raw.turn) || !isNonNegativeInteger(raw.commandSequence)) {
    return { ok: false, reason: 'generation turn or commandSequence is invalid' };
  }
  if (expected.turn !== undefined && raw.turn !== expected.turn) {
    return { ok: false, reason: `turn mismatch (expected ${expected.turn}, got ${raw.turn})` };
  }
  if (expected.commandSequence !== undefined && raw.commandSequence !== expected.commandSequence) {
    return { ok: false, reason: `commandSequence mismatch (expected ${expected.commandSequence}, got ${raw.commandSequence})` };
  }
  if (
    typeof raw.entryId !== 'string' || raw.entryId.length === 0
    || typeof raw.checksum !== 'string' || raw.checksum.length === 0
    || typeof raw.writtenAt !== 'string' || raw.writtenAt.length === 0
    || !isValidSaveMeta(raw.meta)
  ) {
    return { ok: false, reason: 'generation metadata fields are malformed' };
  }
  if (expected.checksum !== undefined && raw.checksum !== expected.checksum) {
    return { ok: false, reason: 'generation checksum does not match expected checksum' };
  }
  if (!isRecord(raw.envelope) || raw.envelope.checksum !== raw.checksum) {
    return { ok: false, reason: 'generation envelope checksum does not match record checksum' };
  }

  const unwrapped = unwrapSaveEnvelope(raw.envelope);
  if (!unwrapped.ok) {
    return { ok: false, reason: `envelope validation failed (${unwrapped.code}): ${unwrapped.message}` };
  }
  if (unwrapped.legacyBareState || !unwrapped.envelope) {
    return { ok: false, reason: 'generation record must hold a versioned SaveEnvelope' };
  }

  const payload = unwrapped.payload;
  const payloadPlaythroughId = payload.playthroughId ?? payload.gameId;
  if (payloadPlaythroughId !== expected.playthroughId) {
    return { ok: false, reason: 'envelope payload playthroughId mismatch' };
  }
  if (payload.turn !== raw.turn) {
    return { ok: false, reason: 'envelope payload turn mismatch' };
  }
  const payloadSeq = payload.commandSequence ?? 0;
  if (payloadSeq !== raw.commandSequence) {
    return { ok: false, reason: 'envelope payload commandSequence mismatch' };
  }

  return {
    ok: true,
    record: {
      formatVersion: AUTOSAVE_FORMAT_VERSION,
      playthroughId: expected.playthroughId,
      slot: expected.slot,
      generation: raw.generation,
      turn: raw.turn,
      commandSequence: raw.commandSequence,
      entryId: raw.entryId,
      checksum: raw.checksum,
      writtenAt: raw.writtenAt,
      meta: raw.meta,
      envelope: unwrapped.envelope,
    },
    payload,
  };
}

function isProgressStale(
  candidateTurn: number,
  candidateCommandSequence: number,
  committedTurn: number,
  committedCommandSequence: number,
): boolean {
  if (candidateTurn < committedTurn) return true;
  if (candidateTurn === committedTurn && candidateCommandSequence < committedCommandSequence) return true;
  return false;
}

function buildHeadPointerFromRecord(record: AutosaveGenerationRecord): AutosaveHeadPointer {
  return {
    formatVersion: AUTOSAVE_FORMAT_VERSION,
    playthroughId: record.playthroughId,
    activeSlot: record.slot,
    generation: record.generation,
    turn: record.turn,
    commandSequence: record.commandSequence,
    entryId: record.entryId,
    checksum: record.checksum,
    updatedAt: record.writtenAt,
    meta: record.meta,
  };
}

function compareGenerationRecency(
  a: AutosaveGenerationRecord,
  b: AutosaveGenerationRecord,
): number {
  if (a.generation !== b.generation) return b.generation - a.generation;
  if (a.turn !== b.turn) return b.turn - a.turn;
  if (a.commandSequence !== b.commandSequence) return b.commandSequence - a.commandSequence;
  return b.writtenAt < a.writtenAt ? -1 : b.writtenAt > a.writtenAt ? 1 : 0;
}

// --- IndexedDB A/B generation store operations (#2457 M1.3) ---

export interface ValidatedGenerationSlotEntry {
  readonly record: AutosaveGenerationRecord;
  readonly payload: GameState;
}

export interface ResolvedGenerationAutosave {
  readonly primary: ValidatedGenerationSlotEntry;
  readonly fallback?: ValidatedGenerationSlotEntry;
}

export interface PersistedAutosaveIndex {
  readonly metas: SaveSlotMeta[];
  readonly keySet: Set<string>;
  readonly headsByPlaythrough: Map<string, ParsedAutosaveHead>;
  readonly genSlotsByPlaythrough: Map<string, Set<AutosaveGenerationSlot>>;
}

// Tracks an explicit user load of an older manual/history slot for a playthrough so
// playing forward from that loaded checkpoint is allowed to advance autosaves while
// still rejecting out-of-order stale writes (#2457 M1.3).
interface ExplicitRewindBase {
  readonly turn: number;
  readonly commandSequence: number;
  readonly headGeneration: number;
}
export function createAutosaveGenerations(db: Pick<DbClient, 'dbGet' | 'dbBatch' | 'dbGetAllKeys'>) {
  const { dbGet, dbBatch, dbGetAllKeys } = db;
  const explicitRewindBaseByPlaythrough = new Map<string, ExplicitRewindBase>();

function clearExplicitRewindBase(playthroughId: string): void {
  explicitRewindBaseByPlaythrough.delete(playthroughId);
}

async function recordExplicitRewindIfOlder(state: GameState): Promise<void> {
  const playthroughId = state.playthroughId ?? state.gameId;
  if (!playthroughId) return;
  const rawHead = await dbGet<unknown>(getAutosaveHeadKey(playthroughId));
  const parsed = parseAutosaveHead(rawHead, playthroughId);
  if (parsed.kind !== 'active') return;
  const loadedSeq = state.commandSequence ?? 0;
  if (isProgressStale(state.turn, loadedSeq, parsed.pointer.turn, parsed.pointer.commandSequence)) {
    explicitRewindBaseByPlaythrough.set(playthroughId, {
      turn: state.turn,
      commandSequence: loadedSeq,
      headGeneration: parsed.pointer.generation,
    });
  }
}

async function inspectPersistedAutosaveIndex(
  metaPrefix: string,
  compareMeta: (a: SaveSlotMeta, b: SaveSlotMeta) => number,
): Promise<PersistedAutosaveIndex> {
  const allKeys = await dbGetAllKeys();
  const keySet = new Set(allKeys);
  const metas: SaveSlotMeta[] = [];
  const headsByPlaythrough = new Map<string, ParsedAutosaveHead>();
  const genSlotsByPlaythrough = new Map<string, Set<AutosaveGenerationSlot>>();

  for (const key of allKeys) {
    if (key.startsWith(metaPrefix)) {
      const meta = await dbGet<unknown>(key);
      if (isValidSaveMeta(meta)) {
        metas.push(meta);
      }
      continue;
    }
    const headPt = parseAutosaveHeadKey(key);
    if (headPt !== null) {
      const rawHead = await dbGet<unknown>(key);
      headsByPlaythrough.set(headPt, parseAutosaveHead(rawHead, headPt));
      continue;
    }
    const genInfo = parseAutosaveGenKey(key);
    if (genInfo !== null) {
      const existing = genSlotsByPlaythrough.get(genInfo.playthroughId) ?? new Set<AutosaveGenerationSlot>();
      existing.add(genInfo.slot);
      genSlotsByPlaythrough.set(genInfo.playthroughId, existing);
    }
  }

  return {
    metas: metas.sort(compareMeta),
    keySet,
    headsByPlaythrough,
    genSlotsByPlaythrough,
  };
}

async function readValidGenerationSlot(
  playthroughId: string,
  slot: AutosaveGenerationSlot,
  expected?: { readonly generation?: number; readonly checksum?: string },
): Promise<ValidatedGenerationSlotEntry | undefined> {
  const raw = await dbGet<unknown>(getAutosaveGenKey(playthroughId, slot));
  if (raw === undefined) return undefined;
  const validated = validateAutosaveGeneration(raw, {
    playthroughId,
    slot,
    ...(expected?.generation !== undefined ? { generation: expected.generation } : {}),
    ...(expected?.checksum !== undefined ? { checksum: expected.checksum } : {}),
  });
  if (!validated.ok) return undefined;
  return { record: validated.record, payload: validated.payload };
}

async function bestEffortRepairHeadPointer(record: AutosaveGenerationRecord): Promise<void> {
  try {
    await dbBatch([{ type: 'put', key: getAutosaveHeadKey(record.playthroughId), value: buildHeadPointerFromRecord(record) }]);
  } catch (error) {
    console.warn(
      `[save] repaired head pointer for ${record.playthroughId} could not be persisted:`,
      error instanceof Error ? error.message : error,
    );
  }
}

async function bestEffortCleanupDeletedPlaythrough(playthroughId: string): Promise<void> {
  try {
    await dbBatch([
      { type: 'delete', key: getAutosaveGenKey(playthroughId, 'A') },
      { type: 'delete', key: getAutosaveGenKey(playthroughId, 'B') },
      { type: 'delete', key: getAutosaveHeadKey(playthroughId) },
    ]);
  } catch (error) {
    console.warn(
      `[save] post-delete cleanup for ${playthroughId} failed (tombstone retained):`,
      error instanceof Error ? error.message : error,
    );
  }
}

/**
 * Crash-safe A/B boot recovery for one playthrough (#2457 M1.3):
 * - Tombstone (`deleted: true`): never resurrects; cleans up leftover slots best-effort.
 * - Active pointer: validates selected generation; on corruption, recovers known-good prior generation.
 * - Missing or torn pointer: validates A and B, recovers highest valid generation, repairs pointer best-effort.
 */
async function resolvePlaythroughAutosaveGeneration(
  playthroughId: string,
  keySet: ReadonlySet<string>,
  knownHead?: ParsedAutosaveHead,
): Promise<ResolvedGenerationAutosave | undefined> {
  const headKey = getAutosaveHeadKey(playthroughId);
  const parsedHead = knownHead ?? (keySet.has(headKey) ? parseAutosaveHead(await dbGet<unknown>(headKey), playthroughId) : { kind: 'missing' as const });

  if (parsedHead.kind === 'deleted') {
    await bestEffortCleanupDeletedPlaythrough(playthroughId);
    return undefined;
  }

  const genAKey = getAutosaveGenKey(playthroughId, 'A');
  const genBKey = getAutosaveGenKey(playthroughId, 'B');

  if (parsedHead.kind === 'active') {
    const { pointer } = parsedHead;
    const primarySlot = pointer.activeSlot;
    const backupSlot = oppositeGenerationSlot(primarySlot);
    const primaryKey = getAutosaveGenKey(playthroughId, primarySlot);
    const backupKey = getAutosaveGenKey(playthroughId, backupSlot);

    const primary = keySet.has(primaryKey)
      ? await readValidGenerationSlot(playthroughId, primarySlot, {
          generation: pointer.generation,
          checksum: pointer.checksum,
        })
      : undefined;

    if (primary) {
      let fallback: ValidatedGenerationSlotEntry | undefined;
      if (keySet.has(backupKey)) {
        const backup = await readValidGenerationSlot(playthroughId, backupSlot);
        if (backup && backup.record.generation < pointer.generation) {
          fallback = backup;
        }
      }
      return fallback ? { primary, fallback } : { primary };
    }

    console.warn(
      `[save] active autosave generation ${primarySlot} for ${playthroughId} failed validation; attempting recovery from ${backupSlot}`,
    );
    if (keySet.has(backupKey)) {
      const backup = await readValidGenerationSlot(playthroughId, backupSlot);
      // Only recover a previously committed generation (< pointer.generation), never an abandoned future write.
      if (backup && backup.record.generation < pointer.generation) {
        await bestEffortRepairHeadPointer(backup.record);
        return { primary: backup };
      }
    }
    return undefined;
  }

  // Missing or torn/corrupt head pointer: validate both A and B and pick the highest valid generation.
  const candidates: ValidatedGenerationSlotEntry[] = [];
  if (keySet.has(genAKey)) {
    const a = await readValidGenerationSlot(playthroughId, 'A');
    if (a) candidates.push(a);
  }
  if (keySet.has(genBKey)) {
    const b = await readValidGenerationSlot(playthroughId, 'B');
    if (b) candidates.push(b);
  }
  candidates.sort((left, right) => compareGenerationRecency(left.record, right.record));

  const primary = candidates.at(0);
  if (!primary) return undefined;
  await bestEffortRepairHeadPointer(primary.record);
  const secondary = candidates.at(1);
  return secondary ? { primary, fallback: secondary } : { primary };
}

async function commitAutosaveGenerationPair(
  playthroughId: string,
  entryId: string,
  resolved: GameState,
  meta: SaveSlotMeta,
  envelope: SaveEnvelope<GameState>,
  options: { readonly allowSameProgressRewrite?: boolean } = {},
): Promise<void> {
  const resolvedSeq = resolved.commandSequence ?? 0;
  const headKey = getAutosaveHeadKey(playthroughId);
  const rawHead = await dbGet<unknown>(headKey);
  const parsedHead = parseAutosaveHead(rawHead, playthroughId);

  let targetSlot: AutosaveGenerationSlot;
  let nextGeneration: number;
  let expectedBaseGeneration: number | null;
  let expectedWasDeleted = false;

  if (parsedHead.kind === 'active') {
    const { pointer } = parsedHead;
    const rewind = explicitRewindBaseByPlaythrough.get(playthroughId);
    const matchesRewind = rewind !== undefined && rewind.headGeneration === pointer.generation;

    if (!options.allowSameProgressRewrite) {
      if (matchesRewind) {
        if (isProgressStale(resolved.turn, resolvedSeq, rewind.turn, rewind.commandSequence)) {
          throw new StaleAutosaveError(
            `Refusing stale autosave for ${playthroughId} (turn ${resolved.turn}, seq ${resolvedSeq} < rewound base turn ${rewind.turn}, seq ${rewind.commandSequence}).`,
          );
        }
      } else if (isProgressStale(resolved.turn, resolvedSeq, pointer.turn, pointer.commandSequence)) {
        throw new StaleAutosaveError(
          `Refusing stale autosave for ${playthroughId} (turn ${resolved.turn}, seq ${resolvedSeq} < committed turn ${pointer.turn}, seq ${pointer.commandSequence}).`,
        );
      }
    }

    targetSlot = oppositeGenerationSlot(pointer.activeSlot);
    nextGeneration = pointer.generation + 1;
    expectedBaseGeneration = pointer.generation;
  } else if (parsedHead.kind === 'deleted') {
    targetSlot = 'A';
    nextGeneration = parsedHead.tombstone.generation + 1;
    expectedBaseGeneration = parsedHead.tombstone.generation;
    expectedWasDeleted = true;
  } else {
    // Missing or torn head: inspect existing generation slots so we never overwrite a valid surviving generation.
    const existingA = await readValidGenerationSlot(playthroughId, 'A');
    const existingB = await readValidGenerationSlot(playthroughId, 'B');
    const valid = [existingA, existingB].filter(
      (item): item is ValidatedGenerationSlotEntry => item !== undefined,
    );
    valid.sort((left, right) => compareGenerationRecency(left.record, right.record));
    const highest = valid.at(0);
    if (highest) {
      if (!options.allowSameProgressRewrite && isProgressStale(resolved.turn, resolvedSeq, highest.record.turn, highest.record.commandSequence)) {
        throw new StaleAutosaveError(
          `Refusing stale autosave for ${playthroughId} (turn ${resolved.turn}, seq ${resolvedSeq} < surviving generation turn ${highest.record.turn}, seq ${highest.record.commandSequence}).`,
        );
      }
      targetSlot = oppositeGenerationSlot(highest.record.slot);
      nextGeneration = highest.record.generation + 1;
    } else {
      targetSlot = 'A';
      nextGeneration = 1;
    }
    expectedBaseGeneration = null;
  }

  const generationRecord: AutosaveGenerationRecord = {
    formatVersion: AUTOSAVE_FORMAT_VERSION,
    playthroughId,
    slot: targetSlot,
    generation: nextGeneration,
    turn: resolved.turn,
    commandSequence: resolvedSeq,
    entryId,
    checksum: envelope.checksum,
    writtenAt: meta.lastPlayed,
    meta,
    envelope,
  };

  // Transaction 1: write ONLY the inactive generation slot. Any failure preserves the previous known-good generation.
  const inactiveGenKey = getAutosaveGenKey(playthroughId, targetSlot);
  await dbBatch([{ type: 'put', key: inactiveGenKey, value: generationRecord }]);

  // Read-back validation of the inactive generation envelope before moving the head pointer.
  const writtenRaw = await dbGet<unknown>(inactiveGenKey);
  const validated = validateAutosaveGeneration(writtenRaw, {
    playthroughId,
    slot: targetSlot,
    generation: nextGeneration,
    checksum: envelope.checksum,
    turn: resolved.turn,
    commandSequence: resolvedSeq,
  });
  if (!validated.ok) {
    throw new AutosaveValidationError(
      `Inactive autosave generation ${targetSlot} for ${playthroughId} failed validation before pointer commit: ${validated.reason}`,
    );
  }

  // Compare-and-swap stale-write guard right before committing the head pointer,
  // rejecting completion of stale writes even when turns match.
  const latestRawHead = await dbGet<unknown>(headKey);
  const latestHead = parseAutosaveHead(latestRawHead, playthroughId);
  if (expectedBaseGeneration !== null) {
    const unchanged = expectedWasDeleted
      ? latestHead.kind === 'deleted' && latestHead.tombstone.generation === expectedBaseGeneration
      : latestHead.kind === 'active' && latestHead.pointer.generation === expectedBaseGeneration;
    if (!unchanged) {
      throw new StaleAutosaveError(
        `Refusing stale autosave pointer commit for ${playthroughId}: head advanced concurrently from generation ${expectedBaseGeneration}.`,
      );
    }
  } else if (
    latestHead.kind === 'deleted'
    || (latestHead.kind === 'active' && (
      latestHead.pointer.generation >= nextGeneration
      || isProgressStale(resolved.turn, resolvedSeq, latestHead.pointer.turn, latestHead.pointer.commandSequence)
    ))
  ) {
    throw new StaleAutosaveError(
      `Refusing stale autosave pointer commit for ${playthroughId}: head was updated concurrently before commit.`,
    );
  }

  // Transaction 2 (Commit Point): commit the small head pointer LAST.
  const nextHead = buildHeadPointerFromRecord(generationRecord);
  await dbBatch([{ type: 'put', key: headKey, value: nextHead }]);
  explicitRewindBaseByPlaythrough.delete(playthroughId);
}

async function loadAutosavePayloadFromGenerations(
  entryId: string,
  playthroughId: string,
): Promise<{ readonly kind: 'deleted' } | { readonly kind: 'hit'; readonly payload: GameState } | { readonly kind: 'miss' }> {
  const rawHead = await dbGet<unknown>(getAutosaveHeadKey(playthroughId));
  const parsedHead = parseAutosaveHead(rawHead, playthroughId);
  if (parsedHead.kind === 'deleted') {
    return { kind: 'deleted' };
  }
  if (parsedHead.kind === 'active' && parsedHead.pointer.entryId === entryId) {
    const primarySlot = parsedHead.pointer.activeSlot;
    const primary = await readValidGenerationSlot(playthroughId, primarySlot, {
      generation: parsedHead.pointer.generation,
      checksum: parsedHead.pointer.checksum,
    });
    if (primary) {
      return { kind: 'hit', payload: primary.payload };
    }
    const backupSlot = oppositeGenerationSlot(primarySlot);
    const backup = await readValidGenerationSlot(playthroughId, backupSlot);
    if (backup && backup.record.entryId === entryId) {
      return { kind: 'hit', payload: backup.payload };
    }
    return { kind: 'miss' };
  }

  const genA = await readValidGenerationSlot(playthroughId, 'A');
  if (genA && genA.record.entryId === entryId) {
    await recordExplicitRewindIfOlder(genA.payload);
    return { kind: 'hit', payload: genA.payload };
  }
  const genB = await readValidGenerationSlot(playthroughId, 'B');
  if (genB && genB.record.entryId === entryId) {
    await recordExplicitRewindIfOlder(genB.payload);
    return { kind: 'hit', payload: genB.payload };
  }
  return { kind: 'miss' };
}

async function buildAutosaveDeletionCommitPlan(
  playthroughId: string,
  entryId: string,
  remainingHistory: readonly SaveSlotMeta[],
  keySet: ReadonlySet<string>,
  existingHead: ParsedAutosaveHead,
): Promise<{ readonly ops: DbWriteOp[]; readonly needsDeletedPlaythroughCleanup: boolean }> {
  const headKey = getAutosaveHeadKey(playthroughId);
  const genAKey = getAutosaveGenKey(playthroughId, 'A');
  const genBKey = getAutosaveGenKey(playthroughId, 'B');
  const validA = keySet.has(genAKey) ? await readValidGenerationSlot(playthroughId, 'A') : undefined;
  const validB = keySet.has(genBKey) ? await readValidGenerationSlot(playthroughId, 'B') : undefined;

  const ops: DbWriteOp[] = [];
  if (remainingHistory.length === 0) {
    // Deleting the last autosave of this playthrough: commit a durable tombstone first
    // so a post-delete cleanup failure can NEVER resurrect the deleted playthrough (#2457 M1.3).
    const prevHeadGen = existingHead.kind === 'active'
      ? existingHead.pointer.generation
      : existingHead.kind === 'deleted'
        ? existingHead.tombstone.generation
        : 0;
    const tombstoneGen = Math.max(prevHeadGen, validA?.record.generation ?? 0, validB?.record.generation ?? 0) + 1;
    const tombstone: AutosaveDeletedTombstone = {
      formatVersion: AUTOSAVE_FORMAT_VERSION,
      playthroughId,
      deleted: true,
      generation: tombstoneGen,
      deletedAt: new Date().toISOString(),
    };
    ops.push({ type: 'put', key: headKey, value: tombstone });
    return { ops, needsDeletedPlaythroughCleanup: true };
  }

  const survivingGens = [validA, validB]
    .filter((item): item is ValidatedGenerationSlotEntry =>
      item !== undefined && item.record.entryId !== entryId,
    )
    .filter(item => remainingHistory.some(meta => meta.id === item.record.entryId))
    .sort((left, right) => compareGenerationRecency(left.record, right.record));

  if (validA && validA.record.entryId === entryId) {
    ops.push({ type: 'delete', key: genAKey });
  }
  if (validB && validB.record.entryId === entryId) {
    ops.push({ type: 'delete', key: genBKey });
  }
  const nextGen = survivingGens.at(0);
  if (nextGen) {
    ops.push({ type: 'put', key: headKey, value: buildHeadPointerFromRecord(nextGen.record) });
  } else if (keySet.has(headKey) || keySet.has(genAKey) || keySet.has(genBKey)) {
    ops.push({ type: 'delete', key: headKey });
    ops.push({ type: 'delete', key: genAKey });
    ops.push({ type: 'delete', key: genBKey });
  }
  return { ops, needsDeletedPlaythroughCleanup: false };
}

/**
 * Inspects durable IndexedDB state for `playthroughId` across M1.3 tombstones,
 * active/surviving A/B generations, and history/manual saves so boot emergency
 * capsule promotion enforces matching-playthrough and strict `(turn, commandSequence)`
 * progression (#2458 M1.4).
 */
async function inspectPlaythroughDurableProgressFromStore(
  playthroughId: string,
  metaPrefix: string,
  compareMeta: (a: SaveSlotMeta, b: SaveSlotMeta) => number,
): Promise<
  | { readonly kind: 'deleted' }
  | { readonly kind: 'missing' }
  | { readonly kind: 'present'; readonly turn: number; readonly commandSequence: number }
> {
  const { metas, keySet, headsByPlaythrough } = await inspectPersistedAutosaveIndex(metaPrefix, compareMeta);
  const head = headsByPlaythrough.get(playthroughId);
  if (head?.kind === 'deleted') {
    return { kind: 'deleted' };
  }

  let bestTurn = -1;
  let bestSeq = -1;
  const consider = (turn: number, commandSequence: number): void => {
    if (turn > bestTurn || (turn === bestTurn && commandSequence > bestSeq)) {
      bestTurn = turn;
      bestSeq = commandSequence;
    }
  };

  if (head?.kind === 'active') {
    const resolved = await resolvePlaythroughAutosaveGeneration(playthroughId, keySet, head);
    if (resolved) {
      consider(resolved.primary.record.turn, resolved.primary.record.commandSequence);
    }
  } else {
    const resolved = await resolvePlaythroughAutosaveGeneration(playthroughId, keySet, head ?? { kind: 'missing' });
    if (resolved) {
      consider(resolved.primary.record.turn, resolved.primary.record.commandSequence);
    }
  }

  // Also check persisted history autosaves and manual saves for this playthrough (e.g., pre-M1.3 saves).
  const ptMetas = metas.filter(meta =>
    (meta.gameId ?? parsePlaythroughIdFromAutoSaveEntryId(meta.id)) === playthroughId
    && keySet.has(meta.kind === 'autosave' ? meta.id : `save:${meta.id}`),
  );
  for (const meta of ptMetas) {
    const storageKey = meta.kind === 'autosave' ? meta.id : `save:${meta.id}`;
    const raw = await dbGet<unknown>(storageKey);
    if (raw === undefined) continue;
    const unwrapped = unwrapSaveEnvelope(raw);
    if (!unwrapped.ok) continue;
    const pt = unwrapped.payload.playthroughId ?? unwrapped.payload.gameId;
    if (pt !== playthroughId) continue;
    consider(unwrapped.payload.turn, unwrapped.payload.commandSequence ?? 0);
  }

  if (bestTurn >= 0) {
    return { kind: 'present', turn: bestTurn, commandSequence: bestSeq };
  }
  return { kind: 'missing' };
}

  return {
    clearExplicitRewindBase,
    recordExplicitRewindIfOlder,
    inspectPersistedAutosaveIndex,
    bestEffortCleanupDeletedPlaythrough,
    resolvePlaythroughAutosaveGeneration,
    commitAutosaveGenerationPair,
    loadAutosavePayloadFromGenerations,
    buildAutosaveDeletionCommitPlan,
    inspectPlaythroughDurableProgressFromStore,
  };
}
