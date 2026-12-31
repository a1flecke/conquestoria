import { requireIndex } from '@/kernel/record-entry';
// #992: the authoritative world-race engine. Deliberately NOT a parallel
// project-tracking subsystem — "component" and "launch" stages are ordinary
// national projects (buildings.catalog.ts's `space_program_initiative` and
// `first_satellite_launch`); this file only adds the one thing the national
// project system doesn't already do on its own: deciding who wins when
// several civs can each complete the SAME globally-unique building, and
// standing the losers down (mirroring the wonder race's own
// first-discoverer convention for an identical problem).
//
// Everything else is derived live from canonical state, never snapshotted
// here — see `ActiveWorldRace`'s own doc comment in core/types.ts for why.
import type { CommandOutcome, PendingEvent } from '@/kernel/event-bus';
import type { City, GameState } from '@/core/types';
import type { WorldRaceKind } from '@/core/types/world';
import { beginCityMaterialOccurrence } from '@/domain/production';
import { getWorldRaceDefinition, getAllWorldRaceKinds } from '@/systems/world-race-definitions';
import { getProductionCostForCivItem } from '@/domain/cities';
import { requireMajorCiv, withMajorCiv } from '@/domain/civs';

export interface WorldRaceLaunchStatus {
  queued: boolean;
  hostCityId?: string;
  hostCityName?: string;
  progress: number;
  cost: number;
}

function hasBuiltProject(state: GameState, civId: string, buildingId: string): boolean {
  return state.builtNationalProjects?.[`${civId}:${buildingId}`] !== undefined;
}

function livingCivIdsSorted(state: GameState): string[] {
  return Object.values(state.civilizations)
    .filter(civ => !civ.isEliminated)
    .map(civ => civ.id)
    .sort();
}

export function hasCompletedWorldRaceComponent(state: GameState, civId: string, kind: WorldRaceKind): boolean {
  const civ = state.civilizations[civId];
  if (!civ || civ.isEliminated) return false;
  return hasBuiltProject(state, civId, getWorldRaceDefinition(kind).componentBuildingId);
}

/** Reads the civ's OWN current launch-stage state directly off its real production queue — no
 * separate progress ledger exists to drift from it. Safe to call for any viewer's own civId. */
export function getWorldRaceLaunchStatus(state: GameState, civId: string, kind: WorldRaceKind): WorldRaceLaunchStatus {
  const definition = getWorldRaceDefinition(kind);
  const civ = state.civilizations[civId];
  if (!civ || civ.isEliminated) return { queued: false, progress: 0, cost: 0 };

  for (const cityId of civ.cities) {
    const city = state.cities[cityId];
    if (!city || city.owner !== civId || !city.productionQueue.includes(definition.launchBuildingId)) continue;
    const cost = getProductionCostForCivItem(state, civId, cityId, definition.launchBuildingId);
    const isHead = city.productionQueue[0] === definition.launchBuildingId;
    const progress = isHead && Number.isFinite(city.productionProgress) ? Math.max(0, city.productionProgress) : 0;
    return {
      queued: true,
      hostCityId: cityId,
      hostCityName: city.name,
      progress,
      cost,
    };
  }
  return { queued: false, progress: 0, cost: getProductionCostForCivItem(state, civId, null, definition.launchBuildingId) };
}

export function isWorldRaceUnlocked(state: GameState, kind: WorldRaceKind): boolean {
  const techId = getWorldRaceDefinition(kind).unlockTechId;
  return Object.values(state.civilizations).some(civ => !civ.isEliminated && civ.techState.completed.includes(techId));
}

/** Builds the race-progress snapshot `gather_intel` attaches to its own report on the target
 * civ — see EspionageCivState.intelReports' doc comment: this is the SAME report, not a
 * separate race-specific channel. Only includes a race the target has actually entered. */
export function buildWorldRaceIntelSnapshot(
  state: GameState,
  targetCivId: string,
): Partial<Record<WorldRaceKind, { componentBuilt: boolean; launchQueued: boolean; launchProgress: number; launchCost: number }>> | undefined {
  const targetCiv = state.civilizations[targetCivId];
  if (!targetCiv || targetCiv.isEliminated) return undefined;
  let snapshot: Partial<Record<WorldRaceKind, { componentBuilt: boolean; launchQueued: boolean; launchProgress: number; launchCost: number }>> | undefined;
  for (const kind of getAllWorldRaceKinds()) {
    const componentBuilt = hasCompletedWorldRaceComponent(state, targetCivId, kind);
    const launch = getWorldRaceLaunchStatus(state, targetCivId, kind);
    if (!componentBuilt && !launch.queued) continue;
    snapshot = {
      ...snapshot,
      [kind]: {
        componentBuilt,
        launchQueued: launch.queued,
        launchProgress: launch.progress,
        launchCost: launch.cost,
      },
    };
  }
  return snapshot;
}

function anyLivingCivHasLaunchQueued(state: GameState, kind: WorldRaceKind): boolean {
  return livingCivIdsSorted(state).some(civId => getWorldRaceLaunchStatus(state, civId, kind).queued);
}

function refundAndDequeue(city: City, buildingId: string): { city: City; goldRefund: number; wasHead: boolean } {
  const wasHead = city.productionQueue[0] === buildingId;
  const invested = wasHead && Number.isFinite(city.productionProgress) ? Math.max(0, city.productionProgress) : 0;
  const goldRefund = Math.floor(invested / 2);
  return {
    city: {
      ...city,
      productionQueue: city.productionQueue.filter(item => item !== buildingId),
      productionProgress: wasHead ? 0 : city.productionProgress,
    },
    goldRefund,
    wasHead,
  };
}

