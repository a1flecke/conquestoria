import { published } from '@/kernel/event-bus';
import type { Result } from '@/kernel/result';
import { requireIndex } from '@/systems/record-entry';
import type { EventBus } from '@/kernel/event-bus';
import type {
  City,
  CombatResult,
  GameEvents,
  GameState,
  HexCoord,
  Unit,
} from '@/core/types';
import { getUnitAttackProfile } from '@/systems/attack-targeting';
import { canSpendUnitAction } from '@/systems/unit-order-state';
import { awardGeneralProgress, GENERAL_PROGRESS_AWARDS } from '@/systems/great-general-system';
import { appendGeneralCareerEvent } from '@/systems/great-general-career';
import { BUILDINGS } from '@/systems/city-system';
import { beginCityMaterialOccurrence, releaseCityMaterialCommitment } from '@/systems/city-production-materials';
import {
  buildTerritoryTileFlippedEvents,
  recalculateTerritory,
  type TerritoryRecalculationResult,
} from '@/systems/city-territory-system';
import { normalizeCityWorkAfterTerritoryChange } from '@/systems/city-work-system';
import { isAtWar } from '@/systems/diplomacy-queries';
import { modifyRelationship } from '@/systems/diplomacy-state';
import { recordWarGoalCityCapture, applyWarGoalOverreachIfNeeded } from '@/systems/war-goal-system';
import { recordCityCaptured } from '@/systems/war-history-system';
import { getCapitalCityId } from '@/systems/capital-system';
import { mapDistance, hexKey } from '@/kernel/hex-utils';
import { findStrandedUnitExit } from '@/systems/unit-spawn-placement';
import { syncTransportCargoPositions } from '@/systems/transport-system';
import { executeUnitMove } from '@/systems/unit-movement-system';
import { buildUnitOccupancy, getUnitIdsAtCoord } from '@/systems/unit-occupancy';
import { UNIT_DEFINITIONS } from '@/systems/unit-definitions';
import { resolveAirBaseLoss } from '@/systems/air-operations-system';
import { buildMovePresentationByViewer } from '@/systems/viewer-event-presentation';
import { reconcileCivilizationLiveness } from '@/systems/civilization-elimination-system';
import { handleCityLeftCiv } from '@/systems/crisis-system';
import { handleCityLeftForEventChains } from '@/systems/event-chain-lifecycle';
import { cancelInvalidNetworkPlans } from '@/systems/network-plan-system';
import { createSimulationRng } from '@/kernel/simulation-rng';
import {
  calculateCityAssaultStrengths,
  getCityCounterFireDamage,
  getFailedAssaultHpLossRange,
  rollCityReturnDamage,
  resolveCityAssault,
  getCityOwnerBonus,
} from '@/systems/city-siege-system';
import { removeUnits } from '@/systems/unit-removal-system';
import { isCityBreachedBy } from '@/systems/city-breach';
import { markUnitsFought } from '@/systems/unit-healing';
import { removeNationalProjectsHostedBy } from './national-project-system';
import { handOverCity } from './city-handover';
import { releaseRecordsOfRemovedCity } from './city-removal-records';
import { surviveLethalHitWithGeneTherapy } from '@/systems/gene-therapy-system';

/**
 * #988/#991: every combat capture (occupy or raze) counts toward the
 * capturing civ's own war-goal overreach bookkeeping (a no-op when it has no
 * active goal against `previousOwnerId`) and, separately, is recorded as a
 * fact on the active war record between the two civs, if one exists (a
 * no-op otherwise -- e.g. a breakaway reconquest, which returns before this
 * is ever reached). `wasCapital` is read from `beforeState` (the state as of
 * the START of this whole resolution, before any ownership change), since by
 * the time this runs the previous owner's `cities` roster may already have
 * dropped the captured city.
 */
function applyCaptureBookkeeping(
  state: GameState,
  beforeState: GameState,
  capturingCivId: string,
  previousOwnerId: string,
  cityId: string,
  cityName: string,
  turn: number,
  bus?: EventBus,
): GameState {
  const withWarGoal = recordWarGoalCityCapture(state, capturingCivId, previousOwnerId);
  const withOverreach = published(bus, applyWarGoalOverreachIfNeeded(withWarGoal, capturingCivId, previousOwnerId, turn));
  const wasCapital = getCapitalCityId(beforeState, previousOwnerId) === cityId;
  return recordCityCaptured(withOverreach, cityId, cityName, previousOwnerId, capturingCivId, turn, wasCapital);
}

export type MajorCityCaptureDisposition = 'occupy' | 'raze';

export interface MajorCityCaptureResult {
  state: GameState;
  outcome: 'occupied' | 'razed';
  goldAwarded: number;
  territoryEvents: GameEvents['territory:tile-flipped'][];
  elimination?: {
    civId: string;
    eliminatedBy: string | null;
    removedUnitIds: string[];
    removedSpyIds: string[];
  };
}

