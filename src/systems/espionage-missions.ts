import type { Result } from '@/kernel/result';
import { requireIndex } from '@/systems/record-entry';
import type {
  CivBonusEffect,
  EspionageCivState,
  GameState,
  HexCoord,
  SpyMission,
  SpyMissionType,
  UnitType,
} from '@/core/types';
import type { AdvisorType } from '@/core/types/council';
import type { Treaty } from '@/core/types/diplomacy';
import type { OperationEffect, OperationMissionType } from '@/core/types/espionage-incident';
import { createSimulationRng } from '@/kernel/simulation-rng';
import { parseHexKey, mapDistance } from '@/kernel/hex-utils';
import { REBEL_SPAWN_OFFSETS, filterLegalSpawnTiles, spawnNeighbours, type SpawnPlacementQuery } from './unit-spawn-placement';
import { getCapitalCityId } from './capital-system';
import { resolveWorldPressureFlags } from './world-pressure-flags';
import { getActiveCrisisForCiv } from './crisis-interaction-definitions';
import { getScandalPartnerIds } from './espionage-scandal';
import { getMissionDuration, missionRequiresPlacedSpy } from './espionage-catalog';

/**
 * Mission commands and pure result resolution (#1009).
 *
 * `startMission` returns a typed `StartMissionResult` (#1222) and never throws for a stale
 * or invalid command; it mutates nothing on refusal.
 * `resolveMissionResult` is a pure read of `GameState` returning a
 * `MissionResult` payload; applying that payload (state mutation, events,
 * diplomacy) happens in `espionage-turn.ts`. Both preserve the original RNG
 * seed strings and draw order exactly.
 */
// The full-strength persistent effects. Re-running a mission that applies one
// of these while the timer is already at (or above) its full duration cannot
// improve the target's state, so the AI skips it (#419).
const CYBER_ATTACK_LOCKOUT_TURNS = 3;
const MISINFORMATION_RESEARCH_PENALTY_TURNS = 10;
const MISINFORMATION_RESEARCH_PENALTY_MULTIPLIER = 0.2;

/**
 * True when re-running `missionType` against this target this turn would only
 * overwrite an already-full-strength effect with the same value. Conservative:
 * a partially elapsed timer still counts as useful, because reapplying it buys
 * additional turns.
 */
export function isOperationEffectFullyActive(
  state: GameState,
  missionType: SpyMissionType,
  targetCivId?: string,
  targetCityId?: string,
): boolean {
  switch (missionType) {
    case 'cyber_attack': {
      const city = targetCityId ? state.cities[targetCityId] : undefined;
      return (city?.productionDisabledTurns ?? 0) >= CYBER_ATTACK_LOCKOUT_TURNS;
    }
    case 'misinformation_campaign': {
      const civ = targetCivId ? state.civilizations[targetCivId] : undefined;
      return (civ?.researchPenaltyTurns ?? 0) >= MISINFORMATION_RESEARCH_PENALTY_TURNS;
    }
    // Every other mission can always be run again.
    case 'arms_smuggling':
    case 'assassinate_advisor':
    case 'bribe_official':
    case 'counter_espionage':
    case 'election_interference':
    case 'expose_scandal':
    case 'flip_loyalty':
    case 'forge_documents':
    case 'fund_rebels':
    case 'gather_intel':
    case 'identify_resources':
    case 'incite_unrest':
    case 'intercept_courier':
    case 'monitor_diplomacy':
    case 'monitor_troops':
    case 'sabotage_production':
    case 'sabotage_relief':
    case 'satellite_surveillance':
    case 'scout_area':
    case 'signals_intercept':
    case 'steal_tech':
    default:
      return false;
  }
}

// --- Mission lifecycle ---

/**
 * Why a mission could not be started (#1222). Every reason is about the acting civ's own spy,
 * so none of them can reveal hidden information about a foreign city or civ.
 */
export type StartMissionFailureReason =
  | 'spy-not-found'
  | 'spy-not-stationed'
  | 'spy-unavailable'
  | 'spy-debriefing'
  | 'target-missing'
  | 'target-unknown';

