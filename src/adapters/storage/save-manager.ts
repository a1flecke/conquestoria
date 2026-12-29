import { dbGet as defaultDbGet, dbPut as defaultDbPut, dbDelete as defaultDbDelete, dbGetAllKeys as defaultDbGetAllKeys, dbBatch as defaultDbBatch, type DbClient, type DbWriteOp } from './db';
import type { GameState, SaveSlotMeta } from '@/engine/persistence/save-state-normalization';
import { decodeSaveEnvelopeText, SaveEnvelopeError, unwrapSaveEnvelope, wrapSaveEnvelope, type SaveEnvelope } from '@/engine/persistence/save-envelope';
import { isRecord, isNonNegativeInteger } from '@/kernel/guards';
import { collectGameStateViolations } from '@/engine/state-invariants';
import type { DiagnosticsJournalEntry, PlaythroughDurableProgress, SaveEntrySource, SaveEpic, StoredSaveEntry, StoredSaveListing } from '@/application/ports';
import { createAutosaveGenerations, getAutosaveGenKey, getAutosaveHeadKey, oppositeGenerationSlot, parseAutosaveHead, parsePlaythroughIdFromAutoSaveEntryId, type ParsedAutosaveHead, type PersistedAutosaveIndex } from './autosave-generations';
import { createEmergencyCapsuleStore, EMERGENCY_AUTOSAVE_KEY, getDefaultLocalStorageOrNull, type EmergencyCapsuleStorage } from './emergency-capsule-store';
export { EMERGENCY_AUTOSAVE_KEY };

// Reads and writes only (#2056). Repairing a state is the caller's job: `src/application/save-repository.ts` runs it before
// every write and after every read, so what arrives here is stored as given and what leaves is exactly what was stored.

const SAVE_PREFIX = 'save:';
const META_PREFIX = 'meta:';
const LEGACY_AUTO_SAVE_KEY = 'autosave';
const AUTO_SAVE_PREFIX = 'autosave:';
const SETTINGS_KEY = 'settings';
const LOCALSTORAGE_AUTOSAVE_KEY = 'conquestoria-autosave';
/**
 * Largest serialized state (in UTF-16 chars) the localStorage mirror will attempt (#1880).
 * Browsers cap localStorage near 5 MB counted as UTF-16 (~2.6M chars; Safari is lower), so a larger
 * write cannot succeed. Measured JSON sizes: new small/medium/large map 0.2/0.5/1.3M chars (stringify
 * under 3 ms); a mid-tech 8-civ large-map campaign 2.9M-4.3M chars (5-8 ms). IndexedDB is the source of truth.
 */
export const LOCALSTORAGE_BACKUP_MAX_CHARS = 2_400_000;

function buildSaveMeta(slotId: string, name: string, state: GameState, kind: 'manual' | 'autosave'): SaveSlotMeta {
  return {
    id: slotId,
    name,
    civType: state.hotSeat ? 'hotseat' : (state.civilizations[state.currentPlayer]?.civType ?? 'generic'),
    turn: state.turn,
    lastPlayed: new Date().toISOString(),
    kind,
    gameMode: state.hotSeat ? 'hotseat' : 'solo',
    playerCount: state.hotSeat?.playerCount,
    playerNames: state.hotSeat?.players.filter(p => p.isHuman).map(p => p.name),
    // playthroughId, not gameId -- SaveSlotMeta.gameId is a save-identity/
    // grouping key (see groupSaveEpics below), not a determinism seed.
    // Falls back to gameId for saves predating the playthroughId field.
    gameId: state.playthroughId ?? state.gameId,
    gameTitle: state.gameTitle,
  };
}

function compareSaveMeta(a: SaveSlotMeta, b: SaveSlotMeta): number {
  const turnDelta = b.turn - a.turn;
  if (turnDelta !== 0) {
    return turnDelta;
  }

  const timeDelta = Date.parse(b.lastPlayed) - Date.parse(a.lastPlayed);
  if (!Number.isNaN(timeDelta) && timeDelta !== 0) {
    return timeDelta;
  }

  return a.name.localeCompare(b.name);
}

export function groupSaveEpics(saves: SaveSlotMeta[]): SaveEpic[] {
  const groups = new Map<string, SaveSlotMeta[]>();
  for (const save of saves) {
    const gameId = save.gameId ?? save.id;
    groups.set(gameId, [...(groups.get(gameId) ?? []), save]);
  }

  return [...groups.entries()]
    .map(([gameId, entries]) => {
      const sorted = [...entries].sort(compareSaveMeta);
      const autosaves = sorted.filter(save => save.kind === 'autosave').slice(0, 5);
      const manualSaves = sorted.filter(save => save.kind !== 'autosave');
      const visibleSaves = [...manualSaves, ...autosaves].sort(compareSaveMeta);
      const latest = visibleSaves.at(0);
      if (!latest) throw new Error(`No visible saves for campaign ${gameId}`);
      const epic: SaveEpic = {
        gameId,
        title: latest.gameTitle ?? latest.name,
        latestTurn: latest.turn,
        latestPlayed: latest.lastPlayed,
        gameMode: latest.gameMode,
        saves: visibleSaves,
      };
      if (latest.playerNames) epic.playerNames = latest.playerNames;
      return epic;
    })
    .sort((left, right) => right.latestTurn - left.latestTurn || Date.parse(right.latestPlayed) - Date.parse(left.latestPlayed));
}

function getSaveStorageKey(id: string, kind: 'manual' | 'autosave'): string {
  return kind === 'autosave' ? id : `${SAVE_PREFIX}${id}`;
}

function getMetaStorageKey(id: string): string {
  return `${META_PREFIX}${id}`;
}