export function emitMajorCityCaptureEvents(
  before: GameState,
  result: MajorCityCaptureResult,
  cityId: string,
  newOwnerId: string,
  previousOwnerId: string,
  bus: EventBus,
): void {
  for (const event of result.territoryEvents) {
    bus.emit('territory:tile-flipped', event);
  }
  if (result.outcome === 'occupied') {
    bus.emit('city:captured', {
      cityId,
      newOwner: newOwnerId,
      previousOwner: previousOwnerId,
    });
  }

  const previousOwnerBefore = before.civilizations[previousOwnerId];
  const previousOwnerAfter = result.state.civilizations[previousOwnerId];
  if (result.elimination) {
    for (const [vassalId, civ] of Object.entries(before.civilizations)) {
      if (civ.diplomacy.vassalage.overlord === result.elimination.civId
        && result.state.civilizations[vassalId]?.diplomacy.vassalage.overlord === null) {
        bus.emit('diplomacy:vassalage-ended', { vassalId, overlordId: result.elimination.civId, reason: 'overlord_eliminated' });
      }
    }
    bus.emit('civ:eliminated', {
      civId: result.elimination.civId,
      eliminatedBy: result.elimination.eliminatedBy,
    });
  } else if (
    previousOwnerBefore?.nearDefeat !== true
    && previousOwnerAfter?.nearDefeat === true
  ) {
    bus.emit('civ:near-defeat', { civId: previousOwnerId });
  }

  const capturingCivBefore = before.civilizations[newOwnerId];
  const capturingCivAfter = result.state.civilizations[newOwnerId];
  if (
    capturingCivBefore?.nearDefeat === true
    && capturingCivAfter?.nearDefeat !== true
    && (capturingCivAfter?.cities.length ?? 0) > 1
  ) {
    bus.emit('civ:recovered-from-near-defeat', { civId: newOwnerId });
  }
}

export interface PendingMajorCityCapture {
  attackerId: string;
  cityId: string;
  targetCoord: HexCoord;
  occupiedPopulation: number;
  razeGold: number;
}

export type MajorCityAssaultFailureReason =
  | 'missing-attacker'
  | 'missing-city'
  | 'wrong-owner'
  | 'friendly-city'
  | 'not-major-city'
  | 'not-at-war'
  | 'cannot-capture'
  | 'not-adjacent'
  | 'city-defended'
  | 'illegal-movement'
  | 'invalid-post-combat-advance'
  | 'repelled-by-city-defense'
  /** #544 MR4 contract §19: "a unit may not chain multiple captures in the
   * same turn." Seize the Moment is the mechanism that can put a second
   * capture opportunity in front of the same unit in one turn -- this guard
   * is generic (not Seize-specific), gating the single per-unit city-
   * occupation entry point uniformly for every caller (player, AI, Seize). */
  | 'already-captured-city-this-turn';

export type BeginMajorCityAssaultResult = Result<{ state: GameState; pending: PendingMajorCityCapture }, MajorCityAssaultFailureReason, { state: GameState; attackerHpLost?: number }>;

export interface BeginMajorCityAssaultOptions {
  actor: 'player' | 'ai';
  civId: string;
  bus?: EventBus;
  precedingCombat?: CombatResult;
  attackerMultiplier?: number;
}

/**
 * #966: any offensive land military unit can roll into an *undefended* enemy city
 * and capture it -- there is no longer a siege/bombard exclusion. The gate is:
 *   - `domain === 'land'`  -- naval/air units cannot occupy a land tile
 *   - `strength > 0`       -- excludes Settler/Worker/Spy/Caravan/Great General
 *   - `targets` includes `'city'` -- excludes the pure non-combatants that still
 *     carry a placeholder profile (e.g. Observation Balloon's `targets: []`)
 * Capture still runs through the same decisive assault (`beginMajorCityAssault`):
 * attacker strength vs the city's intrinsic wall/population/tech defense, with
 * counter-fire and an occupy/raze choice. A garrisoned city is untouchable until
 * its defenders are killed (the `city-defended` gate, unchanged).
 */
export function canUnitOccupyCity(
  unit: Pick<GameState['units'][string], 'type'>,
): boolean {
  const definition = UNIT_DEFINITIONS[unit.type];
  const profile = getUnitAttackProfile(unit.type);
  return (definition.domain ?? 'land') === 'land'
    && definition.strength > 0
    && profile.targets.includes('city');
}

function assaultFailure(
  state: GameState,
  reason: MajorCityAssaultFailureReason,
): BeginMajorCityAssaultResult {
  return { ok: false, state, reason };
}

