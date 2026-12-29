import type { WorkingState } from '@/core/working-state';
import type { GameState } from '@/core/types';
import type {
  AdvisorType,
  CouncilCallbackTone,
  CouncilMemoryEntry,
  CouncilMemoryKind,
  CouncilMemoryLedger,
  CouncilMemoryOutcome,
  CouncilMemoryState,
  CouncilMemorySubjects,
} from '@/core/types/council';
import { getLegendaryWonderDefinition } from '@/domain/production';
import { formatCityReference } from '@/domain/civs';
import { getVisibility } from '@/domain/visibility';

const CALLBACK_SPACING_TURNS = 10;
const IGNORED_AFTER_TURNS = 15;
const CALLBACKS_PER_ERA = 2;

const ADVISOR_LABELS: Record<AdvisorType, string> = {
  builder: 'Builder',
  explorer: 'Explorer',
  chancellor: 'Chancellor',
  warchief: 'Warchief',
  treasurer: 'Treasurer',
  scholar: 'Scholar',
  spymaster: 'Spymaster',
  artisan: 'Artisan',
};

/** `civId`'s ledger with the era rollover applied. Never writes `state`: a new ledger when anything changed. */
function currentLedger(state: GameState, civId: string): CouncilMemoryLedger {
  const existing = state.councilMemory?.[civId];
  if (!existing) return { entries: [], eraCallbackCount: 0, callbackEra: state.era };
  if (existing.callbackEra === state.era) return existing;
  return { ...existing, callbackEra: state.era, eraCallbackCount: 0 };
}

/**
 * Replaces `civId`'s ledger on a state the caller owns. Only the top-level `councilMemory` field is
 * replaced; the memory it held is never written, so a shallow copy of a published state is safe (#1976).
 */
function storeLedger(state: WorkingState, civId: string, ledger: CouncilMemoryLedger): CouncilMemoryState {
  const memory: CouncilMemoryState = { ...state.councilMemory, [civId]: ledger };
  state.councilMemory = memory;
  return memory;
}

function getViewerVisibility(state: GameState, viewerId: string, cityId: string): 'visible' | 'fog' | 'unexplored' {
  const city = state.cities[cityId];
  if (!city) return 'unexplored';
  if (city.owner === viewerId) return 'visible';
  const civ = state.civilizations[viewerId];
  return civ ? getVisibility(civ.visibility, city.position) : 'unexplored';
}

function knowsCivilization(state: GameState, viewerId: string, civId: string | undefined): boolean {
  if (!civId) return false;
  if (civId === viewerId) return true;
  return state.civilizations[viewerId]?.knownCivilizations?.includes(civId) ?? false;
}

function getOwnerName(state: GameState, viewerId: string, cityId: string): string | undefined {
  const city = state.cities[cityId];
  if (!city) return undefined;
  if (!knowsCivilization(state, viewerId, city.owner)) return undefined;
  return state.civilizations[city.owner]?.name;
}

function getDuplicateCount(state: GameState, cityId: string): number {
  const city = state.cities[cityId];
  if (!city) return 0;
  return Object.values(state.cities).filter(candidate => candidate.name === city.name).length;
}

function formatCityLabel(state: GameState, viewerId: string, cityId: string | undefined): string {
  if (!cityId) return 'an unknown city';
  const city = state.cities[cityId];
  if (!city) return 'a lost city';
  if (getViewerVisibility(state, viewerId, cityId) === 'unexplored' && city.owner !== viewerId) {
    return 'an undiscovered foreign city';
  }
  return formatCityReference(city.name, {
    ownerName: getOwnerName(state, viewerId, cityId),
    duplicateCount: getDuplicateCount(state, cityId),
  });
}

function formatCivLabel(state: GameState, viewerId: string, civId: string | undefined): string {
  if (!civId) return 'a foreign civilization';
  if (!knowsCivilization(state, viewerId, civId)) return 'a foreign civilization';
  return state.civilizations[civId]?.name ?? 'a foreign civilization';
}

const REGION_ORDINALS = [
  'first', 'second', 'third', 'fourth', 'fifth',
  'sixth', 'seventh', 'eighth', 'ninth', 'tenth',
] as const;

/**
 * Turn a landmass key into advisor prose. `regionKey` is an internal,
 * zero-indexed id (`continent-0`, `island-2`, from `landmasses.commands.ts`), and
 * the old implementation just swapped the dash for a space — so the council
 * literally said "urged expansion toward continent 0" to the player.
 *
 * That has always been reachable (any reloaded save had region keys), but
 * #1004 made procedural maps carry them from turn 1 instead of only after a
 * reload, which turns a rarely-seen wart into the normal wording. Advisor text
 * is player-facing prose read by kids, so it says "the first continent", not a
 * zero-indexed key. Presentation only — the key itself is unchanged and no
 * gameplay reads this string.
 */