export const START_MISSION_FAILURE_MESSAGES: Record<StartMissionFailureReason, string> = {
  'spy-not-found': 'That spy is no longer available.',
  'spy-not-stationed': 'This spy is not stationed in a foreign city, so it cannot start that mission right now.',
  'spy-unavailable': 'This spy is busy or out of action, so it cannot start a mission right now.',
  'spy-debriefing': 'This spy is being debriefed and cannot start a mission until the debrief ends.',
  'target-missing': 'This mission needs a target city, and none has been chosen.',
  // #1780: a remote mission aimed at an empire the acting civ has not met, or a city it has not found.
  // Same answer for a target that does not exist, so it reveals nothing.
  'target-unknown': 'Your empire has not found that target, so this mission cannot be aimed at it.',
};

export type StartMissionResult = Result<{ state: EspionageCivState }, StartMissionFailureReason, { state: EspionageCivState }>;

export interface MissionStartOptions {
  /**
   * The caller will pick the target after asking (the panel offers a remote mission before it
   * prompts for the city). Skips only the target check; every spy-state check still applies.
   */
  targetToBeChosen?: boolean;
}

/**
 * The one eligibility source for starting a mission: the panel's offer list and `startMission`
 * both ask it, so "offered" cannot drift from "executable". Returns `null` when legal.
 * Tech gating stays in `getAvailableMissions` (techs are never lost, so it cannot go stale).
 */
export function getMissionStartDenial(
  state: EspionageCivState,
  spyId: string,
  missionType: SpyMissionType,
  targetCivId?: string,
  targetCityId?: string,
  options: MissionStartOptions = {},
): StartMissionFailureReason | null {
  const spy = state.spies[spyId];
  if (!spy) return 'spy-not-found';
  if (spy.debriefUntilTurn !== undefined) return 'spy-debriefing';
  if (missionRequiresPlacedSpy(missionType)) {
    if (spy.status !== 'stationed') return 'spy-not-stationed';
    // Explicit arguments from stale commands cannot relocate a stationed spy.
    const station = spy.infiltrationCityId ?? spy.targetCityId;
    if (!station || (targetCityId ?? spy.targetCityId) !== station) return 'target-missing';
    if (spy.targetCivId && targetCivId && targetCivId !== spy.targetCivId) return 'spy-not-stationed';
  } else if (!['idle', 'stationed'].includes(spy.status)) {
    return 'spy-unavailable';
  }
  if (!options.targetToBeChosen) {
    if (!(targetCivId ?? spy.targetCivId) || !(targetCityId ?? spy.targetCityId)) return 'target-missing';
  }
  return null;
}

export function startMission(
  state: EspionageCivState,
  spyId: string,
  missionType: SpyMissionType,
  civBonusEffect?: CivBonusEffect,
  targetCivId?: string,
  targetCityId?: string,
): StartMissionResult {
  const denial = getMissionStartDenial(state, spyId, missionType, targetCivId, targetCityId);
  if (denial) return { ok: false, state, reason: denial };
  const spy = requireIndex(state.spies, spyId);
  const effectiveTargetCivId = targetCivId ?? spy.targetCivId;
  const effectiveTargetCityId = targetCityId ?? spy.targetCityId;
  if (!effectiveTargetCivId || !effectiveTargetCityId) return { ok: false, state, reason: 'target-missing' };

  let duration = getMissionDuration(missionType);
  if (civBonusEffect?.type === 'espionage_growth') {
    duration = Math.max(1, duration - 1);
  }
  const mission: SpyMission = {
    type: missionType,
    turnsRemaining: duration,
    turnsTotal: duration,
    targetCivId: effectiveTargetCivId,
    targetCityId: effectiveTargetCityId,
  };

  return {
    ok: true,
    state: {
      ...state,
      spies: {
        ...state.spies,
        [spyId]: {
          ...spy,
          targetCivId: effectiveTargetCivId,
          targetCityId: effectiveTargetCityId,
          status: 'on_mission',
          currentMission: mission,
        },
      },
    },
  };
}

// --- Mission result resolution ---