/**
 * #544 MR3: "successful city defense" General progress bonus. Scoped to the
 * intrinsic-strength defense path only (a city with no garrison surviving an
 * assault via walls/population strength) -- a garrisoned city that kills its
 * attacker already earns ordinary combat-XP progress (plus the
 * stronger-force-victory bonus if applicable) through the normal
 * applyCombatOutcomeToState kill-reward hook, so awarding it again here
 * would double-count the same successful defense.
 */
function awardDefenseProgress(state: GameState, defenderCivId: string): GameState {
  const defenderCiv = state.civilizations[defenderCivId];
  if (!defenderCiv) return state;
  return {
    ...state,
    civilizations: {
      ...state.civilizations,
      [defenderCivId]: {
        ...defenderCiv,
        generalProgress: awardGeneralProgress(defenderCiv, GENERAL_PROGRESS_AWARDS.successfulDefense),
      },
    },
  };
}

export function beginMajorCityAssault(
  state: GameState,
  attackerId: string,
  cityId: string,
  options: BeginMajorCityAssaultOptions,
): BeginMajorCityAssaultResult {
  const attacker = state.units[attackerId];
  if (!attacker) return assaultFailure(state, 'missing-attacker');
  if (attacker.hasCapturedCityThisTurn) return assaultFailure(state, 'already-captured-city-this-turn');
  if (attacker.owner !== options.civId) {
    return assaultFailure(state, 'wrong-owner');
  }
  const city = state.cities[cityId];
  if (!city) return assaultFailure(state, 'missing-city');
  if (city.owner === options.civId) {
    return assaultFailure(state, 'friendly-city');
  }
  if (!state.civilizations[city.owner]) {
    return assaultFailure(state, 'not-major-city');
  }
  const civilization = state.civilizations[options.civId];
  if (!civilization || !isAtWar(civilization.diplomacy, city.owner)) {
    return assaultFailure(state, 'not-at-war');
  }
  if (attacker.transportId || attacker.airBase || !canUnitOccupyCity(attacker)) {
    return assaultFailure(state, 'cannot-capture');
  }
  if (mapDistance(state.map, attacker.position, city.position) !== 1) {
    return assaultFailure(state, 'not-adjacent');
  }
  const occupancy = buildUnitOccupancy(state.units);
  if (getUnitIdsAtCoord(occupancy, city.position).length > 0) {
    return assaultFailure(state, 'city-defended');
  }

  let nextState = state;
  if (options.precedingCombat) {
    const combat = options.precedingCombat;
    const validAdvance = combat.attackerId === attackerId
      && combat.attackerSurvived
      && !combat.defenderSurvived
      && hexKey(combat.attackerPosition) === hexKey(attacker.position)
      && hexKey(combat.defenderPosition) === hexKey(city.position)
      && !Object.prototype.hasOwnProperty.call(
        state.units,
        combat.defenderId,
      )
      && attacker.hasActed; // seize-grant-gate-exempt: a positive advance-validity fact, not an action gate
    if (!validAdvance) {
      return assaultFailure(state, 'invalid-post-combat-advance');
    }
    const from = { ...attacker.position };
    const to = { ...city.position };
    nextState = {
      ...nextState,
      units: {
        ...nextState.units,
        [attackerId]: {
          ...requireIndex(nextState.units, attackerId),
          position: to,
          movementPointsLeft: 0,
          hasMoved: true,
          hasActed: true,
          hasCapturedCityThisTurn: true,
        },
      },
    };
    options.bus?.emit('unit:move', {
      unitId: attackerId,
      from,
      to,
      path: [from, to],
      presentationByViewer: buildMovePresentationByViewer(
        state,
        attacker,
        [from, to],
      ),
    });
  } else {
    // #1807: the one action-points gate — an unspent same-turn Seize grant admits the
    // direct assault exactly as it admits the unit attack and the bombardment.
    if (!canSpendUnitAction(attacker, state.turn)) {
      return assaultFailure(state, 'illegal-movement');
    }
    // #2343: the assault is a fight for the attacker, whether or not it gets in.
    nextState = { ...nextState, units: markUnitsFought(nextState.units, [attackerId], state.turn) };

    // Intrinsic-strength combat exchange (#522) -- ONLY for a city that was already
    // undefended before this action (no precedingCombat). A city defeated via a real
    // combat exchange against a garrison unit (the `if (options.precedingCombat)`
    // branch above) already resolved a complete, walls-boosted fight; running this
    // check again here would double-punish the same turn's action for the same city.
    const ownerCiv = state.civilizations[city.owner];
    if (ownerCiv) {
      // Two DISTINCT seeds -- getCityCounterFireDamage (damage magnitude) and
      // resolveCityAssault (win/lose) are conceptually independent rolls. Passing them
      // the same raw seed would make each function's first internal rng() draw
      // IDENTICAL, entangling "how much counter-fire damage I take" with "do I win" on
      // every single assault (caught in review). #982: two distinct domain tags on the
      // canonical factory replace the old baseSeed/`baseSeed ^ 0x5a5a` decorrelation
      // trick -- gameId is now in both seeds too, which the old fold (full attackerId:
      // cityId string, but no gameId) was still missing.
      const counterFireSeed = Math.floor(createSimulationRng(state, { domain: 'city-assault-counter-fire', actorId: attackerId, targetId: cityId })() * 2147483647);
      const assaultSeed = Math.floor(createSimulationRng(state, { domain: 'city-assault-resolve', actorId: attackerId, targetId: cityId })() * 2147483647);
      const strengths = calculateCityAssaultStrengths(attacker, city, ownerCiv.techState.completed, state.map, {
        attackerMultiplier: options.attackerMultiplier,
        defenderBonus: getCityOwnerBonus(state, city),
      });
      // #939: open walls (a Siegemaster's Breach) do not answer the breaching civ's assault.
      const counterFireDamage = isCityBreachedBy(city, attacker.owner) ? 0 : getCityCounterFireDamage(
        city,
        ownerCiv,
        'land',
        strengths.attackerStrength,
        false, // this branch is only reached when the city has no garrison (see the
               // 'city-defended' check above, which already returned for any occupied tile)
        counterFireSeed,
      );
      if (counterFireDamage > 0) {
        const healthAfter = attacker.health - counterFireDamage;
        const geneTherapySurvivor = healthAfter <= 0 ? surviveLethalHitWithGeneTherapy(nextState.units[attackerId] ?? attacker) : null;
        if (healthAfter <= 0 && !geneTherapySurvivor) {
          nextState = awardDefenseProgress(
            removeUnits(nextState, [attackerId], { reason: 'destroyed' }).state,
            city.owner,
          );
          return assaultFailure(nextState, 'repelled-by-city-defense');
        }
        // Gene Therapy turns the walls' lethal answer into a 1 HP survival (the charge is spent); the assault then
        // resolves exactly as after any non-lethal counter-fire, so the turn is not spent before the roll.
        nextState = {
          ...nextState,
          units: {
            ...nextState.units,
            [attackerId]: {
              ...requireIndex(nextState.units, attackerId),
              health: geneTherapySurvivor ? 1 : healthAfter,
              ...(geneTherapySurvivor ? { geneTherapyReady: false } : {}),
            },
          },
        };
      }
      const assaultResult = resolveCityAssault(strengths.attackerStrength, strengths.intrinsicStrength, assaultSeed);
      if (!assaultResult.attackerWins) {
        // #2341: townspeople drive the army off, so a failed assault on an open city costs health but never the unit.
        if (getFailedAssaultHpLossRange(city, ownerCiv, attacker, strengths.attackerStrength)) {
          const repulseSeed = Math.floor(createSimulationRng(state, { domain: 'city-assault-repulse', actorId: attackerId, targetId: cityId })() * 2147483647);
          const repulsed = requireIndex(nextState.units, attackerId);
          const damage = rollCityReturnDamage(city, ownerCiv, 'land', strengths.attackerStrength, repulseSeed);
          nextState = {
            ...nextState,
            units: { ...nextState.units, [attackerId]: { ...repulsed, health: Math.max(1, repulsed.health - damage) } },
          };
        }
        nextState = {
          ...nextState,
          units: {
            ...nextState.units,
            [attackerId]: {
              ...requireIndex(nextState.units, attackerId),
              hasMoved: true,
              hasActed: true,
              movementPointsLeft: 0,
            },
          },
        };
        nextState = awardDefenseProgress(nextState, city.owner);
        return {
          ok: false,
          state: nextState,
          reason: 'repelled-by-city-defense',
          attackerHpLost: attacker.health - requireIndex(nextState.units, attackerId).health,
        };
      }
    }

    const movement = executeUnitMove(
      nextState,
      attackerId,
      city.position,
      {
        actor: options.actor,
        civId: options.civId,
        bus: options.bus,
        foreignCityEntryId: cityId,
      },
    );
    if (!movement.ok) {
      return assaultFailure(state, 'illegal-movement');
    }
    nextState = movement.state;
    nextState = {
      ...nextState,
      units: {
        ...nextState.units,
        [attackerId]: {
          ...requireIndex(nextState.units, attackerId),
          movementPointsLeft: 0,
          hasMoved: true,
          hasActed: true,
          hasCapturedCityThisTurn: true,
        },
      },
    };
  }

  return {
    ok: true,
    state: nextState,
    pending: {
      attackerId,
      cityId,
      targetCoord: { ...city.position },
      occupiedPopulation: Math.max(1, Math.floor(city.population / 2)),
      razeGold: computeRazeGold(city),
    },
  };
}

