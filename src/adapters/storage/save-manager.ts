import { dbGet, dbPut, dbDelete, dbGetAllKeys, dbBatch, type DbWriteOp } from './db';
import type { GameState, SaveSlotMeta } from '@/engine/persistence/save-state-normalization';
import {
  decodeSaveEnvelopeText,
  SaveEnvelopeError,
  unwrapSaveEnvelope,
  wrapSaveEnvelope,
  type SaveEnvelope,
} from '@/engine/persistence/save-envelope';
import { isRecord, isNonNegativeInteger } from '@/kernel/guards';
import { collectGameStateViolations } from '@/engine/state-invariants';
import type { DiagnosticsJournalEntry, SaveEntrySource, SaveEpic, StoredSaveEntry, StoredSaveListing } from '@/application/ports';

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

function isValidSaveMeta(value: unknown): value is SaveSlotMeta {
  return isRecord(value)
    && typeof value.id === 'string' && value.id.length > 0
    && typeof value.name === 'string'
    && Number.isFinite(value.turn);
}

async function listPersistedMetasWithKeys(): Promise<{ metas: SaveSlotMeta[]; keySet: Set<string> }> {
  const allKeys = await dbGetAllKeys();
  const keySet = new Set(allKeys);
  const metaKeys = allKeys.filter(key => key.startsWith(META_PREFIX));
  const metas: SaveSlotMeta[] = [];
  for (const key of metaKeys) {
    const meta = await dbGet<unknown>(key);
    if (isValidSaveMeta(meta)) {
      metas.push(meta);
    }
  }
  return { metas: metas.sort(compareSaveMeta), keySet };
}

async function listPersistedMetas(): Promise<SaveSlotMeta[]> {
  return (await listPersistedMetasWithKeys()).metas;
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
    const raw = localStorage.getItem(LOCALSTORAGE_AUTOSAVE_KEY);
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
    localStorage.setItem(LOCALSTORAGE_AUTOSAVE_KEY, serialized);
  } catch {
    console.warn('[save] localStorage backup failed (quota exceeded?); discarding the older backup so it cannot be mistaken for current (#1880)');
    discardStaleLocalStorageBackup();
  }
}

/** A failed write leaves the previous (older-turn) backup in place; remove it so recovery never restores it as if current. */
function discardStaleLocalStorageBackup(): void {
  try {
    localStorage.removeItem(LOCALSTORAGE_AUTOSAVE_KEY);
  } catch {
    console.warn('[save] stale localStorage backup could not be removed');
  }
}