function formatRegionLabel(regionKey: string | undefined): string {
  if (!regionKey) return 'the frontier';
  const match = /^(continent|island)-(\d+)$/.exec(regionKey);
  if (!match) return regionKey.replace(/-/g, ' ');
  const kind = match[1];
  const index = Number(match[2]);
  const ordinal = REGION_ORDINALS[index];
  return ordinal ? `the ${ordinal} ${kind}` : `${kind} ${index + 1}`;
}

function getCallbackTone(entry: CouncilMemoryEntry): CouncilCallbackTone {
  if (entry.outcome === 'succeeded' && entry.previousOutcome === 'followed') {
    return 'smug';
  }
  if (entry.outcome === 'failed' && entry.previousOutcome === 'ignored') {
    return 'resentful';
  }
  return 'reflective';
}

function isCallbackEligible(state: GameState, civId: string, entry: CouncilMemoryEntry): boolean {
  if (entry.outcome === 'obsolete') return false;
  if (entry.lastCallbackTurn !== undefined
      && Number.isFinite(entry.lastCallbackTurn)
      && Number.isFinite(state.turn)
      && state.turn - entry.lastCallbackTurn < CALLBACK_SPACING_TURNS) {
    return false;
  }
  if (entry.subjects.cityId) {
    const city = state.cities[entry.subjects.cityId];
    if (city && city.owner !== civId) {
      return false;
    }
  }
  return true;
}

function getEntryPriority(entry: CouncilMemoryEntry): number {
  switch (entry.outcome) {
    case 'succeeded':
    case 'failed':
      return 3;
    case 'followed':
    case 'ignored':
      return 2;
    case 'pending':
    case undefined:
      return 1;
    case 'obsolete':
    default:
      return 0;
  }
}

export function rememberCouncilDecision(
  state: WorkingState,
  civId: string,
  entry: {
    key: string;
    advisor: AdvisorType;
    kind: CouncilMemoryKind;
    turn: number;
    subjects: CouncilMemorySubjects;
  },
): CouncilMemoryState {
  const ledger = currentLedger(state, civId);
  const nextEntry: CouncilMemoryEntry = {
    ...entry,
    outcome: 'pending',
  };
  const existing = ledger.entries.find(candidate => candidate.key === entry.key);
  const entries = existing
    ? ledger.entries.map(candidate => (candidate === existing ? { ...candidate, ...nextEntry } : candidate))
    : [nextEntry, ...ledger.entries];
  return storeLedger(state, civId, { ...ledger, entries });
}

export function recordCouncilDisagreement(
  state: WorkingState,
  civId: string,
  disagreement: {
    key: string;
    turn: number;
    subjects: CouncilMemorySubjects;
    advisorFor: AdvisorType;
    advisorAgainst: AdvisorType;
    forAction: string;
    againstAction: string;
  },
): CouncilMemoryState {
  return rememberCouncilDecision(state, civId, {
    key: disagreement.key,
    advisor: disagreement.advisorFor,
    kind: 'advisor-disagreement',
    turn: disagreement.turn,
    subjects: {
      ...disagreement.subjects,
      advisorFor: disagreement.advisorFor,
      advisorAgainst: disagreement.advisorAgainst,
      forAction: disagreement.forAction,
      againstAction: disagreement.againstAction,
    },
  });
}

export function recordCouncilOutcome(
  state: WorkingState,
  civId: string,
  key: string,
  outcome: CouncilMemoryOutcome,
): CouncilMemoryState {
  const ledger = currentLedger(state, civId);
  return storeLedger(state, civId, {
    ...ledger,
    entries: ledger.entries.map(entry => (entry.key === key ? withOutcome(entry, outcome) : entry)),
  });
}

function withOutcome(entry: CouncilMemoryEntry, outcome: CouncilMemoryOutcome): CouncilMemoryEntry {
  return { ...entry, previousOutcome: entry.outcome ?? 'pending', outcome };
}

function ageLedger(ledger: CouncilMemoryLedger, turn: number): CouncilMemoryLedger {
  return {
    ...ledger,
    entries: ledger.entries.map(entry => (
      (entry.outcome ?? 'pending') === 'pending' && turn - entry.turn >= IGNORED_AFTER_TURNS
        ? withOutcome(entry, 'ignored')
        : entry
    )),
  };
}

function evictLedger(ledger: CouncilMemoryLedger, state: GameState, civId: string): CouncilMemoryLedger {
  return {
    ...ledger,
    entries: ledger.entries.map(entry => {
      const cityId = entry.subjects.cityId;
      const city = cityId ? state.cities[cityId] : undefined;
      return city && city.owner !== civId ? withOutcome(entry, 'obsolete') : entry;
    }),
  };
}

/**
 * A private copy of `civId`'s ledger as of now: era rollover, ageing and eviction applied. Never
 * writes `state` (#1996): the callback query runs on the published state, which is frozen in
 * development and tests, and `markCouncilCallbackDelivered` persists the projection.
 */