function computeRazeGold(city: City): number {
  const salvage = city.buildings.reduce((sum, buildingId) => {
    const building = BUILDINGS[buildingId];
    return sum + Math.floor((building?.productionCost ?? 0) / 2);
  }, 0);
  return 10 + salvage;
}

function buildCaptureResult(
  beforeTerritoryState: GameState,
  territoryResult: TerritoryRecalculationResult,
  outcome: MajorCityCaptureResult['outcome'],
  goldAwarded: number,
  capturedCityId?: string,
  elimination?: MajorCityCaptureResult['elimination'],
  bus?: EventBus,
): MajorCityCaptureResult {
  let postWorkState = capturedCityId
    ? normalizeCityWorkAfterTerritoryChange(territoryResult.state, capturedCityId).state
    : territoryResult.state;
  if (capturedCityId && bus) {
    postWorkState = handleCityLeftCiv(postWorkState, capturedCityId, bus);
    postWorkState = handleCityLeftForEventChains(postWorkState, capturedCityId, bus);
  }
  postWorkState = cancelInvalidNetworkPlans(postWorkState).state;
  return {
    state: postWorkState,
    outcome,
    goldAwarded,
    territoryEvents: buildTerritoryTileFlippedEvents(
      beforeTerritoryState,
      postWorkState,
      territoryResult.resolutions,
    ),
    elimination,
  };
}