export interface MissionResult {
  // gather_intel
  techProgress?: { completed: readonly string[]; currentResearch: string | null; researchProgress: number };
  treasury?: number;
  treaties?: Treaty[];
  // identify_resources
  resources?: string[];
  // monitor_diplomacy
  relationships?: Record<string, number>;
  tradePartners?: string[];
  // scout_area
  tilesToReveal?: HexCoord[];
  // monitor_troops
  nearbyUnits?: Array<{ type: UnitType; position: HexCoord; health: number }>;
  // steal_tech
  stolenTechId?: string;
  // sabotage_production
  productionLost?: number;       // production progress points destroyed
  productionDisabledTurns?: number;
  // incite_unrest / fund_rebels
  unrestInjected?: number;       // spyUnrestBonus amount added
  stabilityPenaltyTurns?: number;
  // assassinate_advisor
  assassinatedAdvisor?: AdvisorType;
  disabledUntilTurn?: number;
  // forge_documents
  forgeCivA?: string;
  forgeCivB?: string;
  forgeRelationshipPenalty?: number;
  // arms_smuggling
  spawnPosition?: HexCoord;
  researchPenaltyTurns?: number;
  researchPenaltyMultiplier?: number;
  grantTerritoryVision?: boolean;
  // sabotage_relief (#526 MR7): the outbreak crisis to pause, if the target civ has one
  // eligible (active, no existing sabotage already in place).
  sabotageCrisisId?: string;
  // flip_loyalty (#524 MR2a): the city and its former owner, if the flip is eligible
  // (non-capital, still owned by targetCivId).
  flippedCityId?: string;
  flippedFromCivId?: string;
  // intercept_courier (#442 MR1): the trade route to sever, if the target city has one.
  // processEspionageTurn owns the removal through trade-system's removeRouteById (#1201).
  interceptedRouteId?: string;
  interceptedFromCityId?: string;
  interceptedToCityId?: string;
  // bribe_official (#442 MR1): capped gold transfer from the target's treasury.
  bribedGoldAmount?: number;
  // expose_scandal (#442 MR2): every other civ whose relationship with the target sours,
  // already capped/deduped.
  exposedPartnerCivIds?: string[];
  // signals_intercept (#442 MR2) reuses the nearbyUnits shape from monitor_troops above
  // (same field, generalized from one city's radius to the whole target civ).
}

const SCOUT_VISION_RADIUS = 3;
const TROOP_MONITOR_RADIUS = 4;
// #442 MR1 bribe_official: capped both as a fraction and an absolute amount so a single
// mission can't cripple a civ's treasury in one hit (design principle: "never permanently
// cripple a city/civ from one successful spy action").
const BRIBE_GOLD_FRACTION = 0.15;
const BRIBE_GOLD_CAP = 200;
// expose_scandal's penalty, partner cap and partner selection live in espionage-scandal (shared with Go public, #419).
export { EXPOSE_SCANDAL_PENALTY } from './espionage-scandal';

/** The rebel band an arms-smuggling success arms (spawned in `espionage-turn.ts`). */
export const ARMS_SMUGGLING_SPAWN: SpawnPlacementQuery = { ownerId: 'rebels', unitType: 'warrior', stacking: 'empty-only' };