function isAutoSaveId(id: string): boolean {
  return id.startsWith(AUTO_SAVE_PREFIX) || id === LEGACY_AUTO_SAVE_KEY;
}

function resolvePlaythroughId(state: GameState): string {
  const id = state.playthroughId ?? state.gameId;
  if (!id) {
    throw new Error('Cannot persist autosave without playthroughId or gameId.');
  }
  return id;
}

const INVARIANT_JOURNAL_KEY = 'diagnostics:invariants';
/** How many autosave checks with violations the journal keeps; older entries are dropped. */
export const INVARIANT_JOURNAL_LIMIT = 20;

/**
 * One autosave whose state broke an invariant. Privacy by construction: it holds only invariant names (fixed strings
 * from the registry), how many problems each found, the turn and the time. Never problem text, entity ids or anything
 * a player typed, so the journal cannot carry a city, civilization or save name.
 */
export interface InvariantJournalEntry {
  readonly turn: number;
  readonly recordedAt: number;
  readonly violations: readonly { readonly invariant: string; readonly count: number }[];
}

export interface SaveManagerDeps {
  readonly db?: DbClient;
  readonly getLocalStorage?: () => EmergencyCapsuleStorage | null;
}

/** `saves` with a listing row for the pre-slot autosave holding `state`. */
export function withLegacyAutoSave(saves: readonly SaveSlotMeta[], state: GameState): SaveSlotMeta[] {
  return [
    buildSaveMeta(LEGACY_AUTO_SAVE_KEY, `Autosave Turn ${state.turn}`, state, 'autosave'),
    ...saves,
  ].sort(compareSaveMeta);
}

const defaultDb: DbClient = {
  dbGet: key => defaultDbGet(key),
  dbBatch: ops => defaultDbBatch(ops),
  dbPut: (key, value) => defaultDbPut(key, value),
  dbDelete: key => defaultDbDelete(key),
  dbGetAllKeys: () => defaultDbGetAllKeys(),
};