function buildUnchangedCaptureResult(
  state: GameState,
  outcome: MajorCityCaptureResult['outcome'],
  goldAwarded: number,
): MajorCityCaptureResult {
  return { state, outcome, goldAwarded, territoryEvents: [] };
}

/**
 * #887 MR1: transition-owned `city-captured` Great General career events.
 *
 * Called by each *real* capture caller right after `resolveMajorCityCapture`
 * resolves — the human assault flow (`finalizePlayerCityAssaultChoice`) and the
 * AI major-turn path (`occupyMajorCity`). It is deliberately NOT invoked from
 * inside `resolveMajorCityCapture`, which also has scratch/lookahead callers
 * (`ai-tactics.ts`'s `applyPredictedAction`) whose state is discarded.
 *
 * Credits only the `newOwnerId` Generals who influenced the capturing
 * `attackerId` — an active issuer Last Stand hold, or a same-turn Seize grant —
 * or who influenced the garrison-breaking `precedingCombat`'s participants.
 * Never every General of the capturing civ. One event per distinct General
 * (a General who both held and Seize-granted the attacker still gets one).
 * `cityName` is passed in because a razed city is already gone from
 * `state.cities` by the time this runs.
 */
export function recordCityCaptureCareerEvents(
  state: GameState,
  cityId: string,
  cityName: string,
  newOwnerId: string,
  attackerId: string,
  precedingCombat?: CombatResult,
): GameState {
  const turn = state.turn;
  const influencing = new Set<string>();
  const consider = (unit: Unit | undefined): void => {
    if (!unit || unit.owner !== newOwnerId) return;
    const hold = unit.lastStandHold;
    if (hold?.generalDefinitionId && Number.isFinite(turn) && Number.isFinite(hold.expiresTurn) && turn <= hold.expiresTurn) {
      influencing.add(hold.generalDefinitionId);
    }
    if (unit.seizeGrantedBy?.generalDefinitionId && unit.seizeGrantedBy.turn === turn) {
      influencing.add(unit.seizeGrantedBy.generalDefinitionId);
    }
  };
  consider(state.units[attackerId]);
  if (precedingCombat) {
    consider(state.units[precedingCombat.attackerId]);
    consider(state.units[precedingCombat.defenderId]);
  }
  if (influencing.size === 0) return state;

  let out = state;
  for (const generalDefinitionId of influencing) {
    out = appendGeneralCareerEvent(out, newOwnerId, generalDefinitionId, {
      type: 'city-captured', turn, cityId, cityName,
    });
  }
  return out;
}

function reconquerBreakawayCity(
  state: GameState,
  ownerId: string,
  breakawayId: string,
  cityId: string,
): GameState {
  const owner = state.civilizations[ownerId];
  const breakaway = state.civilizations[breakawayId];
  const city = state.cities[cityId];
  if (!owner || !breakaway?.breakaway || !city) {
    throw new Error('Cannot reconquer missing breakaway state');
  }
  const tiles = Object.fromEntries(Object.entries(state.map.tiles).map(([key, tile]) => [
    key,
    tile.owner === breakawayId ? { ...tile, owner: ownerId } : tile,
  ]));
  return {
    ...state,
    map: { ...state.map, tiles },
    cities: {
      ...state.cities,
      [cityId]: { ...city, owner: ownerId, unrestLevel: 1 as const, unrestTurns: 0 },
    },
    civilizations: {
      ...state.civilizations,
      [ownerId]: { ...owner, cities: owner.cities.includes(cityId) ? owner.cities : [...owner.cities, cityId] },
      [breakawayId]: { ...breakaway, cities: breakaway.cities.filter(id => id !== cityId) },
    },
  };
}