export function resolveMissionResult(
  missionType: SpyMissionType,
  targetCivId: string,
  targetCityId: string,
  gameState: GameState,
  spyingCivId: string,
  spyId: string,
): MissionResult {
  const targetCiv = gameState.civilizations[targetCivId];
  const targetCity = gameState.cities[targetCityId];

  switch (missionType) {
    case 'gather_intel': {
      return {
        techProgress: targetCiv ? {
          completed: [...targetCiv.techState.completed],
          currentResearch: targetCiv.techState.currentResearch,
          researchProgress: targetCiv.techState.researchProgress,
        } : undefined,
        treasury: targetCiv?.gold,
        treaties: targetCiv?.diplomacy.treaties
          ? [...targetCiv.diplomacy.treaties]
          : [],
      };
    }

    case 'identify_resources': {
      if (!targetCity) return {};
      const resources: string[] = [];
      for (const tileCoord of targetCity.ownedTiles) {
        const key = `${tileCoord.q},${tileCoord.r}`;
        const tile = gameState.map.tiles[key];
        if (tile?.resource && !resources.includes(tile.resource)) {
          resources.push(tile.resource);
        }
      }
      return { resources };
    }

    case 'monitor_diplomacy': {
      if (!targetCiv) return {};
      const relationships = { ...targetCiv.diplomacy.relationships };
      const tradePartners = targetCiv.diplomacy.treaties
        .filter(t => t.type === 'trade_agreement')
        .map(t => t.civA === targetCivId ? t.civB : t.civA);
      return { relationships, tradePartners };
    }

    case 'scout_area': {
      if (!targetCity) return {};
      const tilesToReveal: HexCoord[] = [];
      for (const key of Object.keys(gameState.map.tiles)) {
        const { q, r } = parseHexKey(key);
        if (mapDistance(gameState.map, { q, r }, targetCity.position) <= SCOUT_VISION_RADIUS) {
          tilesToReveal.push({ q, r });
        }
      }
      return { tilesToReveal };
    }

    case 'monitor_troops': {
      if (!targetCity) return {};
      const nearbyUnits: Array<{ type: UnitType; position: HexCoord; health: number }> = [];
      for (const unit of Object.values(gameState.units)) {
        if (unit.owner === targetCivId &&
            mapDistance(gameState.map, unit.position, targetCity.position) <= TROOP_MONITOR_RADIUS) {
          nearbyUnits.push({
            type: unit.type,
            position: { ...unit.position },
            health: unit.health,
          });
        }
      }
      return { nearbyUnits };
    }

    case 'steal_tech': {
      const targetCiv = gameState.civilizations[targetCivId];
      const myCiv = gameState.civilizations[spyingCivId];
      if (!targetCiv || !myCiv) return {};
      const theyHave = targetCiv.techState.completed;
      const iHave = new Set(myCiv.techState.completed);
      const spy = gameState.espionage?.[spyingCivId]?.spies[spyId];
      const alreadyStolen = new Set(spy?.stolenTechFrom?.[targetCivId] ?? []);
      const stealable = theyHave.filter(t => !iHave.has(t) && !alreadyStolen.has(t));
      if (stealable.length === 0) return {};
      const rng = createSimulationRng(gameState, {
        domain: 'espionage-steal-tech',
        actorId: spyId,
        targetId: `${targetCivId}/${targetCityId}`,
      });
      const idx = Math.floor(rng() * stealable.length);
      return { stolenTechId: stealable[idx] };
    }

    case 'sabotage_production': {
      const targetCity = gameState.cities[targetCityId];
      if (!targetCity || targetCity.productionQueue.length === 0) return {};
      const rng = createSimulationRng(gameState, {
        domain: 'espionage-sabotage-production',
        actorId: spyId,
        targetId: targetCityId,
      });
      const lostTurns = 3 + Math.floor(rng() * 3); // 3-5 turns
      const lostProgress = lostTurns * 5; // ~5 production/turn
      return { productionLost: lostProgress };
    }

    // sabotage_relief (#526 MR7): only eligible against an active OUTBREAK crisis with
    // no sabotage already in place ("one active sabotage per crisis, across all
    // actors") -- catastrophe crises have no remedy timer to pause. Flag-gated the same
    // way canSendAid gates send_aid: 'off'/'benign' keep this hook dark.
    case 'sabotage_relief': {
      if (resolveWorldPressureFlags(gameState.settings).aiCrisisInteractions !== 'full') return {};
      const crisis = getActiveCrisisForCiv(gameState, targetCivId, 'outbreak');
      if (!crisis || crisis.sabotage) return {};
      return { sabotageCrisisId: crisis.id };
    }

    case 'incite_unrest': {
      return { unrestInjected: 25 };
    }

    case 'fund_rebels': {
      const targetCity = gameState.cities[targetCityId];
      if (!targetCity || targetCity.unrestLevel === 0) return {};
      return { unrestInjected: 35 };
    }

    // flip_loyalty (#524 MR2a): capitals never flip -- mirrors the targetIsCapital guard
    // already used elsewhere in this file (see getEspionageModifierBreakdown).
    //
    // Review fix: only real civs (state.civilizations entries) are eligible. Minor civs
    // (state.minorCivs, keyed separately, with exactly one city and no `civilizations`
    // entry) and any other non-civilizations owner (e.g. 'rebels') must never be flip
    // targets -- transferCapturedCityOwnership and eliminateCivilization only know how
    // to update civilizations records, so annexing a minor civ's city this way would
    // leave its MinorCivState dangling (stale cityId, isDestroyed still false) and its
    // garrison units stranded inside a city it no longer owns. getCapitalCityId already
    // silently returns null for a minor civ id (it only checks civilizations), which is
    // exactly why the capital guard above was not sufficient by itself.
    case 'flip_loyalty': {
      const targetCity = gameState.cities[targetCityId];
      if (!targetCity) return {};
      if (!gameState.civilizations[targetCivId]) return {};
      if (getCapitalCityId(gameState, targetCivId) === targetCityId) return {};
      if (targetCity.owner !== targetCivId) return {}; // already changed hands this turn
      return { flippedCityId: targetCityId, flippedFromCivId: targetCivId };
    }

    // Review finding: this comment previously read "handled by assignSpyDefensive" — no
    // function by that name exists in this file. The actual player-facing defensive
    // posture is embedSpy (raises counterIntelligence[cityId] directly, sets spy.status
    // to 'embedded', never touches currentMission or this SpyMissionType at all). This
    // case, resolveMissionResult itself being called for 'counter_espionage', and
    // startMission accepting it are all currently unreachable: getAvailableMissions()'s
    // STAGE_3_MISSIONS omits it from every catalog/AI-selection path (see
    // MISSION_BASE_SUCCESS's comment). Left in place rather than removed as dead code —
    // that cleanup is unrelated to this fix's scope.
    case 'counter_espionage': {
      return {};
    }

    // intercept_courier (#442 MR1): pick the highest-value route touching the target
    // city (either endpoint) — deterministic so the UI's advertised effect ("severs a
    // trade route") is predictable rather than random among several. No eligible route
    // (city has no active trade) means no effect, same "not always optimal" shape as
    // fund_rebels' unrestLevel guard above.
    case 'intercept_courier': {
      const targetCity = gameState.cities[targetCityId];
      if (!targetCity || targetCity.owner !== targetCivId) return {};
      const routes = (gameState.marketplace?.tradeRoutes ?? []).filter(
        r => r.fromCityId === targetCityId || r.toCityId === targetCityId,
      );
      if (routes.length === 0) return {};
      const route = requireIndex([...routes].sort(
        (a, b) => b.goldPerTrip - a.goldPerTrip || a.id.localeCompare(b.id),
      ), 0);
      return {
        interceptedRouteId: route.id,
        interceptedFromCityId: route.fromCityId,
        interceptedToCityId: route.toCityId,
      };
    }

    // bribe_official (#442 MR1): a target with no gold has nothing to steal — no effect,
    // matching fund_rebels' eligibility-guard shape.
    case 'bribe_official': {
      const targetCiv = gameState.civilizations[targetCivId];
      if (!targetCiv || !Number.isFinite(targetCiv.gold) || targetCiv.gold <= 0) return {};
      const amount = Math.min(Math.round(targetCiv.gold * BRIBE_GOLD_FRACTION), BRIBE_GOLD_CAP);
      if (!Number.isFinite(amount) || amount <= 0) return {};
      return { bribedGoldAmount: amount };
    }

    // expose_scandal (#442 MR2): the first multilateral (non-bilateral) relationship
    // mission — every existing one touches exactly two civs. A target with no treaties
    // (with civs other than the spying civ itself) is not a valid/valuable target, same
    // "not always optimal" shape as fund_rebels' unrestLevel guard. Deterministic partner
    // selection (sorted, capped) keeps the advertised "up to 4 partners" bound honest.
    case 'expose_scandal': {
      const exposedPartnerCivIds = getScandalPartnerIds(gameState, targetCivId, spyingCivId);
      return exposedPartnerCivIds.length === 0 ? {} : { exposedPartnerCivIds };
    }

    // signals_intercept (#442 MR2): generalizes monitor_troops from a single city's
    // radius to the whole target civ — reuses its nearbyUnits shape. Remote-capable (see
    // missionRequiresPlacedSpy), so targetCityId is unused here (same as
    // satellite_surveillance ignoring it).
    case 'signals_intercept': {
      const targetCiv = gameState.civilizations[targetCivId];
      if (!targetCiv) return {};
      const nearbyUnits: Array<{ type: UnitType; position: HexCoord; health: number }> = [];
      for (const unit of Object.values(gameState.units)) {
        if (unit.owner === targetCivId && Number.isFinite(unit.health) && unit.health > 0) {
          nearbyUnits.push({ type: unit.type, position: { ...unit.position }, health: unit.health });
        }
      }
      return { nearbyUnits };
    }

    case 'assassinate_advisor': {
      const advisorTypes: AdvisorType[] = ['builder', 'explorer', 'chancellor', 'warchief', 'treasurer', 'scholar', 'spymaster'];
      const rng = createSimulationRng(gameState, {
        domain: 'espionage-assassinate-advisor',
        actorId: spyId,
        targetId: targetCivId,
      });
      const idx = Math.floor(rng() * advisorTypes.length);
      const assassinatedAdvisor = advisorTypes[idx];
      const disabledUntilTurn = gameState.turn + 10;
      return { assassinatedAdvisor, disabledUntilTurn };
    }

    case 'forge_documents': {
      const allCivIds = Object.keys(gameState.civilizations).filter(
        id => id !== targetCivId && id !== spyingCivId && !gameState.civilizations[id]?.isEliminated,
      );
      if (allCivIds.length < 1) return {};
      const rng = createSimulationRng(gameState, {
        domain: 'espionage-forge-documents',
        actorId: spyId,
        targetId: targetCivId,
      });
      const idx = Math.floor(rng() * allCivIds.length);
      return { forgeCivA: targetCivId, forgeCivB: allCivIds[idx], forgeRelationshipPenalty: -25 };
    }

    case 'arms_smuggling': {
      const targetCity = gameState.cities[targetCityId];
      if (!targetCity) return {};
      // The rebels are armed on a neighbouring tile they could legally stand on: never water,
      // never a camp/enclave/foreign city, never on top of someone else's units. With no legal
      // neighbour the mission still succeeds but arms nobody.
      const legal = filterLegalSpawnTiles(
        gameState,
        ARMS_SMUGGLING_SPAWN,
        spawnNeighbours(gameState, targetCity.position, REBEL_SPAWN_OFFSETS),
      );
      if (legal.length === 0) return {};
      const rng = createSimulationRng(gameState, {
        domain: 'espionage-arms-smuggling',
        actorId: spyId,
        targetId: targetCityId,
      });
      const spawnPosition: HexCoord = { ...requireIndex(legal, Math.floor(rng() * legal.length)) };
      return { spawnPosition };
    }

    case 'cyber_attack': {
      return { productionDisabledTurns: CYBER_ATTACK_LOCKOUT_TURNS };
    }

    case 'misinformation_campaign': {
      return {
        researchPenaltyTurns: MISINFORMATION_RESEARCH_PENALTY_TURNS,
        researchPenaltyMultiplier: MISINFORMATION_RESEARCH_PENALTY_MULTIPLIER,
      };
    }

    case 'election_interference': {
      return { stabilityPenaltyTurns: 15, unrestInjected: 20 };
    }

    case 'satellite_surveillance': {
      return { grantTerritoryVision: true };
    }

    default:
      return {};
  }
}