function processRace(state: GameState, kind: WorldRaceKind): CommandOutcome<GameState> {
  const events: PendingEvent[] = [];
  const definition = getWorldRaceDefinition(kind);
  const existing = state.worldRaces?.[kind];
  let race = existing ?? { kind };
  let changed = existing === undefined;
  let nextState = state;
  const materialTransitionCityIds = new Set<string>();

  if (!race.announcedUnlocked && isWorldRaceUnlocked(state, kind)) {
    race = { ...race, announcedUnlocked: true };
    changed = true;
    events.push({ type: 'worldrace:unlocked', data: { kind, turn: state.turn } });
  }

  const safeTurn = Number.isFinite(state.turn) ? state.turn : 0;

  if (!race.announcedLaunchBegun && anyLivingCivHasLaunchQueued(state, kind)) {
    race = { ...race, announcedLaunchBegun: true };
    changed = true;
    events.push({ type: 'worldrace:launch-begun', data: { kind, turn: safeTurn } });
  }

  if (!race.winnerCivId) {
    const winnerCivId = livingCivIdsSorted(state).find(civId => hasBuiltProject(state, civId, definition.launchBuildingId));
    if (winnerCivId) {
      const record = requireIndex(state.builtNationalProjects!, `${winnerCivId}:${definition.launchBuildingId}`);
      race = { ...race, winnerCivId, completedTurn: safeTurn };
      changed = true;

      const winnerCiv = requireMajorCiv(nextState.civilizations, winnerCivId, 'processRace');
      const safeWinnerGold = Number.isFinite(winnerCiv.gold) ? winnerCiv.gold : 0;
      nextState = withMajorCiv(nextState, winnerCivId, current => ({ ...current, gold: safeWinnerGold + definition.winnerReward.goldBonus }));
      events.push({ type: 'worldrace:completed', data: { kind, winnerCivId, hostCityId: record.cityId, turn: safeTurn } });
    }
  }

  if (race.winnerCivId) {
    let cities = nextState.cities;
    let builtNationalProjects = { ...(nextState.builtNationalProjects ?? {}) };

    function refundGold(civId: string, amount: number): void {
      if (amount <= 0) return;
      const recipient = requireMajorCiv(nextState.civilizations, civId, 'refundGold');
      const safeGold = Number.isFinite(recipient.gold) ? recipient.gold : 0;
      nextState = withMajorCiv(nextState, civId, current => ({ ...current, gold: safeGold + amount }));
    }

    for (const civId of livingCivIdsSorted(nextState)) {
      if (civId === race.winnerCivId) continue;
      const civ = nextState.civilizations[civId];

      // Ordinary per-civ production completes before this per-round pass sees it (#992: two
      // civs can each independently finish the SAME globally-unique launch building in the
      // same round -- turn-manager.ts runs processWorldRacesTurn once per round, before that
      // round's processCity calls). A rival caught with the building already standing (not
      // merely still queued) must be stripped exactly like national-projects.queries.ts's own
      // normalizeNationalProjects strips an invalid completed record -- never left permanently
      // standing just because the queue-based cleanup below only sees in-progress entries.
      const builtKey = `${civId}:${definition.launchBuildingId}`;
      const builtRecord = builtNationalProjects[builtKey];
      if (builtRecord) {
        delete builtNationalProjects[builtKey];
        const builtCity = cities[builtRecord.cityId];
        if (builtCity && builtCity.owner === civId && builtCity.buildings.includes(definition.launchBuildingId)) {
          const cost = getProductionCostForCivItem(nextState, civId, builtCity.id, definition.launchBuildingId);
          const safeCost = Number.isFinite(cost) ? Math.max(0, cost) : 0;
          const goldRefund = Math.floor(safeCost / 2);
          cities = {
            ...cities,
            [builtCity.id]: { ...builtCity, buildings: builtCity.buildings.filter(id => id !== definition.launchBuildingId) },
          };
          refundGold(civId, goldRefund);
          events.push({ type: 'worldrace:entry-mooted', data: { kind, civId, cityId: builtCity.id, goldRefund } });
        }
      }

      for (const cityId of civ?.cities ?? []) {
        const city = cities[cityId];
        if (!city || city.owner !== civId || !city.productionQueue.includes(definition.launchBuildingId)) continue;
        const { city: refundedCity, goldRefund, wasHead } = refundAndDequeue(city, definition.launchBuildingId);
        cities = { ...cities, [cityId]: refundedCity };
        // #1506 MR09: every affected rival city releases its occurrence when the race item was
        // its head — not only the first city found.
        if (wasHead) materialTransitionCityIds.add(cityId);
        refundGold(civId, goldRefund);
        events.push({ type: 'worldrace:entry-mooted', data: { kind, civId, cityId, goldRefund } });
      }
    }
    nextState = { ...nextState, cities, builtNationalProjects };
  }

  let result: GameState = changed
    ? {
      ...nextState,
      worldRaces: { ...nextState.worldRaces, [kind]: race },
    }
    : nextState;
  for (const cityId of materialTransitionCityIds) {
    result = beginCityMaterialOccurrence(result, cityId);
  }
  return { state: result, events };
}

export function processWorldRacesTurn(state: GameState): CommandOutcome<GameState> {
  if (!Number.isFinite(state.turn)) return { state, events: [] };
  const events: PendingEvent[] = [];
  let nextState = state;
  for (const kind of getAllWorldRaceKinds()) {
    const outcome = processRace(nextState, kind);
    nextState = outcome.state;
    events.push(...outcome.events);
  }
  return { state: nextState, events };
}