export function resolveMajorCityCapture(
  state: GameState,
  cityId: string,
  newOwnerId: string,
  disposition: MajorCityCaptureDisposition,
  turn: number,
  bus?: EventBus,
): MajorCityCaptureResult {
  const city = state.cities[cityId];
  if (!city) {
    return buildUnchangedCaptureResult(state, 'razed', 0);
  }

  const previousOwnerId = city.owner;
  const previousOwner = state.civilizations[previousOwnerId];
  const capturingCiv = state.civilizations[newOwnerId];
  if (!capturingCiv || previousOwnerId === newOwnerId) {
    return buildUnchangedCaptureResult(state, 'razed', 0);
  }

  const forcedDisposition: MajorCityCaptureDisposition = disposition;

  // #1506 MR09: an occupied city leaves its old owner's control, so its commitment is released against the
  // OLD owner's ledger first (the captor never inherits that stock) and the captor funds inherited work from
  // its own ledger afterwards -- the rule every other ownership transfer (`transferCapturedCityOwnership`)
  // already applies.
  const released = forcedDisposition === 'occupy' ? releaseCityMaterialCommitment(state, cityId) : state;
  const releasedCity = requireIndex(released.cities, cityId);

  if (forcedDisposition === 'occupy' && previousOwner?.breakaway?.originOwnerId === newOwnerId) {
    const reconquered = beginCityMaterialOccurrence(
      reconquerBreakawayCity(released, newOwnerId, previousOwnerId, cityId),
      cityId,
    );
    const withoutProjects = removeNationalProjectsHostedBy(
      handOverCity(reconquered, cityId, newOwnerId),
      cityId,
    );
    // The breakaway's aircraft based here follow the rule every other capture applies; a breakaway
    // that survives the loss (a settler) otherwise kept a jet on the captor's airfield.
    const nextState = resolveAirBaseLoss(
      withoutProjects,
      { kind: 'city', cityId },
      { kind: 'captured', victorId: newOwnerId },
    ).state;
    // Reconquest keeps its population/unrest rules, but losing sovereignty
    // follows the same cityless-survival contract as any other capture.
    const liveness = reconcileCivilizationLiveness(state, nextState, newOwnerId);
    const elimination = liveness.transitions.find(transition =>
      transition.kind === 'eliminated' && transition.civId === previousOwnerId);
    const territoryResult = recalculateTerritory(liveness.state, {
      reason: 'capture',
      preserveCurrentHolderOnTie: true,
    });
    return buildCaptureResult(
      liveness.state,
      territoryResult,
      'occupied',
      0,
      cityId,
      elimination?.kind === 'eliminated' ? elimination : undefined,
      bus,
    );
  }

  if (forcedDisposition === 'occupy') {
    const occupiedCity: City = {
      ...releasedCity,
      owner: newOwnerId,
      population: Math.max(1, Math.floor(city.population / 2)),
      conquestTurn: turn,
      // #1338: a levy belongs to the ruler who imposed it; a new captor never
      // inherits it.
      levy: undefined,
      levyChangedTurn: undefined,
      unrestLevel: 0,
      unrestTurns: 0,
      spyUnrestBonus: 0,
      occupation: {
        originalOwnerId: previousOwnerId,
        turnsRemaining: 10,
      },
    };

    const nextState: GameState = {
      ...released,
      cities: {
        ...released.cities,
        [cityId]: occupiedCity,
      },
      civilizations: {
        ...released.civilizations,
        ...(previousOwner ? {
          [previousOwnerId]: {
            ...previousOwner,
            cities: previousOwner.cities.filter(id => id !== cityId),
            // nearDefeat flag: true when previous owner now has ≤ 1 city
            // Used by audio system and handoff payload computation
            nearDefeat: previousOwner.cities.filter(id => id !== cityId).length <= 1,
          },
        } : {}),
        [newOwnerId]: {
          ...capturingCiv,
          cities: capturingCiv.cities.includes(cityId) ? capturingCiv.cities : [...capturingCiv.cities, cityId],
          // Clear nearDefeat flag when gaining a city
          nearDefeat: capturingCiv.cities.includes(cityId) ? capturingCiv.nearDefeat : false,
          // #544 MR3: city capture is a Great General progress bonus. This branch is
          // reached only for a genuine capture-from-another-civ (the breakaway
          // reconquest branch above already returned early), so no anti-farming
          // exclusion is needed here beyond that early return.
          generalProgress: awardGeneralProgress(capturingCiv, GENERAL_PROGRESS_AWARDS.cityCapture),
        },
      },
    };
    const afterProjectLoss = removeNationalProjectsHostedBy(
      handOverCity(beginCityMaterialOccurrence(nextState, cityId), cityId, newOwnerId),
      cityId,
    );
    const afterAircraft = resolveAirBaseLoss(
      afterProjectLoss,
      { kind: 'city', cityId },
      { kind: 'captured', victorId: newOwnerId },
    ).state;
    // Record earned capture facts while both combatants still participate;
    // elimination may conclude their war and remove operational war goals.
    const withCapture = applyCaptureBookkeeping(afterAircraft, state, newOwnerId, previousOwnerId, cityId, city.name, turn, bus);
    const liveness = reconcileCivilizationLiveness(state, withCapture, newOwnerId);
    const elimination = liveness.transitions.find(transition =>
      transition.kind === 'eliminated' && transition.civId === previousOwnerId);
    const stateAfterWarGoals = liveness.state;
    const territoryResult = recalculateTerritory(stateAfterWarGoals, {
      reason: 'capture',
      preserveCurrentHolderOnTie: true,
    });

    return buildCaptureResult(
      stateAfterWarGoals,
      territoryResult,
      'occupied',
      0,
      cityId,
      elimination?.kind === 'eliminated' ? {
        civId: elimination.civId,
        eliminatedBy: elimination.eliminatedBy,
        removedUnitIds: elimination.removedUnitIds,
        removedSpyIds: elimination.removedSpyIds,
      } : undefined,
      bus,
    );
  }

  const goldAwarded = computeRazeGold(city);
  // #1506 MR09: a razed city releases its active commitment immediately; the old owner keeps only
  // free stock, and any migration assistance on it expires.
  // Its airfield goes with it: every aircraft based there rebases to another of its owner's bases,
  // or is lost (`facility-removed`), before the city record is deleted. Without this the aircraft
  // stayed based at a city that no longer existed.
  const releasedState = resolveAirBaseLoss(
    releaseRecordsOfRemovedCity(state, cityId),
    { kind: 'city', cityId },
    { kind: 'facility-removed' },
  ).state;
  const razedPreviousOwner = releasedState.civilizations[previousOwnerId];
  const razingCiv = releasedState.civilizations[newOwnerId] ?? capturingCiv;
  const nextCivilizations = {
    ...releasedState.civilizations,
    ...(razedPreviousOwner ? {
      [previousOwnerId]: {
        ...razedPreviousOwner,
        cities: razedPreviousOwner.cities.filter(id => id !== cityId),
        diplomacy: modifyRelationship(razedPreviousOwner.diplomacy, newOwnerId, -40),
        // nearDefeat flag: true when previous owner now has ≤ 1 city (raze path)
        nearDefeat: razedPreviousOwner.cities.filter(id => id !== cityId).length <= 1,
      },
    } : {}),
    [newOwnerId]: {
      ...razingCiv,
      gold: (Number.isFinite(razingCiv.gold) ? razingCiv.gold : 0) + goldAwarded,
      // #544 MR3: razing is still a genuine capture-from-another-civ (the
      // reconquest branch already returned early above), so it earns the
      // same city-capture General progress bonus as occupying.
      generalProgress: awardGeneralProgress(razingCiv, GENERAL_PROGRESS_AWARDS.cityCapture),
    },
  };

  const nextCities = { ...releasedState.cities };
  delete nextCities[cityId];

  const nextState: GameState = {
    ...releasedState,
    cities: nextCities,
    civilizations: nextCivilizations,
  };
  // #591 MR4: cityFaith, the wonder project and the national projects were released with the city's
  // other records above (`releaseRecordsOfRemovedCity`); an occupied city keeps them with its record.
  const withCapture = applyCaptureBookkeeping(nextState, state, newOwnerId, previousOwnerId, cityId, city.name, turn, bus);
  const liveness = reconcileCivilizationLiveness(state, withCapture, newOwnerId);
  const elimination = liveness.transitions.find(transition =>
    transition.kind === 'eliminated' && transition.civId === previousOwnerId);
  const stateAfterWarGoals = liveness.state;
  const territoryResult = recalculateTerritory(stateAfterWarGoals, {
    reason: 'raze',
    preserveCurrentHolderOnTie: true,
  });

  return buildCaptureResult(
    stateAfterWarGoals,
    territoryResult,
    'razed',
    goldAwarded,
    cityId,
    elimination?.kind === 'eliminated' ? {
      civId: elimination.civId,
      eliminatedBy: elimination.eliminatedBy,
      removedUnitIds: elimination.removedUnitIds,
      removedSpyIds: elimination.removedSpyIds,
    } : undefined,
    bus,
  );
}