function projectLedger(state: GameState, civId: string): CouncilMemoryLedger {
  return evictLedger(ageLedger(currentLedger(state, civId), state.turn), state, civId);
}

/** In place, on a state the caller owns. */
export function ageCouncilMemoryOutcomes(state: WorkingState, civId: string): CouncilMemoryState {
  return storeLedger(state, civId, ageLedger(currentLedger(state, civId), state.turn));
}

/** In place, on a state the caller owns. */
export function evictObsoleteCouncilMemory(state: WorkingState, civId: string): CouncilMemoryState {
  return storeLedger(state, civId, evictLedger(currentLedger(state, civId), state, civId));
}

export function formatCouncilMemoryEntry(entry: CouncilMemoryEntry, state: GameState, viewerId: string): string {
  const cityLabel = formatCityLabel(state, viewerId, entry.subjects.cityId);
  const civLabel = formatCivLabel(state, viewerId, entry.subjects.civId);
  switch (entry.kind) {
    case 'watch-rival-city':
      return `${ADVISOR_LABELS[entry.advisor]} marked ${cityLabel} in ${civLabel} for closer scrutiny.`;
    case 'wonder-plan': {
      const wonderName = getLegendaryWonderDefinition(entry.subjects.wonderId ?? '')?.name ?? 'that wonder';
      return `${ADVISOR_LABELS[entry.advisor]} urged the council to pursue ${wonderName}${entry.subjects.cityId ? ` through ${cityLabel}` : ''}.`;
    }
    case 'city-development':
      return `${ADVISOR_LABELS[entry.advisor]} pressed for investment in ${cityLabel}.`;
    case 'advisor-disagreement':
      return `${ADVISOR_LABELS[entry.subjects.advisorFor ?? entry.advisor]} wanted ${entry.subjects.forAction ?? 'one course'}, but ${ADVISOR_LABELS[entry.subjects.advisorAgainst ?? entry.advisor]} argued for ${entry.subjects.againstAction ?? 'another'}${entry.subjects.civId ? ` regarding ${civLabel}` : ''}.`;
    case 'frontier-expansion':
    default:
      return `${ADVISOR_LABELS[entry.advisor]} urged expansion toward ${formatRegionLabel(entry.subjects.regionKey)}${entry.subjects.cityId ? ` from ${cityLabel}` : ''}.`;
  }
}

export function getNextCouncilCallback(
  state: GameState,
  civId: string,
): { key: string; advisor: AdvisorType; message: string; tone: CouncilCallbackTone } | null {
  if (state.civilizations[civId]?.isEliminated) {
    return null;
  }
  // A read: it must not write the (published, frozen) state it is given (#1996).
  const ledger = projectLedger(state, civId);
  if (ledger.eraCallbackCount >= CALLBACKS_PER_ERA) {
    return null;
  }
  const entry = [...ledger.entries]
    .filter(candidate => isCallbackEligible(state, civId, candidate))
    .sort((left, right) =>
      getEntryPriority(right) - getEntryPriority(left)
      || (Number.isFinite(right.turn) ? right.turn : -Infinity) - (Number.isFinite(left.turn) ? left.turn : -Infinity)
      || left.key.localeCompare(right.key))[0];
  if (!entry) {
    return null;
  }
  const tone = getCallbackTone(entry);
  const summary = formatCouncilMemoryEntry(entry, state, civId);
  const message = tone === 'smug'
    ? `${summary} The ${entry.advisor} clearly thinks the council was right.`
    : tone === 'resentful'
      ? `${summary} The ${entry.advisor} has not stopped brooding about being ignored.`
      : `${summary} The council has not forgotten that thread.`;
  return {
    key: entry.key,
    advisor: entry.advisor,
    message,
    tone,
  };
}

export function shouldEmitCouncilCallback(state: GameState, civId: string): boolean {
  return getNextCouncilCallback(state, civId) !== null;
}

/** The state with the callback `key` recorded as delivered (and the ledger's ageing persisted). Pure (#1996). */
export function markCouncilCallbackDelivered(state: GameState, civId: string, key: string): GameState {
  if (state.civilizations[civId]?.isEliminated || !Number.isFinite(state.turn)) return state;
  const projected = projectLedger(state, civId);
  const delivered = projected.entries.some(candidate => candidate.key === key);
  const ledger: CouncilMemoryLedger = delivered
    ? {
      ...projected,
      eraCallbackCount: projected.eraCallbackCount + 1,
      entries: projected.entries.map(entry => (entry.key === key ? { ...entry, lastCallbackTurn: state.turn } : entry)),
    }
    : projected;
  return { ...state, councilMemory: { ...state.councilMemory, [civId]: ledger } };
}

/** A read: never creates the ledger in the (published, frozen) state it is given (#1996). */
export function getCouncilMemoryEntries(state: GameState, civId: string): readonly CouncilMemoryEntry[] {
  return state.councilMemory?.[civId]?.entries ?? [];
}