// --- Hostile-operation notices (#419, PR 1) ---
// Pure reads: the notice text is built from the mission's own result, so it can never drift from the mechanic.
const OPERATION_MISSIONS: ReadonlySet<SpyMissionType> = new Set<OperationMissionType>([
  'cyber_attack', 'misinformation_campaign', 'sabotage_production', 'steal_tech', 'incite_unrest',
]);

export function isOperationMission(type: SpyMissionType): type is OperationMissionType {
  return OPERATION_MISSIONS.has(type);
}

/** Null when the mission changed nothing (for example no stealable tech, or nothing queued to sabotage): nothing to announce. */
export function buildOperationEffect(type: OperationMissionType, result: MissionResult): OperationEffect | null {
  switch (type) {
    case 'cyber_attack':
      return result.productionDisabledTurns ? { kind: 'production-lockout', turns: result.productionDisabledTurns } : null;
    case 'misinformation_campaign':
      return result.researchPenaltyTurns && result.researchPenaltyMultiplier !== undefined
        ? { kind: 'research-penalty', turns: result.researchPenaltyTurns, percent: Math.round(result.researchPenaltyMultiplier * 100) }
        : null;
    case 'sabotage_production':
      return result.productionLost ? { kind: 'progress-lost', amount: result.productionLost } : null;
    case 'steal_tech':
      return result.stolenTechId ? { kind: 'tech-stolen', techId: result.stolenTechId } : null;
    case 'incite_unrest':
      return result.unrestInjected ? { kind: 'unrest-injected', amount: result.unrestInjected } : null;
  }
}