/**
 * After a city changes hands without a battle, nothing of another owner may stay inside it. A
 * military capture needs an empty city first; a settlement cession, a spy's flip_loyalty or a
 * religious defection can happen with the old owner's units still there, which left a foreign
 * garrison in the new owner's city and an aircraft based at an airfield its owner no longer held.
 *
 * - Aircraft based at the city are resolved by the same rule a captured city uses
 *   (`resolveAirBaseLoss`, `captured`).
 * - Every other map unit on the city tile that the new owner does not own steps out by the shared
 *   stranded-unit rule (`findStrandedUnitExit`: the nearest legal tile within 3, else home to its own
 *   capital). Cargo moves with its ship. A unit with nowhere legal to go stays; nothing is deleted.
 */

function moveForeignOccupantsOut(state: GameState, cityId: string): GameState {
  const city = state.cities[cityId];
  if (!city) return state;
  let next = resolveAirBaseLoss(state, { kind: 'city', cityId }, { kind: 'captured', victorId: city.owner }).state;
  const cityKey = hexKey(city.position);
  const occupants = Object.values(next.units)
    .filter(unit => !unit.transportId && !unit.airBase && unit.owner !== city.owner && hexKey(unit.position) === cityKey)
    .map(unit => unit.id)
    .sort();
  if (occupants.length === 0) return next;
  for (const unitId of occupants) {
    const unit = next.units[unitId];
    if (!unit) continue;
    const home = getCapitalCityId(next, unit.owner);
    const destination = findStrandedUnitExit(next, unit, city.position, home ? next.cities[home]?.position : undefined);
    if (!destination) continue;
    next = { ...next, units: { ...next.units, [unitId]: { ...unit, position: { ...destination } } } };
    if ((unit.cargoUnitIds?.length ?? 0) > 0) next = syncTransportCargoPositions(next, unitId);
  }
  return next;
}