export function createSaveManager(deps: SaveManagerDeps = {}) {
  const { dbGet, dbPut, dbDelete, dbGetAllKeys, dbBatch } = deps.db ?? defaultDb;
  const getLocalStorage = deps.getLocalStorage ?? getDefaultLocalStorageOrNull;
  const {
    clearExplicitRewindBase, recordExplicitRewindIfOlder, inspectPersistedAutosaveIndex,
    bestEffortCleanupDeletedPlaythrough, resolvePlaythroughAutosaveGeneration, commitAutosaveGenerationPair,
    loadAutosavePayloadFromGenerations, buildAutosaveDeletionCommitPlan, inspectPlaythroughDurableProgressFromStore,
  } = createAutosaveGenerations({ dbGet, dbBatch, dbGetAllKeys });
  const emergency = createEmergencyCapsuleStore(getLocalStorage);

// Per-playthrough write serialization (#2457 M1.3): competing writes for the same
// playthrough strictly serialize so A/B generation writes, head-pointer commits,
// deletes, and prunes never interleave, while independent playthroughs (including
// two campaigns sharing one seed) do not block each other.
const playthroughWriteChains = new Map<string, Promise<unknown>>();
let globalWriteChain: Promise<unknown> = Promise.resolve();

function serializePlaythroughWrite<T>(playthroughId: string, task: () => Promise<T>): Promise<T> {
  const prev = playthroughWriteChains.get(playthroughId) ?? Promise.resolve();
  const run = prev.then(task, task);
  const settled = run.then(() => undefined, () => undefined);
  playthroughWriteChains.set(playthroughId, settled);
  void settled.then(() => {
    if (playthroughWriteChains.get(playthroughId) === settled) {
      playthroughWriteChains.delete(playthroughId);
    }
  });
  return run;
}

function serializeGlobalWrite<T>(task: () => Promise<T>): Promise<T> {
  const run = globalWriteChain.then(task, task);
  globalWriteChain = run.catch(() => undefined);
  return run;
}

async function waitForInFlightPlaythroughWrites(): Promise<void> {
  const active = [...playthroughWriteChains.values()];
  if (active.length > 0) {
    await Promise.allSettled(active);
  }
}

function readAutosaveIndex(): Promise<PersistedAutosaveIndex> {
  return inspectPersistedAutosaveIndex(META_PREFIX, compareSaveMeta);
}

function unwrapStoredPayload(raw: unknown): GameState {
  const unwrapped = unwrapSaveEnvelope(raw);
  if (!unwrapped.ok) {
    throw new SaveEnvelopeError(unwrapped.code, unwrapped.message);
  }
  return unwrapped.payload;
}

/** The pre-slot autosave: the IndexedDB key, or else the localStorage mirror (`fromBackup`). */
async function loadLegacyAutoSave(): Promise<Omit<StoredSaveEntry, 'source'> | undefined> {
  const idbRaw = await dbGet<unknown>(LEGACY_AUTO_SAVE_KEY);
  if (idbRaw !== undefined) {
    return { state: unwrapStoredPayload(idbRaw), fromBackup: false };
  }

  try {
    const raw = getLocalStorage()?.getItem(LOCALSTORAGE_AUTOSAVE_KEY);
    if (raw) {
      const decoded = decodeSaveEnvelopeText(raw);
      if (decoded.ok) {
        return { state: decoded.payload, fromBackup: true };
      }
      console.warn(`[save] localStorage fallback rejected (${decoded.code}): ${decoded.message}`);
    }
  } catch {
    console.warn('[save] localStorage fallback parse failed');
  }

  return undefined;
}

async function loadLegacyAutoSaveEntry(): Promise<StoredSaveEntry | undefined> {
  const legacy = await loadLegacyAutoSave();
  return legacy ? { ...legacy, source: { id: LEGACY_AUTO_SAVE_KEY, kind: 'autosave' } } : undefined;
}

async function syncLocalStorageBackup(state: GameState | undefined): Promise<void> {
  if (!state) {
    discardStaleLocalStorageBackup();
    return;
  }
  try {
    const serialized = JSON.stringify(wrapSaveEnvelope(state));
    if (serialized.length > LOCALSTORAGE_BACKUP_MAX_CHARS) {
      // Too big to fit the quota: a multi-MB synchronous setItem would block the main thread only to throw.
      console.warn(`[save] localStorage backup skipped: ${serialized.length} chars exceeds the ${LOCALSTORAGE_BACKUP_MAX_CHARS} cap; discarding the older backup so it cannot be mistaken for current (#1880)`);
      discardStaleLocalStorageBackup();
      return;
    }
    getLocalStorage()?.setItem(LOCALSTORAGE_AUTOSAVE_KEY, serialized);
  } catch {
    console.warn('[save] localStorage backup failed (quota exceeded?); discarding the older backup so it cannot be mistaken for current (#1880)');
    discardStaleLocalStorageBackup();
  }
}

/** A failed write leaves the previous (older-turn) backup in place; remove it so recovery never restores it as if current. */
function discardStaleLocalStorageBackup(): void {
  try {
    getLocalStorage()?.removeItem(LOCALSTORAGE_AUTOSAVE_KEY);
  } catch {
    console.warn('[save] stale localStorage backup could not be removed');
  }
}

/** Payload + meta of one save entry, always written/removed in one transaction. */
function savePairPutOps(storageKey: string, entryId: string, payload: SaveEnvelope<GameState>, meta: SaveSlotMeta): DbWriteOp[] {
  return [
    { type: 'put', key: storageKey, value: payload },
    { type: 'put', key: getMetaStorageKey(entryId), value: meta },
  ];
}

function savePairDeleteOps(entryId: string, kind: 'manual' | 'autosave'): DbWriteOp[] {
  return [
    { type: 'delete', key: getSaveStorageKey(entryId, kind) },
    { type: 'delete', key: getMetaStorageKey(entryId) },
  ];
}

async function resolvePlaythroughAutosaveNow(
  playthroughId: string,
  keySet: ReadonlySet<string>,
  knownHead?: ParsedAutosaveHead,
): Promise<StoredSaveEntry | undefined> {
  const resolved = await resolvePlaythroughAutosaveGeneration(playthroughId, keySet, knownHead);
  if (!resolved) return undefined;
  return {
    state: resolved.primary.payload,
    source: { id: resolved.primary.record.entryId, kind: 'autosave' },
    fromBackup: false,
    ...(resolved.fallback
      ? {
          recoveryFallback: {
            state: resolved.fallback.payload,
            source: { id: resolved.fallback.record.entryId, kind: 'autosave' },
            fromBackup: false,
          },
        }
      : {}),
  };
}

async function pruneAutosavesForGame(gameId: string, protectedEntryId?: string): Promise<void> {
  const { metas } = await readAutosaveIndex();
  const gameMetas = metas
    .filter(meta => meta.kind === 'autosave' && meta.gameId === gameId)
    .sort((a, b) => b.turn - a.turn || compareSaveMeta(a, b));

  // One transaction for every stale pair: a failure leaves all of them (never
  // a payload without its meta, or the reverse). Never prune the active head entry.
  const ops = gameMetas
    .slice(5)
    .filter(stale => stale.id !== protectedEntryId)
    .flatMap(stale => savePairDeleteOps(stale.id, 'autosave'));
  await dbBatch(ops);
}

async function pruneOrphanAutosaveMetasNow(candidateIds: readonly string[]): Promise<void> {
  if (candidateIds.length === 0) return;
  const freshKeys = new Set(await dbGetAllKeys());
  const ops: DbWriteOp[] = [];
  for (const id of candidateIds) {
    const metaKey = getMetaStorageKey(id);
    if (freshKeys.has(metaKey) && !freshKeys.has(getSaveStorageKey(id, 'autosave'))) {
      ops.push({ type: 'delete', key: metaKey });
    }
  }
  await dbBatch(ops);
}

async function listLoadableAutosaveMetas(
  pruneInvalid: boolean = true,
  insideWriteLock: boolean = false,
): Promise<SaveSlotMeta[]> {
  const { metas, keySet, headsByPlaythrough, genSlotsByPlaythrough } = await readAutosaveIndex();
  const deletedPlaythroughs = new Set<string>();
  for (const [ptId, head] of headsByPlaythrough.entries()) {
    if (head.kind === 'deleted') {
      deletedPlaythroughs.add(ptId);
    }
  }

  const byId = new Map<string, SaveSlotMeta>();
  const orphanIds: string[] = [];

  for (const meta of metas) {
    if (meta.kind !== 'autosave') continue;
    const ptId = meta.gameId ?? parsePlaythroughIdFromAutoSaveEntryId(meta.id);
    if (ptId && deletedPlaythroughs.has(ptId)) continue;
    if (keySet.has(getSaveStorageKey(meta.id, 'autosave'))) {
      byId.set(meta.id, meta);
      continue;
    }
    if (pruneInvalid) {
      orphanIds.push(meta.id);
    }
  }

  // Merge active A/B head metadata without reading payloads (#1830): if post-commit
  // history write failed, the committed head's turn is still visible and loadable.
  for (const [ptId, head] of headsByPlaythrough.entries()) {
    if (head.kind === 'active') {
      const hasAnyGen = keySet.has(getAutosaveGenKey(ptId, head.pointer.activeSlot))
        || keySet.has(getAutosaveGenKey(ptId, oppositeGenerationSlot(head.pointer.activeSlot)));
      if (hasAnyGen) {
        byId.set(head.pointer.meta.id, head.pointer.meta);
      }
    } else if (head.kind === 'corrupt' && genSlotsByPlaythrough.has(ptId)) {
      const recovered = await resolvePlaythroughAutosaveNow(ptId, keySet, head);
      if (recovered) {
        const recoveredMeta = buildSaveMeta(recovered.source.id, `Autosave Turn ${recovered.state.turn}`, recovered.state, 'autosave');
        byId.set(recoveredMeta.id, recoveredMeta);
      }
    }
  }

  // Missing head pointer with surviving A/B generation slot(s): recover meta cleanly.
  for (const ptId of genSlotsByPlaythrough.keys()) {
    if (headsByPlaythrough.has(ptId)) continue;
    const recovered = await resolvePlaythroughAutosaveNow(ptId, keySet, { kind: 'missing' });
    if (recovered) {
      const recoveredMeta = buildSaveMeta(recovered.source.id, `Autosave Turn ${recovered.state.turn}`, recovered.state, 'autosave');
      byId.set(recoveredMeta.id, recoveredMeta);
    }
  }

  if (orphanIds.length > 0) {
    if (insideWriteLock) {
      await pruneOrphanAutosaveMetasNow(orphanIds);
    } else {
      await serializeGlobalWrite(() => pruneOrphanAutosaveMetasNow(orphanIds));
    }
  }

  return [...byId.values()].sort((a, b) => b.turn - a.turn || compareSaveMeta(a, b));
}

async function getMostRecentAutosaveMeta(
  pruneInvalid: boolean = true,
  insideWriteLock: boolean = false,
): Promise<SaveSlotMeta | undefined> {
  return (await listLoadableAutosaveMetas(pruneInvalid, insideWriteLock)).at(0);
}

async function loadMostRecentPersistedAutosaveNow(): Promise<GameState | undefined> {
  const entry = await loadMostRecentAutoSaveEntryInternal(true, false);
  return entry?.state;
}

async function retireLegacyAutosaveIfRealAutosavesExistNow(): Promise<boolean> {
  const { metas, keySet, headsByPlaythrough, genSlotsByPlaythrough } = await readAutosaveIndex();
  if (!keySet.has(LEGACY_AUTO_SAVE_KEY)) {
    return false;
  }

  const deletedPlaythroughs = new Set<string>();
  for (const [ptId, head] of headsByPlaythrough.entries()) {
    if (head.kind === 'deleted') deletedPlaythroughs.add(ptId);
  }

  const hasLoadableHistoryAutosave = metas.some(meta => {
    if (meta.kind !== 'autosave') return false;
    const ptId = meta.gameId ?? parsePlaythroughIdFromAutoSaveEntryId(meta.id);
    if (ptId && deletedPlaythroughs.has(ptId)) return false;
    return keySet.has(getSaveStorageKey(meta.id, 'autosave'));
  });
  const hasLoadableGenerationAutosave = [...headsByPlaythrough.entries()].some(([ptId, head]) => {
    if (head.kind !== 'active') return false;
    return keySet.has(getAutosaveGenKey(ptId, head.pointer.activeSlot))
      || keySet.has(getAutosaveGenKey(ptId, oppositeGenerationSlot(head.pointer.activeSlot)));
  }) || [...genSlotsByPlaythrough.keys()].some(ptId => !deletedPlaythroughs.has(ptId));

  if (!hasLoadableHistoryAutosave && !hasLoadableGenerationAutosave) {
    return false;
  }

  // Only remove the retired legacy IndexedDB key; never wipe localStorage['conquestoria-autosave'],
  // which autoSaveNow() actively maintains as the emergency mirror for the latest autosave.
  await dbDelete(LEGACY_AUTO_SAVE_KEY);
  return true;
}

function retireLegacyAutosaveIfRealAutosavesExist(): Promise<boolean> {
  return serializeGlobalWrite(() => retireLegacyAutosaveIfRealAutosavesExistNow());
}

// --- Invariant journal (#1995) ---

async function recordAutosaveInvariantViolationsNow(
  state: GameState,
  recordedAt: number = Date.now(),
): Promise<InvariantJournalEntry | null> {
  const violations = collectGameStateViolations(state);
  if (violations.length === 0) return null;
  const entry: InvariantJournalEntry = {
    turn: state.turn,
    recordedAt,
    violations: violations.map(violation => ({ invariant: violation.invariant, count: violation.problems.length })),
  };
  const summary = entry.violations.map(violation => `${violation.invariant} (${violation.count})`).join(', ');
  console.warn(`[save] autosave for turn ${entry.turn} breaks game-state invariants: ${summary}`);
  const existing = await dbGet<unknown>(INVARIANT_JOURNAL_KEY);
  const journal = Array.isArray(existing) ? existing : [];
  await dbPut(INVARIANT_JOURNAL_KEY, [...journal, entry].slice(-INVARIANT_JOURNAL_LIMIT));
  return entry;
}

/**
 * Check a saved state and append what it breaks to the device-local journal (IndexedDB, never sent anywhere).
 * Returns the entry, or `null` for a consistent state, which writes nothing.
 */
function recordAutosaveInvariantViolations(
  state: GameState,
  recordedAt: number = Date.now(),
): Promise<InvariantJournalEntry | null> {
  return serializeGlobalWrite(() => recordAutosaveInvariantViolationsNow(state, recordedAt));
}

/** An invariant name as the registry spells them (kebab-case); anything else in a stored entry is dropped on read. */
const INVARIANT_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const INVARIANT_NAME_MAX_LENGTH = 64;

/**
 * Rebuild one stored entry from its known fields, or `null` when it is malformed. The journal is device storage that
 * outlives the code that wrote it, so a reader copies only the four documented fields and never passes an unknown
 * field (or a non-name string) through to the screen or to a copied bug report.
 */
function readInvariantJournalEntry(value: unknown): InvariantJournalEntry | null {
  if (!isRecord(value) || !isNonNegativeInteger(value.turn) || !isNonNegativeInteger(value.recordedAt)) return null;
  if (!Array.isArray(value.violations)) return null;
  const violations: { invariant: string; count: number }[] = [];
  for (const violation of value.violations) {
    if (!isRecord(violation)) continue;
    const { invariant, count } = violation;
    if (typeof invariant !== 'string' || invariant.length > INVARIANT_NAME_MAX_LENGTH) continue;
    if (!INVARIANT_NAME_PATTERN.test(invariant) || !isNonNegativeInteger(count)) continue;
    violations.push({ invariant, count });
  }
  if (violations.length === 0) return null;
  return { turn: value.turn, recordedAt: value.recordedAt, violations };
}

/** The device-local invariant journal, oldest first, holding only invariant names, counts, turns and times. */
async function readInvariantJournal(): Promise<InvariantJournalEntry[]> {
  const stored = await dbGet<unknown>(INVARIANT_JOURNAL_KEY);
  if (!Array.isArray(stored)) return [];
  return stored
    .map(readInvariantJournalEntry)
    .filter((entry): entry is InvariantJournalEntry => entry !== null)
    .slice(-INVARIANT_JOURNAL_LIMIT);
}

/** Delete every journal entry. Saves are untouched. */
async function clearInvariantJournal(): Promise<void> {
  await waitForInFlightPlaythroughWrites();
  await serializeGlobalWrite(() => dbDelete(INVARIANT_JOURNAL_KEY));
}

// --- Diagnostics journal (#1997) ---

const DIAGNOSTICS_JOURNAL_KEY = 'diagnostics:events';

async function readDiagnosticsJournal(): Promise<DiagnosticsJournalEntry[]> {
  const stored = await dbGet<unknown>(DIAGNOSTICS_JOURNAL_KEY);
  return Array.isArray(stored) ? (stored as DiagnosticsJournalEntry[]) : [];
}

function writeDiagnosticsJournal(entries: readonly DiagnosticsJournalEntry[]): Promise<void> {
  const snapshot = [...entries];
  return serializeGlobalWrite(() => dbPut(DIAGNOSTICS_JOURNAL_KEY, snapshot));
}

function clearDiagnosticsJournal(): Promise<void> {
  return serializeGlobalWrite(() => dbDelete(DIAGNOSTICS_JOURNAL_KEY));
}

// --- Crash-safe A/B Auto-save (#2457 M1.3) ---

/** Writes `state` as this turn's autosave and checks `audited`, the state the game was holding, for invariants. */
function autoSave(state: GameState, audited: GameState): Promise<void> {
  const playthroughId = resolvePlaythroughId(state);
  return serializePlaythroughWrite(playthroughId, () => autoSaveNow(playthroughId, state, audited));
}

async function autoSaveNow(playthroughId: string, resolved: GameState, audited: GameState): Promise<void> {
  const entryId = `${AUTO_SAVE_PREFIX}${playthroughId}:${resolved.turn}`;
  const meta = buildSaveMeta(entryId, `Autosave Turn ${resolved.turn}`, resolved, 'autosave');
  const envelope = wrapSaveEnvelope(resolved);

  // Crash-safe commit: inactive A/B generation -> read-back validate -> small head pointer last.
  await commitAutosaveGenerationPair(playthroughId, entryId, resolved, meta, envelope);

  // Post-commit housekeeping: history slot, pruning, and legacy retirement.
  // The new autosave is already durable in the A/B head+generation, so cleanup failures
  // are logged and kept strictly separate from commit failures.
  try {
    await dbBatch(savePairPutOps(getSaveStorageKey(entryId, 'autosave'), entryId, envelope, meta));
    await pruneAutosavesForGame(playthroughId, entryId);
    await retireLegacyAutosaveIfRealAutosavesExistNow();
  } catch (error) {
    console.warn(`[save] autosave ${entryId} committed but cleanup failed:`, error instanceof Error ? error.message : error);
  }

  // #1995: check the state the game was holding, before save normalization repaired anything, so a problem the
  // normalizer hides is still recorded. The save is durable before the check runs, and nothing the check does can fail it.
  try {
    await serializeGlobalWrite(() => recordAutosaveInvariantViolationsNow(audited));
  } catch (error) {
    console.warn('[save] autosave invariant check could not be recorded:', error instanceof Error ? error.name : typeof error);
  }
  // Best-effort localStorage mirror, written only after the IndexedDB commit.
  await syncLocalStorageBackup(resolved);
}

async function loadSaveEntry(source: SaveEntrySource): Promise<StoredSaveEntry | undefined> {
  if (source.kind === 'autosave' && source.id === LEGACY_AUTO_SAVE_KEY) {
    const legacy = await loadLegacyAutoSave();
    return legacy ? { ...legacy, source: { ...source } } : undefined;
  }

  if (source.kind === 'autosave') {
    const playthroughId = parsePlaythroughIdFromAutoSaveEntryId(source.id);
    if (playthroughId) {
      const fromGens = await loadAutosavePayloadFromGenerations(source.id, playthroughId);
      if (fromGens.kind === 'deleted') return undefined;
      if (fromGens.kind === 'hit') {
        return { state: fromGens.payload, source: { ...source }, fromBackup: false };
      }
    }
  }

  const raw = await dbGet<unknown>(getSaveStorageKey(source.id, source.kind));
  if (raw === undefined) return undefined;
  const payload = unwrapStoredPayload(raw);
  await recordExplicitRewindIfOlder(payload);
  return { state: payload, source: { ...source }, fromBackup: false };
}

async function loadMostRecentAutoSaveEntryInternal(
  insideWriteLock: boolean,
  includeLegacyFallback: boolean = true,
): Promise<StoredSaveEntry | undefined> {
  const { metas, keySet, headsByPlaythrough, genSlotsByPlaythrough } = await readAutosaveIndex();

  const deletedPlaythroughs = new Set<string>();
  for (const [ptId, head] of headsByPlaythrough.entries()) {
    if (head.kind === 'deleted') {
      deletedPlaythroughs.add(ptId);
      await bestEffortCleanupDeletedPlaythrough(ptId);
    }
  }

  type BootCandidate =
    | { readonly kind: 'generational'; readonly playthroughId: string; readonly meta: SaveSlotMeta; readonly head: ParsedAutosaveHead }
    | { readonly kind: 'recovered-gen'; readonly playthroughId: string; readonly entry: StoredSaveEntry; readonly meta: SaveSlotMeta }
    | { readonly kind: 'history'; readonly meta: SaveSlotMeta };

  const candidates: BootCandidate[] = [];
  const handledPlaythroughs = new Set<string>(deletedPlaythroughs);

  for (const [ptId, head] of headsByPlaythrough.entries()) {
    if (head.kind === 'active') {
      handledPlaythroughs.add(ptId);
      candidates.push({ kind: 'generational', playthroughId: ptId, meta: head.pointer.meta, head });
    } else if (head.kind === 'corrupt' && genSlotsByPlaythrough.has(ptId)) {
      handledPlaythroughs.add(ptId);
      const recovered = await resolvePlaythroughAutosaveNow(ptId, keySet, head);
      if (recovered) {
        const meta = buildSaveMeta(recovered.source.id, `Autosave Turn ${recovered.state.turn}`, recovered.state, 'autosave');
        candidates.push({ kind: 'recovered-gen', playthroughId: ptId, entry: recovered, meta });
      }
    }
  }

  for (const ptId of genSlotsByPlaythrough.keys()) {
    if (handledPlaythroughs.has(ptId)) continue;
    handledPlaythroughs.add(ptId);
    const recovered = await resolvePlaythroughAutosaveNow(ptId, keySet, { kind: 'missing' });
    if (recovered) {
      const meta = buildSaveMeta(recovered.source.id, `Autosave Turn ${recovered.state.turn}`, recovered.state, 'autosave');
      candidates.push({ kind: 'recovered-gen', playthroughId: ptId, entry: recovered, meta });
    }
  }

  const orphanIds: string[] = [];
  for (const meta of metas) {
    if (meta.kind !== 'autosave') continue;
    const ptId = meta.gameId ?? parsePlaythroughIdFromAutoSaveEntryId(meta.id);
    if (ptId && deletedPlaythroughs.has(ptId)) continue;
    if (!keySet.has(getSaveStorageKey(meta.id, 'autosave'))) {
      orphanIds.push(meta.id);
      continue;
    }
    if (ptId && handledPlaythroughs.has(ptId)) continue;
    candidates.push({ kind: 'history', meta });
  }

  if (orphanIds.length > 0) {
    if (insideWriteLock) {
      await pruneOrphanAutosaveMetasNow(orphanIds);
    } else {
      await serializeGlobalWrite(() => pruneOrphanAutosaveMetasNow(orphanIds));
    }
  }

  candidates.sort((left, right) => compareSaveMeta(left.meta, right.meta));

  for (const candidate of candidates) {
    if (candidate.kind === 'recovered-gen') {
      return candidate.entry;
    }
    if (candidate.kind === 'generational') {
      const resolved = await resolvePlaythroughAutosaveNow(candidate.playthroughId, keySet, candidate.head);
      if (resolved) return resolved;
      // If both A/B slots failed validation, fall back to any intact history entry for this playthrough.
      const ptHistory = metas
        .filter(meta => meta.kind === 'autosave' && (meta.gameId ?? parsePlaythroughIdFromAutoSaveEntryId(meta.id)) === candidate.playthroughId)
        .filter(meta => keySet.has(getSaveStorageKey(meta.id, 'autosave')))
        .sort(compareSaveMeta);
      for (const histMeta of ptHistory) {
        const raw = await dbGet<unknown>(getSaveStorageKey(histMeta.id, 'autosave'));
        if (raw === undefined) continue;
        const unwrapped = unwrapSaveEnvelope(raw);
        if (unwrapped.ok) {
          return { state: unwrapped.payload, source: { id: histMeta.id, kind: 'autosave' }, fromBackup: false };
        }
      }
      continue;
    }
    const raw = await dbGet<unknown>(getSaveStorageKey(candidate.meta.id, 'autosave'));
    if (raw === undefined) continue;
    return {
      state: unwrapStoredPayload(raw),
      source: { id: candidate.meta.id, kind: 'autosave' },
      fromBackup: false,
    };
  }

  return includeLegacyFallback ? loadLegacyAutoSaveEntry() : undefined;
}

async function loadMostRecentAutoSaveEntry(): Promise<StoredSaveEntry | undefined> {
  return loadMostRecentAutoSaveEntryInternal(false);
}

function rewriteLoadedSaveEntry(
  source: SaveEntrySource,
  state: GameState,
): Promise<void> {
  if (source.kind === 'autosave' && source.id !== LEGACY_AUTO_SAVE_KEY) {
    const playthroughId = parsePlaythroughIdFromAutoSaveEntryId(source.id) ?? state.playthroughId ?? state.gameId;
    if (playthroughId) {
      return serializePlaythroughWrite(playthroughId, () => rewriteLoadedSaveEntryNow(source, state));
    }
  }
  return serializeGlobalWrite(() => rewriteLoadedSaveEntryNow(source, state));
}

async function rewriteLoadedSaveEntryNow(
  source: SaveEntrySource,
  state: GameState,
): Promise<void> {
  const resolved = state;
  const envelope = wrapSaveEnvelope(resolved);

  if (source.kind === 'autosave' && source.id === LEGACY_AUTO_SAVE_KEY) {
    await dbPut(LEGACY_AUTO_SAVE_KEY, envelope);
    await syncLocalStorageBackup(resolved);
    return;
  }

  const storageKey = getSaveStorageKey(source.id, source.kind);
  const allKeys = await dbGetAllKeys();
  const keySet = new Set(allKeys);

  if (source.kind === 'autosave') {
    const playthroughId = parsePlaythroughIdFromAutoSaveEntryId(source.id) ?? resolved.playthroughId ?? resolved.gameId;
    const rawHead = playthroughId ? await dbGet<unknown>(getAutosaveHeadKey(playthroughId)) : undefined;
    const parsedHead = playthroughId ? parseAutosaveHead(rawHead, playthroughId) : { kind: 'missing' as const };
    const matchesActiveHead = parsedHead.kind === 'active' && parsedHead.pointer.entryId === source.id;

    if (!keySet.has(storageKey) && !matchesActiveHead) {
      throw new Error('Save entry no longer exists.');
    }

    if (playthroughId && matchesActiveHead) {
      const existingMeta = parsedHead.pointer.meta;
      const updatedMeta: SaveSlotMeta = {
        ...existingMeta,
        turn: resolved.turn,
      };
      await commitAutosaveGenerationPair(playthroughId, source.id, resolved, updatedMeta, envelope, {
        allowSameProgressRewrite: true,
      });
    }

    if (keySet.has(storageKey)) {
      await dbPut(storageKey, envelope);
    }

    const newestMeta = await getMostRecentAutosaveMeta(true, true);
    if (newestMeta?.id === source.id) {
      await syncLocalStorageBackup(resolved);
    }
    return;
  }

  if (!keySet.has(storageKey)) {
    throw new Error('Save entry no longer exists.');
  }

  await dbPut(storageKey, envelope);
}

async function hasAutoSave(): Promise<boolean> {
  const { metas, keySet, headsByPlaythrough, genSlotsByPlaythrough } = await readAutosaveIndex();
  const deletedPlaythroughs = new Set<string>();
  for (const [ptId, head] of headsByPlaythrough.entries()) {
    if (head.kind === 'deleted') deletedPlaythroughs.add(ptId);
  }

  const hasActiveHead = [...headsByPlaythrough.entries()].some(([ptId, head]) => {
    if (head.kind !== 'active') return false;
    return keySet.has(getAutosaveGenKey(ptId, head.pointer.activeSlot))
      || keySet.has(getAutosaveGenKey(ptId, oppositeGenerationSlot(head.pointer.activeSlot)));
  });
  if (hasActiveHead) return true;

  const hasUnmarkedGen = [...genSlotsByPlaythrough.keys()].some(ptId => !deletedPlaythroughs.has(ptId));
  if (hasUnmarkedGen) return true;

  const hasRealAutosave = metas.some(meta => {
    if (meta.kind !== 'autosave') return false;
    const ptId = meta.gameId ?? parsePlaythroughIdFromAutoSaveEntryId(meta.id);
    if (ptId && deletedPlaythroughs.has(ptId)) return false;
    return keySet.has(getSaveStorageKey(meta.id, 'autosave'));
  });
  if (hasRealAutosave || keySet.has(LEGACY_AUTO_SAVE_KEY)) {
    return true;
  }
  try {
    const raw = getLocalStorage()?.getItem(LOCALSTORAGE_AUTOSAVE_KEY);
    if (!raw) return false;
    return decodeSaveEnvelopeText(raw).ok;
  } catch {
    return false;
  }
}

// --- Settings ---

function saveSettings(settings: GameState['settings']): Promise<void> {
  return serializeGlobalWrite(() => dbPut(SETTINGS_KEY, settings));
}

async function loadSettings(): Promise<GameState['settings'] | undefined> {
  return dbGet<GameState['settings']>(SETTINGS_KEY);
}

// --- Multi-slot saves ---

function saveGame(slotId: string, name: string, state: GameState): Promise<void> {
  const playthroughId = state.playthroughId ?? state.gameId ?? `manual:${slotId}`;
  return serializePlaythroughWrite(playthroughId, async () => {
    const meta = buildSaveMeta(slotId, name, state, 'manual');
    // Overwriting a slot replaces payload and meta together or not at all.
    await dbBatch(savePairPutOps(getSaveStorageKey(slotId, 'manual'), slotId, wrapSaveEnvelope(state), meta));
  });
}

async function loadGame(slotId: string): Promise<StoredSaveEntry | undefined> {
  return loadSaveEntry({ id: slotId, kind: isAutoSaveId(slotId) ? 'autosave' : 'manual' });
}

function deleteSaveEntry(entryId: string, kind: 'manual' | 'autosave'): Promise<void> {
  if (kind === 'autosave' && entryId !== LEGACY_AUTO_SAVE_KEY) {
    const playthroughId = parsePlaythroughIdFromAutoSaveEntryId(entryId);
    if (playthroughId) {
      return serializePlaythroughWrite(playthroughId, () => deleteSaveEntryNow(entryId, kind));
    }
  }
  return serializeGlobalWrite(() => deleteSaveEntryNow(entryId, kind));
}

async function deleteSaveEntryNow(entryId: string, kind: 'manual' | 'autosave'): Promise<void> {
  if (kind === 'autosave' && entryId === LEGACY_AUTO_SAVE_KEY) {
    await dbDelete(LEGACY_AUTO_SAVE_KEY);
    await syncLocalStorageBackup(undefined);
    return;
  }

  if (kind === 'manual') {
    await dbBatch(savePairDeleteOps(entryId, 'manual'));
    return;
  }

  const playthroughId = parsePlaythroughIdFromAutoSaveEntryId(entryId);
  if (!playthroughId) {
    await dbBatch(savePairDeleteOps(entryId, 'autosave'));
    await syncLocalStorageBackup(await loadMostRecentPersistedAutosaveNow());
    return;
  }

  const { metas, keySet, headsByPlaythrough } = await readAutosaveIndex();
  const remainingHistory = metas
    .filter(meta =>
      meta.kind === 'autosave'
      && meta.id !== entryId
      && (meta.gameId ?? parsePlaythroughIdFromAutoSaveEntryId(meta.id)) === playthroughId
      && keySet.has(getSaveStorageKey(meta.id, 'autosave')),
    )
    .sort(compareSaveMeta);

  const existingHead = headsByPlaythrough.get(playthroughId) ?? { kind: 'missing' as const };
  const deletionPlan = await buildAutosaveDeletionCommitPlan(
    playthroughId,
    entryId,
    remainingHistory,
    keySet,
    existingHead,
  );
  const commitOps: DbWriteOp[] = [...savePairDeleteOps(entryId, 'autosave'), ...deletionPlan.ops];

  await dbBatch(commitOps);
  clearExplicitRewindBase(playthroughId);

  if (deletionPlan.needsDeletedPlaythroughCleanup) {
    await bestEffortCleanupDeletedPlaythrough(playthroughId);
  }

  try {
    await syncLocalStorageBackup(await loadMostRecentPersistedAutosaveNow());
  } catch (error) {
    console.warn('[save] localStorage mirror refresh after delete failed:', error instanceof Error ? error.message : error);
  }
}

/**
 * The stored save listing. `legacy` is set when the pre-slot autosave belongs in it too: it has no stored listing row,
 * so the caller repairs its state and passes it to `withLegacyAutoSave`.
 */
async function listSaves(options: { includeAutoSave?: boolean } = {}): Promise<StoredSaveListing> {
  const { metas, keySet } = await readAutosaveIndex();
  const visibleManualSaves = metas.filter(
    meta => meta.kind !== 'autosave' && keySet.has(getSaveStorageKey(meta.id, 'manual')),
  );

  if (!options.includeAutoSave) {
    return { saves: visibleManualSaves };
  }

  const loadableAutosaves = await listLoadableAutosaveMetas();
  if (loadableAutosaves.length > 0) {
    await retireLegacyAutosaveIfRealAutosavesExist();
    return { saves: [...loadableAutosaves, ...visibleManualSaves].sort(compareSaveMeta) };
  }

  try {
    const legacy = await loadLegacyAutoSaveEntry();
    return legacy ? { saves: visibleManualSaves, legacy } : { saves: visibleManualSaves };
  } catch (error) {
    // #2455 (M1.1): a corrupt legacy autosave must not break listing valid manual slots.
    console.warn('[save] skipping corrupt legacy autosave while listing saves:', error instanceof Error ? error.message : error);
    return { saves: visibleManualSaves };
  }
}

function renameSave(slotId: string, newName: string): Promise<void> {
  return serializeGlobalWrite(async () => {
    const meta = await dbGet<SaveSlotMeta>(getMetaStorageKey(slotId));
    if (meta) {
      await dbPut(getMetaStorageKey(slotId), { ...meta, name: newName });
    }
  });
}

function inspectPlaythroughDurableProgress(playthroughId: string): Promise<PlaythroughDurableProgress> {
  return inspectPlaythroughDurableProgressFromStore(playthroughId, META_PREFIX, compareSaveMeta);
}

  return {
    autoSave, clearDiagnosticsJournal, clearInvariantJournal, deleteSaveEntry,
    hasAutoSave, inspectPlaythroughDurableProgress, listSaves, loadGame, loadMostRecentAutoSaveEntry, loadSaveEntry,
    loadSettings, readDiagnosticsJournal, readInvariantJournal, recordAutosaveInvariantViolations, renameSave,
    retireLegacyAutosaveIfRealAutosavesExist, rewriteLoadedSaveEntry, saveGame, saveSettings, writeDiagnosticsJournal,
    ...emergency,
  };
}

const defaultSaveManager = createSaveManager();

export const {
  autoSave, clearDiagnosticsJournal, clearEmergencyCapsuleTextSync, clearInvariantJournal,
  consumeEmergencyRecoveryNotice, deleteSaveEntry, hasAutoSave,
  inspectPlaythroughDurableProgress, listSaves, loadGame, loadMostRecentAutoSaveEntry, loadSaveEntry,
  loadSettings, readDiagnosticsJournal, readEmergencyCapsuleTextSync, readInvariantJournal,
  recordAutosaveInvariantViolations, recordEmergencyRecoveryNotice,
  retireLegacyAutosaveIfRealAutosavesExist, rewriteLoadedSaveEntry, saveGame, saveSettings,
  writeDiagnosticsJournal, writeEmergencyCapsuleTextSync,
} = defaultSaveManager;