// Mutating save operations run one at a time. Each is a read-then-write over
// the payload/meta key space (prune lists metas, rename reads a meta), so
// interleaving two of them could prune a pair another is still writing.
// IndexedDB serializes transactions, not these multi-step sequences.
let saveWriteChain: Promise<unknown> = Promise.resolve();
function serializeSaveWrite<T>(task: () => Promise<T>): Promise<T> {
  const run = saveWriteChain.then(task, task);
  saveWriteChain = run.catch(() => undefined);
  return run;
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

async function pruneAutosavesForGame(gameId: string): Promise<void> {
  const metas = (await listPersistedMetas())
    .filter(meta => meta.kind === 'autosave' && meta.gameId === gameId)
    .sort((a, b) => b.turn - a.turn || compareSaveMeta(a, b));

  // One transaction for every stale pair: a failure leaves all of them (never
  // a payload without its meta, or the reverse).
  const ops = metas.slice(5).flatMap(stale => savePairDeleteOps(stale.id, 'autosave'));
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
  const { metas, keySet } = await listPersistedMetasWithKeys();
  const autosaveMetas = metas.filter(meta => meta.kind === 'autosave');
  const valid: SaveSlotMeta[] = [];
  const orphanIds: string[] = [];

  for (const meta of autosaveMetas) {
    if (keySet.has(getSaveStorageKey(meta.id, 'autosave'))) {
      valid.push(meta);
      continue;
    }
    if (pruneInvalid) {
      orphanIds.push(meta.id);
    }
  }

  if (orphanIds.length > 0) {
    if (insideWriteLock) {
      await pruneOrphanAutosaveMetasNow(orphanIds);
    } else {
      await serializeSaveWrite(() => pruneOrphanAutosaveMetasNow(orphanIds));
    }
  }

  return valid.sort((a, b) => b.turn - a.turn || compareSaveMeta(a, b));
}

async function getMostRecentAutosaveMeta(
  pruneInvalid: boolean = true,
  insideWriteLock: boolean = false,
): Promise<SaveSlotMeta | undefined> {
  return (await listLoadableAutosaveMetas(pruneInvalid, insideWriteLock))[0];
}

async function loadMostRecentPersistedAutosaveNow(): Promise<GameState | undefined> {
  const newestMeta = await getMostRecentAutosaveMeta(true, true);
  if (!newestMeta) {
    return undefined;
  }

  const raw = await dbGet<unknown>(getSaveStorageKey(newestMeta.id, 'autosave'));
  if (raw === undefined) return undefined;
  const unwrapped = unwrapSaveEnvelope(raw);
  return unwrapped.ok ? unwrapped.payload : undefined;
}

async function retireLegacyAutosaveIfRealAutosavesExistNow(): Promise<boolean> {
  const { metas, keySet } = await listPersistedMetasWithKeys();
  const hasLoadableRealAutosave = metas.some(
    meta => meta.kind === 'autosave' && keySet.has(getSaveStorageKey(meta.id, 'autosave')),
  );
  if (!hasLoadableRealAutosave || !keySet.has(LEGACY_AUTO_SAVE_KEY)) {
    return false;
  }

  // Only remove the retired legacy IndexedDB key; never wipe localStorage['conquestoria-autosave'],
  // which autoSaveNow() actively maintains as the emergency mirror for the latest autosave.
  await dbDelete(LEGACY_AUTO_SAVE_KEY);
  return true;
}

export function retireLegacyAutosaveIfRealAutosavesExist(): Promise<boolean> {
  return serializeSaveWrite(() => retireLegacyAutosaveIfRealAutosavesExistNow());
}

// --- Invariant journal (#1995) ---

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
export function recordAutosaveInvariantViolations(
  state: GameState,
  recordedAt: number = Date.now(),
): Promise<InvariantJournalEntry | null> {
  return serializeSaveWrite(() => recordAutosaveInvariantViolationsNow(state, recordedAt));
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
export async function readInvariantJournal(): Promise<InvariantJournalEntry[]> {
  const stored = await dbGet<unknown>(INVARIANT_JOURNAL_KEY);
  if (!Array.isArray(stored)) return [];
  return stored
    .map(readInvariantJournalEntry)
    .filter((entry): entry is InvariantJournalEntry => entry !== null)
    .slice(-INVARIANT_JOURNAL_LIMIT);
}

/** Delete every journal entry. Saves are untouched. */
export function clearInvariantJournal(): Promise<void> {
  return serializeSaveWrite(() => dbDelete(INVARIANT_JOURNAL_KEY));
}

// --- Diagnostics journal (#1997) ---

const DIAGNOSTICS_JOURNAL_KEY = 'diagnostics:events';

export async function readDiagnosticsJournal(): Promise<DiagnosticsJournalEntry[]> {
  const stored = await dbGet<unknown>(DIAGNOSTICS_JOURNAL_KEY);
  return Array.isArray(stored) ? (stored as DiagnosticsJournalEntry[]) : [];
}

export function writeDiagnosticsJournal(entries: readonly DiagnosticsJournalEntry[]): Promise<void> {
  const snapshot = [...entries];
  return serializeSaveWrite(() => dbPut(DIAGNOSTICS_JOURNAL_KEY, snapshot));
}

export function clearDiagnosticsJournal(): Promise<void> {
  return serializeSaveWrite(() => dbDelete(DIAGNOSTICS_JOURNAL_KEY));
}

// --- Auto-save ---

/** Writes `state` as this turn's autosave and checks `audited`, the state the game was holding, for invariants. */
export function autoSave(state: GameState, audited: GameState): Promise<void> {
  return serializeSaveWrite(() => autoSaveNow(state, audited));
}

async function autoSaveNow(resolved: GameState, audited: GameState): Promise<void> {
  // playthroughId (not gameId) disambiguates separate playthroughs sharing
  // the same seed -- gameId alone would collide two same-seeded games'
  // autosave slots into one.
  const playthroughId = resolved.playthroughId ?? resolved.gameId!;
  const entryId = `${AUTO_SAVE_PREFIX}${playthroughId}:${resolved.turn}`;
  const meta = buildSaveMeta(entryId, `Autosave Turn ${resolved.turn}`, resolved, 'autosave');

  // Commit point: the pair is durable (or the write rejects) before anything
  // older is touched, so a failed autosave never costs the previous ones or the
  // legacy fallback.
  await dbBatch(savePairPutOps(getSaveStorageKey(entryId, 'autosave'), entryId, wrapSaveEnvelope(resolved), meta));

  // Housekeeping after the commit. The new save is already durable, so a prune
  // or legacy-retirement failure must not report the save itself as failed.
  try {
    await pruneAutosavesForGame(playthroughId);
    await retireLegacyAutosaveIfRealAutosavesExistNow();
  } catch (error) {
    console.warn(`[save] autosave ${entryId} committed but cleanup failed:`, error instanceof Error ? error.message : error);
  }
  // #1995: check the state the game was holding, before save normalization repaired anything, so a problem the
  // normalizer hides is still recorded. This is production's only check (development, tests and e2e also fail the
  // round that broke it). It runs in every build: this module is loaded by Node-side e2e specs, where `import.meta`
  // cannot be read. The save is durable before the check runs, and nothing the check does can fail it.
  try {
    await recordAutosaveInvariantViolationsNow(audited);
  } catch (error) {
    console.warn('[save] autosave invariant check could not be recorded:', error instanceof Error ? error.name : typeof error);
  }
  // Best-effort localStorage mirror, written only after the IndexedDB commit.
  await syncLocalStorageBackup(resolved);
}

export async function loadSaveEntry(source: SaveEntrySource): Promise<StoredSaveEntry | undefined> {
  if (source.kind === 'autosave' && source.id === LEGACY_AUTO_SAVE_KEY) {
    const legacy = await loadLegacyAutoSave();
    return legacy ? { ...legacy, source: { ...source } } : undefined;
  }

  const raw = await dbGet<unknown>(getSaveStorageKey(source.id, source.kind));
  return raw !== undefined
    ? { state: unwrapStoredPayload(raw), source: { ...source }, fromBackup: false }
    : undefined;
}

export async function loadMostRecentAutoSaveEntry(): Promise<StoredSaveEntry | undefined> {
  const newestMeta = await getMostRecentAutosaveMeta();
  if (newestMeta) {
    return await loadSaveEntry({ id: newestMeta.id, kind: 'autosave' }) ?? loadLegacyAutoSaveEntry();
  }
  return loadLegacyAutoSaveEntry();
}

export function rewriteLoadedSaveEntry(
  source: SaveEntrySource,
  state: GameState,
): Promise<void> {
  return serializeSaveWrite(() => rewriteLoadedSaveEntryNow(source, state));
}

// Single-key by design: only the payload changes, the meta describes the same
// entry, so there is no pair to keep consistent.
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
  if (!(await dbGetAllKeys()).includes(storageKey)) {
    throw new Error('Save entry no longer exists.');
  }

  await dbPut(storageKey, envelope);
  if (source.kind === 'autosave') {
    const newestMeta = await getMostRecentAutosaveMeta(true, true);
    if (newestMeta?.id === source.id) {
      await syncLocalStorageBackup(resolved);
    }
  }
}

export async function hasAutoSave(): Promise<boolean> {
  const { metas, keySet } = await listPersistedMetasWithKeys();
  const hasRealAutosave = metas.some(
    meta => meta.kind === 'autosave' && keySet.has(getSaveStorageKey(meta.id, 'autosave')),
  );
  if (hasRealAutosave || keySet.has(LEGACY_AUTO_SAVE_KEY)) {
    return true;
  }
  try {
    const raw = localStorage.getItem(LOCALSTORAGE_AUTOSAVE_KEY);
    if (!raw) return false;
    return decodeSaveEnvelopeText(raw).ok;
  } catch {
    return false;
  }
}

export function deleteAutoSave(): Promise<void> {
  return serializeSaveWrite(async () => {
    const newestMeta = await getMostRecentAutosaveMeta(true, true);
    if (newestMeta) {
      await deleteSaveEntryNow(newestMeta.id, 'autosave');
      return;
    }
    await dbDelete(LEGACY_AUTO_SAVE_KEY);
    await syncLocalStorageBackup(undefined);
  });
}

// --- Settings ---

export function saveSettings(settings: GameState['settings']): Promise<void> {
  return serializeSaveWrite(() => dbPut(SETTINGS_KEY, settings));
}

export async function loadSettings(): Promise<GameState['settings'] | undefined> {
  return dbGet<GameState['settings']>(SETTINGS_KEY);
}

// --- Multi-slot saves ---

export function saveGame(slotId: string, name: string, state: GameState): Promise<void> {
  return serializeSaveWrite(async () => {
    const meta = buildSaveMeta(slotId, name, state, 'manual');
    // Overwriting a slot replaces payload and meta together or not at all.
    await dbBatch(savePairPutOps(getSaveStorageKey(slotId, 'manual'), slotId, wrapSaveEnvelope(state), meta));
  });
}

export async function loadGame(slotId: string): Promise<StoredSaveEntry | undefined> {
  return loadSaveEntry({ id: slotId, kind: isAutoSaveId(slotId) ? 'autosave' : 'manual' });
}

export function deleteSaveEntry(entryId: string, kind: 'manual' | 'autosave'): Promise<void> {
  return serializeSaveWrite(() => deleteSaveEntryNow(entryId, kind));
}

async function deleteSaveEntryNow(entryId: string, kind: 'manual' | 'autosave'): Promise<void> {
  if (kind === 'autosave' && entryId === LEGACY_AUTO_SAVE_KEY) {
    await dbDelete(LEGACY_AUTO_SAVE_KEY);
    await syncLocalStorageBackup(undefined);
    return;
  }

  await dbBatch(savePairDeleteOps(entryId, kind));

  if (kind === 'autosave') {
    await syncLocalStorageBackup(await loadMostRecentPersistedAutosaveNow());
  }
}

export async function deleteGame(slotId: string): Promise<void> {
  await deleteSaveEntry(slotId, 'manual');
}

/**
 * The stored save listing. `legacy` is set when the pre-slot autosave belongs in it too: it has no stored listing row,
 * so the caller repairs its state and passes it to `withLegacyAutoSave`.
 */
export async function listSaves(options: { includeAutoSave?: boolean } = {}): Promise<StoredSaveListing> {
  const { metas, keySet } = await listPersistedMetasWithKeys();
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

/** `saves` with a listing row for the pre-slot autosave holding `state`. */
export function withLegacyAutoSave(saves: readonly SaveSlotMeta[], state: GameState): SaveSlotMeta[] {
  return [
    buildSaveMeta(LEGACY_AUTO_SAVE_KEY, `Autosave Turn ${state.turn}`, state, 'autosave'),
    ...saves,
  ].sort(compareSaveMeta);
}

export function renameSave(slotId: string, newName: string): Promise<void> {
  return serializeSaveWrite(async () => {
    const meta = await dbGet<SaveSlotMeta>(getMetaStorageKey(slotId));
    if (meta) {
      await dbPut(getMetaStorageKey(slotId), { ...meta, name: newName });
    }
  });
}