export function transferCapturedCityOwnership(
  state: GameState,
  cityId: string,
  newOwnerId: string,
  turn: number,
): GameState {
  const city = state.cities[cityId];
  if (!city) {
    return state;
  }

  const previousOwnerId = city.owner;
  const previousOwner = state.civilizations[previousOwnerId];
  const capturingCiv = state.civilizations[newOwnerId];
  if (!capturingCiv || previousOwnerId === newOwnerId) {
    return state;
  }

  // #1506 MR09: the city leaves the old owner's control. Release its commitment against the OLD
  // owner's ledger first, so the conqueror never inherits stock or migration assistance; the new
  // owner then funds inherited work from its own ledger below.
  const releasedState = releaseCityMaterialCommitment(state, cityId);
  const releasedCity = requireIndex(releasedState.cities, cityId);

  if (previousOwner?.breakaway?.originOwnerId === newOwnerId) {
    const nextState = moveForeignOccupantsOut(removeNationalProjectsHostedBy(
      handOverCity(
        reconquerBreakawayCity(releasedState, newOwnerId, previousOwnerId, cityId),
        cityId,
        newOwnerId,
      ),
      cityId,
    ), cityId);
    return recalculateTerritory(
      reconcileCivilizationLiveness(releasedState, beginCityMaterialOccurrence(nextState, cityId), newOwnerId).state,
      { reason: 'capture', preserveCurrentHolderOnTie: true },
    ).state;
  }

  const nextState: GameState = {
    ...releasedState,
    cities: {
      ...releasedState.cities,
      [cityId]: {
        ...releasedCity,
        owner: newOwnerId,
        conquestTurn: turn,
        // #1338: no captor inherits the previous ruler's levy.
        levy: undefined,
        levyChangedTurn: undefined,
        unrestLevel: 0,
        unrestTurns: 0,
        spyUnrestBonus: 0,
      },
    },
    civilizations: {
      ...releasedState.civilizations,
      ...(previousOwner ? {
        [previousOwnerId]: {
          ...previousOwner,
          cities: previousOwner.cities.filter(id => id !== cityId),
        },
      } : {}),
      [newOwnerId]: {
        ...capturingCiv,
        cities: capturingCiv.cities.includes(cityId) ? capturingCiv.cities : [...capturingCiv.cities, cityId],
      },
    },
  };
  const eliminatedState = reconcileCivilizationLiveness(
    releasedState,
    beginCityMaterialOccurrence(moveForeignOccupantsOut(removeNationalProjectsHostedBy(handOverCity(nextState, cityId, newOwnerId), cityId), cityId), cityId),
    newOwnerId,
  ).state;
  return cancelInvalidNetworkPlans(recalculateTerritory(eliminatedState, {
    reason: 'capture',
    preserveCurrentHolderOnTie: true,
  }).state).state;
}
