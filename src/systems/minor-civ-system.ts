import type { IdCounters } from '@/kernel/ids';
import { workingStateOf, type WorkingState } from '@/core/working-state';
import { draftOf } from '@/kernel/immutability';
import { requireIndex } from '@/systems/record-entry';
import { updateMajorCiv, withMajorCiv } from '@/systems/civilization-liveness';
import type { DiplomacyState } from '@/core/types/diplomacy';
import type {
  GameMap,
  GameState,
  MinorCivArchetype,
  MinorCivState,
  HexCoord,
  City,
  Unit,
} from '@/core/types';
import type { AIObjectiveTarget, AIStrategicPlan } from '@/core/types/ai';
import type { EventBus } from '@/kernel/event-bus';
import { createEmptyOpponentAIState } from '@/systems/empty-opponent-ai-state';
import { OPPONENT_CHALLENGE_PROFILES, resolveOpponentChallenge } from '@/systems/opponent-challenge';
import { isAlwaysHostilePair } from '@/kernel/owner-kind';
import { getOwnedUnitCount } from '@/systems/unit-ownership';
import { MINOR_CIV_DEFINITIONS } from './minor-civ-definitions';
import { createSimulationRng } from '@/kernel/simulation-rng';
import { resolveWorldAge } from './tech-definitions';
import type { WorldAge } from './era-types';
import { resolveCombatEra, resolveNeutralPressureEra } from './era-resolution';
import { createDiplomacyState, modifyRelationship } from './diplomacy-state';
import { applyVassalageWarConsequences } from './diplomacy-system';
import {
  hexKey,
  mapDistance,
  mapNeighbors,
  firstStepOnOpenRoute,
} from '@/kernel/hex-utils';
import { UNIT_DEFINITIONS } from './unit-definitions';
import { createUnit, resetUnitTurn } from './unit-lifecycle';
import { findCityUnitSpawnTile } from './unit-spawn-placement';
import { foundCity } from './city-system';
import { replaceCity } from './city-ownership';
import { collectUsedCityNames } from './city-name-system';
import { generateQuest } from './quest-system';
import { perceiveLocally, type MinorCivView } from './actor-perception';
import { isMinorCivAtWar, isMinorCivHostileToOwner, withMinorCiv, retireMinorCiv } from './minor-civ-diplomacy';
import { createDefaultMinorCivEconomyState, processMinorCivEconomyTurn } from './minor-civ-economy-system';
import { deterministicCombatSeed, resolveCombat } from './combat-system';
import { buildCombatContextForDefender } from './combat-context';
import { hasDiscoveredMinorCiv } from './discovery-system';
import { canAttackByProfileOnMap } from './attack-targeting';
import {
  type ChainTransition,
  emitMinorCivQuestTransitions,
  getMinorCivRelationshipStatus,
  isMinorCivAllianceActive,
  reconcileMinorCivQuestTurn,
} from './quest-chain-system';
import { executeUnitMove } from './unit-movement-system';
import { getBlockingMapEntityKeysForOwner } from './unit-movement-legality';
import { canUnitAttackTarget, resolveUnitVsUnitAttack } from './attack-targeting';
import { applyCombatOutcomeToState } from './combat-reward-system';
import { buildCombatPresentation } from './viewer-event-presentation';
import {
  applyRegionalGrievanceForMinorCivConquest,
  processMinorCivCoalitionsTurn,
  processMinorCivRegionalGrievanceTurn,
} from './minor-civ-coalition-system';
import {
  processMinorCivLeagueTurn,
  registerMinorCivLeagueEligibility,
  reconcileMinorCivLeagues,
} from './minor-civ-league-system';
import { removeUnits } from '@/systems/unit-removal-system';
import { settleStrandedUnits } from '@/systems/unit-spawn-placement';
import { createStartQualityIndex } from '@/systems/start-quality';
import { getPolarRowBand } from '@/systems/geo-latitude';
import { isGeographicMapScript } from '@/systems/geo-map-data';
import { createUnitForCiv, withNewOwner } from './unit-trained-movement-bonus';
import { applyResearchGain } from './tech-completion-system';
import { isOnAnotherLandmass } from './landmass-tagger';

const PLACEMENT_COUNTS: Record<string, [number, number]> = {
  small: [2, 4],
  medium: [4, 6],
  large: [6, 8],
};

const IMPASSABLE: Set<string> = new Set(['ocean', 'coast', 'mountain']);

export interface PlacementResult {
  minorCivs: Record<string, MinorCivState>;
  cities: Record<string, City>;
  units: Record<string, Unit>;
}

export function placeMinorCivs(
  state: WorkingState,
  mapSize: 'small' | 'medium' | 'large',
): PlacementResult {
  const [min, max] = PLACEMENT_COUNTS[mapSize] ?? [2, 4];

  // #982: was seeded from a placement seed string independent of `state.gameId`
  // (missing gameId entirely). Placement is a one-time-per-campaign event
  // (called once during createNewGame, before state.gameId is used for
  // anything else), so `state.gameId` alone -- with a fixed event tag --
  // already gives full campaign-scoped identity; the caller no longer needs
  // to pass a separate seed string.
  const rng = createSimulationRng(state, { domain: 'minor-civ-placement', eventId: mapSize });

  const count = min + Math.floor(rng() * (max - min + 1));

  // Shuffle definitions
  const shuffled = [...MINOR_CIV_DEFINITIONS].sort(() => rng() - 0.5);
  // shortlist-cut: a failed placement is about the map, not the definition, so the next definition would fail too
  const selected = shuffled.slice(0, count);

  // Get positions to avoid
  // Placed starts plus every homeland a human may still choose (design 2026-11-25, Phase C): a city-state is kept clear
  // of all of them, so whichever start a player picks has the same neighbours it was promised.
  const startPositions = [
    ...Object.values(state.units).filter(u => u.type === 'settler').map(u => u.position),
    ...Object.values(state.civilizations).flatMap(civ => civ.homelandChoice?.options.map(option => option.coord) ?? []),
  ];
  const cityPositions = Object.values(state.cities).map(c => c.position);
  // Camps are placed before city-states at game creation, and the city (and its garrison) must not
  // land on one: a unit on a camp tile is an illegal blocking occupancy (#1648).
  const campPositions = Object.values(state.barbarianCamps).map(camp => camp.position);

  // Get passable tiles
  const candidates = Object.values(state.map.tiles)
    .filter(t => !IMPASSABLE.has(t.terrain) && !t.wonder)
    .map(t => t.coord)
    .sort(() => rng() - 0.5);

  // Design 2026-11-25 (B5): the one start-quality floor. A city-state builds land units only (#952), so one on a
  // tiny island or polar strip is stranded for the whole game.
  const quality = createStartQualityIndex(state.map, {
    polarRows: isGeographicMapScript(state.mapScript)
      ? getPolarRowBand(state.mapScript, state.map.height)
      : undefined,
  });
  const livable = (pos: HexCoord): boolean => quality.passesFloor(pos, 'city-state');

  const majorCivIds = Object.keys(state.civilizations);
  const placedPositions: HexCoord[] = [];
  const result: PlacementResult = {
    minorCivs: {},
    cities: { ...state.cities },
    units: { ...state.units },
  };

  for (const def of selected) {
    const pos = findValidPosition(
      state.map,
      livable,
      candidates,
      startPositions,
      cityPositions,
      placedPositions,
      campPositions,
    );
    if (!pos) continue;

    placedPositions.push(pos);

    // Create city with archetype buildings
    const city = foundCity(`mc-${def.id}`, pos, state.map, state.idCounters, {
      civType: def.id,
      namingPool: [def.name],
      civName: def.name,
      usedNames: new Set([...collectUsedCityNames(state), ...Object.values(result.cities).map(city => city.name)]),
    });
    city.population = 3;
    const archetypeBuilding = def.archetype === 'militaristic' ? 'barracks'
      : def.archetype === 'mercantile' ? 'marketplace'
      : 'library';
    if (!city.buildings.includes(archetypeBuilding)) {
      city.buildings.push(archetypeBuilding);
    }
    result.cities[city.id] = city;

    // Create garrison unit
    const garrison = createUnit('warrior', `mc-${def.id}`, pos, state.idCounters);
    result.units[garrison.id] = garrison;

    // Create minor civ state
    const mcState: MinorCivState = {
      id: `mc-${def.id}`,
      definitionId: def.id,
      cityId: city.id,
      units: [garrison.id],
      diplomacy: createDiplomacyState(majorCivIds, `mc-${def.id}`, 0),
      activeQuests: {},
      chainStatusByCiv: {},
      questCooldownUntilByCiv: {},
      lastNotifiedStatusByCiv: {},
      regionalGrievanceByCiv: {},
      isDestroyed: false,
      garrisonCooldown: 0,
      lastEraUpgrade: 1,
      foundedTurn: state.turn,
      economy: createDefaultMinorCivEconomyState(state),
    };

    result.minorCivs[mcState.id] = mcState;
  }

  return result;
}

function findValidPosition(
  map: GameMap,
  livable: (pos: HexCoord) => boolean,
  candidates: HexCoord[],
  startPositions: HexCoord[],
  cityPositions: HexCoord[],
  placedPositions: HexCoord[],
  campPositions: HexCoord[],
): HexCoord | null {
  // Applied while walking the already-shuffled candidates (not by pre-filtering them), so the random
  // stream and every placement that never touched a camp are exactly what they were.
  const separated = (pos: HexCoord): boolean => {
    if (campPositions.some(c => mapDistance(map, pos, c) === 0)) return false;
    if (startPositions.some(s => mapDistance(map, pos, s) < 8)) return false;
    if (cityPositions.some(c => mapDistance(map, pos, c) < 6)) return false;
    if (placedPositions.some(p => mapDistance(map, pos, p) < 10)) return false;
    return true;
  };
  // The first separated candidate that passes the city-state start-quality floor (design 2026-11-25, B5). None
  // passing means no city-state here: fewer city-states, never a stranded one. Walks the already-shuffled
  // candidates, so the random stream is unchanged.
  for (const pos of candidates) {
    if (separated(pos) && livable(pos)) return pos;
  }
  return null;
}

// === Turn Processing ===

/** Elimination ends hostilities without a negotiated peace or relationship change. */
function withoutDestroyedMinorCivWars(state: GameState, minorCivId: string): GameState {
  const withoutWar = (diplomacy: DiplomacyState): DiplomacyState => (
    { ...diplomacy, atWarWith: diplomacy.atWarWith.filter(id => id !== minorCivId) }
  );
  let next = withMinorCiv(state, minorCivId, {
    diplomacy: { ...requireIndex(state.minorCivs, minorCivId).diplomacy, atWarWith: [] },
  });
  for (const [civId, civ] of Object.entries(state.civilizations)) {
    if (!civ.diplomacy.atWarWith.includes(minorCivId)) continue;
    next = withMajorCiv(next, civId, current => ({ ...current, diplomacy: withoutWar(current.diplomacy) }));
  }
  for (const [otherId, other] of Object.entries(next.minorCivs)) {
    if (other.diplomacy.atWarWith.includes(minorCivId)) {
      next = withMinorCiv(next, otherId, { diplomacy: withoutWar(other.diplomacy) });
    }
  }
  return next;
}

/** The city-states' turn. */
export function processMinorCivTurn(state: GameState, bus: EventBus): GameState {
  let nextState = state;
  // All member-owned grievance decay must settle before compact readiness or an
  // individual member economy observes the shared state for this world turn.
  for (const mcId of Object.keys(nextState.minorCivs).sort()) {
    const minorCiv = requireIndex(nextState.minorCivs, mcId);
    if (minorCiv.isDestroyed) {
      // Older saves can still carry a war with this city-state.
      nextState = withoutDestroyedMinorCivWars(nextState, mcId);
      continue;
    }
    if (!MINOR_CIV_DEFINITIONS.some(definition => definition.id === minorCiv.definitionId)) continue;
    nextState = processMinorCivRegionalGrievanceTurn(nextState, mcId);
  }
  nextState = processMinorCivLeagueTurn(nextState);
  const opponentAI = nextState.opponentAI ?? createEmptyOpponentAIState();
  const { minorCivs: settledMinorCivs, cities: settledCities } = nextState;
  nextState = {
    ...nextState,
    opponentAI: {
      ...opponentAI,
      minorCivs: Object.fromEntries(
        Object.entries(opponentAI.minorCivs).filter(([minorCivId]) => {
          const minor = settledMinorCivs[minorCivId];
          return Boolean(minor && !minor.isDestroyed && settledCities[minor.cityId]);
        }),
      ),
    },
  };
  for (const mcId of Object.keys(nextState.minorCivs).sort()) {
    let mc = requireIndex(nextState.minorCivs, mcId);
    if (mc.isDestroyed) continue;

    const def = MINOR_CIV_DEFINITIONS.find(d => d.id === mc.definitionId);
    if (!def) continue;

    const units = { ...nextState.units };
    for (const unitId of mc.units) {
      const unit = units[unitId];
      if (unit) units[unitId] = resetUnitTurn(unit);
    }
    nextState = { ...nextState, units };
    const economyResult = processMinorCivEconomyTurn(nextState, mcId, bus);
    nextState = economyResult.state;
    mc = requireIndex(nextState.minorCivs, mcId);
    const planned = planPurposefulMinorCivTurn(nextState, mcId);
    const planning = nextState.opponentAI ?? createEmptyOpponentAIState();
    const { [mcId]: _previousPlan, ...otherPlans } = planning.minorCivs;
    nextState = {
      ...nextState,
      opponentAI: {
        ...planning,
        minorCivs: planned.plan ? { ...planning.minorCivs, [mcId]: planned.plan } : otherPlans,
      },
    };
    nextState = executePurposefulMinorCivOrders(nextState, planned, bus);
    nextState = processQuests(nextState, mcId, def, bus);
    mc = requireIndex(nextState.minorCivs, mcId);
    nextState = applyAllyBonuses(nextState, mc, def, bus);
    mc = requireIndex(nextState.minorCivs, mcId);
    nextState = processGarrison(nextState, mc);
    nextState = emitRelationshipThresholds(nextState, requireIndex(nextState.minorCivs, mcId), bus);
  }

  nextState = processMinorCivCoalitionsTurn(nextState);

  return reconcileMinorCivLeagues(applyVassalageWarConsequences(state, nextState, bus));
}

export interface PurposefulMinorCivPlanResult {
  plan: AIStrategicPlan | null;
  moveOrders: Array<{ unitId: string; to: HexCoord }>;
  attackOrders: Array<{ attackerUnitId: string; defenderUnitId: string }>;
}

const MINOR_OPERATIONAL_RADIUS = 6;
const MINOR_RESOURCE_RADIUS = 4;

function makeMinorPlan(
  state: GameState,
  mc: MinorCivState,
  aim: AIObjectiveTarget<'defend' | 'repel' | 'support-ally'>,
  reason: AIStrategicPlan['reasonCodes'][number],
): AIStrategicPlan {
  const city = requireIndex(state.cities, mc.cityId);
  const { objective, target } = aim;
  return {
    id: `minor-plan:${mc.id}:${state.turn}:${objective}`,
    actorId: mc.id,
    ...aim,
    theaterId: `minor:${mc.id}`,
    phase: target.kind === 'region' ? 'scouting' : 'advancing',
    reasonCodes: [reason],
    commitment: objective === 'defend' ? 1 : 0.7,
    createdTurn: state.turn,
    reconsiderAfterTurn: state.turn + 2,
    expiresAfterTurn: state.turn + 6,
    lastProgressTurn: state.turn,
    rallyPoint: { ...city.position },
    requiredRoles: { frontline: 1 },
    assignedUnitIds: mc.units.filter(unitId => Boolean(state.units[unitId])).sort(),
  };
}

function minorPlanPosition(state: GameState, plan: AIStrategicPlan): HexCoord | null {
  if (plan.target.kind === 'unit') return state.units[plan.target.id]?.position ?? null;
  if (plan.target.kind === 'city') return state.cities[plan.target.id]?.position ?? null;
  if (plan.target.kind === 'camp') return state.barbarianCamps[plan.target.id]?.position ?? null;
  return plan.target.kind === 'resource' ? plan.target.position : plan.target.anchor;
}

function chooseMinorStep(
  state: GameState,
  unit: Unit,
  target: HexCoord,
): HexCoord | null {
  const occupied = new Set(Object.values(state.units)
    .filter(candidate => candidate.id !== unit.id && !candidate.transportId)
    .map(candidate => hexKey(candidate.position)));
  // #1704 (A3): the canonical blocker rule (foreign cities, barbarian camps, pirate enclaves). Without
  // it a city-state unit walked onto a pirate stronghold's tile; see movement-actions.md, "World-actor
  // step/spawn placement".
  const blocked = getBlockingMapEntityKeysForOwner(state, unit.owner);
  const isOpen = (coord: HexCoord): boolean => {
    const terrain = state.map.tiles[hexKey(coord)]?.terrain;
    return terrain !== undefined && terrain !== 'ocean' && terrain !== 'coast' && terrain !== 'mountain'
      && !occupied.has(hexKey(coord)) && !blocked.has(hexKey(coord));
  };
  // #2302: a route round what is in the way first; the straight-line step only when the search finds none.
  return firstStepOnOpenRoute(state.map, unit.position, target, isOpen) ?? mapNeighbors(state.map, unit.position)
    .filter(coord => isOpen(coord) && mapDistance(state.map, coord, target) < mapDistance(state.map, unit.position, target))
    // straight-line: the fallback when no route to the target is found
    .sort((a, b) =>
      mapDistance(state.map, a, target) - mapDistance(state.map, b, target)
      || a.q - b.q
      || a.r - b.r)[0] ?? null;
}

function isAlliedDefenseTarget(state: GameState, mc: MinorCivState, unit: Unit): boolean {
  return Object.entries(mc.chainStatusByCiv).some(([allyId, status]) => {
    if (status.status !== 'allied') return false;
    const ally = state.civilizations[allyId];
    if (!ally?.diplomacy.atWarWith.includes(unit.owner)) return false;
    return ally.cities.some(cityId => {
      const city = state.cities[cityId];
      return city && mapDistance(state.map, city.position, unit.position) <= 2;
    }) || ally.units.some(unitId => {
      const allyUnit = state.units[unitId];
      return allyUnit && mapDistance(state.map, allyUnit.position, unit.position) <= 1;
    });
  });
}

/** The units in the city-state's view it may fight: those on `from`'s landmass first, then nearest. */
function nearestHostiles(state: GameState, view: MinorCivView, from: HexCoord): Unit[] {
  const elsewhere = (unit: Unit) => Number(isOnAnotherLandmass(state.map, from, unit.position));
  return view.foreignUnits
    .filter(unit => isMinorCivHostileToOwner(state, view.actorId, unit.owner))
    // straight-line: a threat ranking inside the operational radius; a city-state marches only on its own landmass
    .sort((a, b) =>
      elsewhere(a) - elsewhere(b)
      || mapDistance(state.map, from, a.position) - mapDistance(state.map, from, b.position)
      || a.id.localeCompare(b.id));
}

export function planPurposefulMinorCivTurn(
  state: GameState,
  minorCivId: string,
): PurposefulMinorCivPlanResult {
  const mc = state.minorCivs[minorCivId];
  const city = mc ? state.cities[mc.cityId] : undefined;
  if (!mc || mc.isDestroyed || !city) {
    return { plan: null, moveOrders: [], attackOrders: [] };
  }
  const definition = MINOR_CIV_DEFINITIONS.find(candidate => candidate.id === mc.definitionId);
  if (!definition) return { plan: null, moveOrders: [], attackOrders: [] };

  const view = perceiveLocally('minor', state.map, Object.values(state.units), {
    actorId: mc.id,
    origins: [city.position],
    radius: MINOR_OPERATIONAL_RADIUS,
    isOwn: owner => owner === mc.id,
  });
  const legalHostiles = nearestHostiles(state, view, city.position);
  const immediateCityThreat = legalHostiles.find(unit =>
    mapDistance(state.map, city.position, unit.position) <= 2);

  const resourceCoords = city.ownedTiles
    .filter(coord => {
      const tile = state.map.tiles[hexKey(coord)];
      return mapDistance(state.map, city.position, coord) <= MINOR_RESOURCE_RADIUS
        && !!tile?.resource
        && tile.improvement !== 'none'
        && tile.improvementTurnsLeft === 0;
    });
  const resourceThreat = legalHostiles.find(unit =>
    resourceCoords.some(coord => mapDistance(state.map, coord, unit.position) <= 1));
  const alwaysHostile = definition.archetype === 'militaristic'
    ? legalHostiles.find(unit => isAlwaysHostilePair(mc.id, unit.owner))
    : undefined;
  const allyThreat = legalHostiles.find(unit => isAlliedDefenseTarget(state, mc, unit));
  const recentAggressorIds = new Set(mc.diplomacy.events
    .filter(event => event.type === 'military_attacked' && state.turn - event.turn <= 6)
    .map(event => event.otherCiv));
  const retaliatoryTarget = legalHostiles.find(unit => recentAggressorIds.has(unit.owner));

  const chosen = immediateCityThreat
    ?? resourceThreat
    ?? alwaysHostile
    ?? allyThreat
    ?? retaliatoryTarget;
  let objective: 'defend' | 'repel' | 'support-ally' = 'defend';
  let reason: AIStrategicPlan['reasonCodes'][number] = 'homeland-secure';
  if (chosen === alwaysHostile && chosen !== immediateCityThreat && chosen !== resourceThreat) {
    objective = 'repel';
    reason = 'nearby-opportunity';
  } else if (chosen === allyThreat && chosen !== immediateCityThreat && chosen !== resourceThreat) {
    objective = 'support-ally';
    reason = 'alliance-obligation';
  } else if (chosen === retaliatoryTarget && chosen !== immediateCityThreat && chosen !== resourceThreat) {
    objective = 'repel';
    reason = 'retaliate-recent-attack';
  } else if (chosen) {
    reason = 'urgent-defense';
  }

  let plan = makeMinorPlan(state, mc, chosen
    ? { objective, target: { kind: 'unit', id: chosen.id, lastKnownPosition: { ...chosen.position } } }
    : { objective: 'defend', target: { kind: 'region', id: `patrol:${mc.id}`, anchor: { ...city.position } } }, reason);
  const existing = state.opponentAI?.minorCivs[mc.id];
  const existingPosition = existing ? minorPlanPosition(state, existing) : null;
  const existingTargetRemainsHostile = existing?.target.kind !== 'unit'
    || Boolean(
      state.units[existing.target.id]
      && isMinorCivHostileToOwner(state, mc.id, requireIndex(state.units, existing.target.id).owner),
    );
  const existingMatchesChosen = Boolean(
    chosen
    && existing?.target.kind === 'unit'
    && existing.target.id === chosen.id,
  );
  if (
    !immediateCityThreat
    && existing
    && existing.target.kind !== 'city'
    && existingPosition
    && existingTargetRemainsHostile
    && state.turn <= existing.expiresAfterTurn
    && mapDistance(state.map, city.position, existingPosition) <= MINOR_OPERATIONAL_RADIUS
    && (!chosen || existingMatchesChosen)
  ) {
    plan = { ...existing, assignedUnitIds: plan.assignedUnitIds };
  }

  const profile = OPPONENT_CHALLENGE_PROFILES[resolveOpponentChallenge(state)];
  const challengeThreshold = resolveOpponentChallenge(state) === 'explorer'
    ? 1.15
    : resolveOpponentChallenge(state) === 'veteran' ? 0.9 : 1;
  const archetypeThreshold = definition.archetype === 'militaristic' ? 0.9 : 1.2;
  const ownStrength = mc.units.reduce((total, unitId) => {
    const unit = state.units[unitId];
    return total + (unit ? UNIT_DEFINITIONS[unit.type].strength : 0);
  }, 0);
  const targetPosition = minorPlanPosition(state, plan) ?? city.position;
  const targetUnit = plan.target.kind === 'unit' ? state.units[plan.target.id] : undefined;
  const targetStrength = targetUnit ? UNIT_DEFINITIONS[targetUnit.type].strength : 0;
  const leavingHome = mapDistance(state.map, city.position, targetPosition) > 3;
  const requiredRatio = leavingHome ? archetypeThreshold * challengeThreshold : 0.75;
  const authorized = targetStrength === 0 || ownStrength >= targetStrength * Math.max(0.75, requiredRatio);
  const moveOrders: PurposefulMinorCivPlanResult['moveOrders'] = [];
  const attackOrders: PurposefulMinorCivPlanResult['attackOrders'] = [];

  for (const unitId of [...mc.units].sort()) {
    const unit = state.units[unitId];
    if (
      !unit
      || (typeof unit.health === 'number' && (!Number.isFinite(unit.health) || unit.health <= 0))
      || !Number.isFinite(unit.movementPointsLeft)
      || unit.movementPointsLeft <= 0
      || unit.hasActed
    ) continue;
    const withdrawing = unit.health < profile.retreatHealthPercent;
    const destination = withdrawing || !authorized ? city.position : targetPosition;
    if (
      !withdrawing
      && authorized
      && targetUnit
      && canUnitAttackTarget(state, unit, targetUnit.position, { requireVisibility: false }).ok
    ) {
      attackOrders.push({ attackerUnitId: unit.id, defenderUnitId: targetUnit.id });
      continue;
    }
    if (
      hexKey(unit.position) === hexKey(destination)
      || (!chosen && mapDistance(state.map, unit.position, city.position) <= 3)
    ) continue;
    const step = chooseMinorStep(state, unit, destination);
    if (step) moveOrders.push({ unitId: unit.id, to: step });
  }

  if (!authorized && chosen) plan = { ...plan, phase: 'mobilizing', commitment: 0.4 };
  return { plan, moveOrders, attackOrders };
}

function executePurposefulMinorCivOrders(
  state: GameState,
  planned: PurposefulMinorCivPlanResult,
  bus: EventBus,
): GameState {
  let nextState = state;
  for (const order of planned.attackOrders) {
    const attacker = nextState.units[order.attackerUnitId];
    const defender = nextState.units[order.defenderUnitId];
    if (!attacker || !defender || attacker.hasActed) continue;
    if (!resolveUnitVsUnitAttack(nextState, attacker, defender, { requireVisibility: false }).ok) continue;
    const seed = deterministicCombatSeed(nextState.gameId, nextState.turn, attacker.id, defender.id);
    const result = resolveCombat(
      attacker,
      defender,
      nextState.map,
      seed,
      buildCombatContextForDefender(nextState, attacker, defender),
      resolveCombatEra(nextState, attacker, defender),
      nextState,
    );
    const presentation = buildCombatPresentation(nextState, result, attacker, defender);
    const applied = applyCombatOutcomeToState(nextState, result, seed, bus);
    nextState = applied.state;
    emitMinorCivQuestTransitions(bus, applied.questTransitions);
    bus.emit('combat:resolved', {
      result,
      ...presentation,
      attackerCaptureKind: applied.attackerCaptureKind,
      defenderCaptureKind: applied.defenderCaptureKind,
    });
    for (const reward of applied.rewards) bus.emit('combat:reward-earned', { reward });
  }
  for (const order of planned.moveOrders) {
    const unit = nextState.units[order.unitId];
    if (
      !unit
      || (typeof unit.health === 'number' && (!Number.isFinite(unit.health) || unit.health <= 0))
      || unit.hasActed
      || !Number.isFinite(unit.movementPointsLeft)
      || unit.movementPointsLeft <= 0
    ) continue;
    const moved = executeUnitMove(nextState, order.unitId, order.to, { actor: 'world', bus });
    if (moved.ok) nextState = moved.state;
  }
  return nextState;
}

function processQuests(
  state: GameState,
  minorCivId: string,
  def: { archetype: MinorCivArchetype },
  bus: EventBus,
): GameState {
  let nextState = state;
  const majorCivIds = Object.keys(state.civilizations);
  for (const civId of majorCivIds) {
    if (nextState.civilizations[civId]?.isEliminated) continue; // #1001: a dead civ gets no new / refreshed city-state quest
    if (!hasDiscoveredMinorCiv(nextState, civId, minorCivId)) continue;
    if (isMinorCivAtWar(nextState, civId, minorCivId)) continue;

    const reconciled = reconcileMinorCivQuestTurn(nextState, minorCivId, civId, nextState.turn);
    nextState = reconciled.state;
    emitMinorCivQuestTransitions(bus, reconciled.transitions);

    const current = requireIndex(nextState.minorCivs, minorCivId);
    if (current.activeQuests[civId] || current.chainStatusByCiv[civId]?.status === 'pending') continue;
    if (nextState.turn < (current.questCooldownUntilByCiv[civId] ?? 0)) continue;
    if (current.chainStatusByCiv[civId]?.status === 'allied') continue;

    // #982: one quest-generation roll per (majorCiv, minorCiv) per invocation
    // -- the enclosing loop visits each civId at most once per minor civ per
    // call, and this function is itself called at most once per minor civ per
    // turn, so no ordinal is needed.
    const rng = createSimulationRng(nextState, { domain: 'minor-civ-quest-generate', actorId: civId, targetId: minorCivId });
    const idCounters = draftOf(nextState.idCounters);
    const newQuest = generateQuest(
      def.archetype,
      minorCivId,
      civId,
      nextState.turn,
      nextState,
      rng,
      idCounters,
    );
    if (newQuest) {
      nextState = withMinorCiv({ ...nextState, idCounters }, minorCivId, { activeQuests: { ...current.activeQuests, [civId]: newQuest } });
      emitMinorCivQuestTransitions(bus, [{ type: 'issued', minorCivId, majorCivId: civId, quest: newQuest }]);
    }
  }
  return nextState;
}

function applyAllyBonuses(state: GameState, mc: MinorCivState, def: { allyBonus: any }, bus: EventBus): GameState {
  for (const civId of Object.keys(mc.diplomacy.relationships)) {
    if (!isMinorCivAllianceActive(state, civId, mc.id)) continue;

    const civ = state.civilizations[civId];
    if (!civ) continue;

    switch (def.allyBonus.type) {
      case 'gold_per_turn':
        state = withMajorCiv(state, civId, current => ({ ...current, gold: (Number.isFinite(current.gold) ? current.gold : 0) + def.allyBonus.amount }));
        break;
      case 'science_per_turn':
        if (civ.techState.currentResearch) {
          state = applyResearchGain(state, civId, def.allyBonus.amount, bus);
        }
        break;
      case 'production_per_turn': {
        const cityWithQueue = civ.cities
          .map(id => state.cities[id])
          .find(c => c && c.productionQueue.length > 0);
        if (cityWithQueue) {
          state = {
            ...state,
            cities: {
              ...state.cities,
              [cityWithQueue.id]: { ...cityWithQueue, productionProgress: cityWithQueue.productionProgress + def.allyBonus.amount },
            },
          };
        }
        break;
      }
      case 'free_unit': {
        if (state.turn % def.allyBonus.everyNTurns === 0) {
          // #1724: the gift uses the same city-placement rule as every other city-generated
          // map unit. If no city has a legal tile this cadence the gift is skipped; it is
          // never stacked on another owner and never granted twice.
          for (const cityId of civ.cities) {
            const city = state.cities[cityId];
            if (!city) continue;
            const spawnPosition = findCityUnitSpawnTile(
              state,
              { ownerId: civId, unitType: def.allyBonus.unitType, stacking: 'same-owner' },
              city.position,
            );
            if (!spawnPosition) continue;
            const idCounters = draftOf(state.idCounters);
            const freeUnit = createUnitForCiv(state, def.allyBonus.unitType, civId, spawnPosition, idCounters);
            state = { ...state, idCounters, units: { ...state.units, [freeUnit.id]: freeUnit } };
            state = withMajorCiv(state, civId, current => ({ ...current, units: [...current.units, freeUnit.id] }));
            break;
          }
        }
        break;
      }
    }
  }
  return state;
}

function emitRelationshipThresholds(state: GameState, mc: MinorCivState, bus: EventBus): GameState {
  for (const civId of Object.keys(mc.diplomacy.relationships)) {
    const currentStatus = getMinorCivRelationshipStatus(state, civId, mc.id);
    const { lastNotifiedStatusByCiv } = requireIndex(state.minorCivs, mc.id);
    const prevStatus = lastNotifiedStatusByCiv[civId] ?? 'neutral';

    if (currentStatus !== prevStatus) {
      state = withMinorCiv(state, mc.id, { lastNotifiedStatusByCiv: { ...lastNotifiedStatusByCiv, [civId]: currentStatus } });
      bus.emit('minor-civ:relationship-threshold', {
        minorCivId: mc.id,
        majorCivId: civId,
        newStatus: currentStatus,
      });
    }
  }
  return state;
}

function processGarrison(state: GameState, mc: MinorCivState): GameState {
  const aliveUnits = mc.units.filter(uid => state.units[uid]);
  const withGarrison = (changes: Partial<MinorCivState>): GameState => ({
    ...state,
    minorCivs: { ...state.minorCivs, [mc.id]: { ...mc, ...changes } },
  });

  if (mc.economy && state.cities[mc.cityId]?.owner === mc.id) return withGarrison({ units: aliveUnits });

  if (aliveUnits.length === 0) {
    if (mc.garrisonCooldown > 0) {
      return withGarrison({ units: aliveUnits, garrisonCooldown: mc.garrisonCooldown - 1 });
    } else {
      const city = state.cities[mc.cityId];
      if (city) {
        const cityKey = hexKey(city.position);
        const occupied = Object.values(state.units).some(u => hexKey(u.position) === cityKey);
        if (!occupied) {
          const idCounters = draftOf(state.idCounters);
          const garrison = createUnit('warrior', mc.id, city.position, idCounters);
          return {
            ...withGarrison({ units: [garrison.id], garrisonCooldown: 3 }),
            idCounters,
            units: { ...state.units, [garrison.id]: garrison },
          };
        }
      }
    }
  }
  return withGarrison({ units: aliveUnits });
}

// === Conquest ===

export function conquestMinorCiv(
  state: GameState,
  mcId: string,
  conquerorId: string,
): { state: GameState; transitions: ChainTransition[]; conquered: boolean } {
  const existing = state.minorCivs[mcId];
  if (!existing || existing.isDestroyed) return { state, transitions: [], conquered: false };
  // #999: every real caller (AI's executeMinorCityCapture, both player UI paths via
  // resolveSelectedUnitTapIntent's war-gated 'assault-minor-civ' dispatch or the post-combat
  // auto-conquest branch, which is only reachable after defeating a garrison combat itself
  // requires being at war to initiate) already independently verifies this before calling here
  // -- caller-discipline-only enforcement of the same shape #843/#845/#965/#970 already showed
  // is fragile for movement. Checked here too so a future caller cannot reintroduce the bypass.
  if (!isMinorCivAtWar(state, conquerorId, mcId)) return { state, transitions: [], conquered: false };
  const working = workingStateOf(state);
  const mc = existing;
  const transitions: ChainTransition[] = [];
  for (const [majorCivId, status] of Object.entries(mc.chainStatusByCiv)) {
    if (status.status === 'allied') {
      transitions.push({ type: 'alliance-broken', majorCivId, minorCivId: mcId, chainId: status.chainId });
    }
  }

  retireMinorCiv(working, mcId);
  const nextState = workingStateOf(withoutDestroyedMinorCivWars(working, mcId));

  if (nextState.cities[mc.cityId]) {
    replaceCity(nextState, mc.cityId, { owner: conquerorId });
    updateMajorCiv(nextState, conquerorId, civ => (
      civ.cities.includes(mc.cityId) ? civ : { ...civ, cities: [...civ.cities, mc.cityId] }
    ));
  }

  // The garrison goes with its city-state, and so do roster ids that no longer name a live unit.
  const garrisonRemoved = withMinorCiv(removeUnits(nextState, mc.units, { reason: 'eliminated' }).state, mcId, { units: [] });

  return {
    state: reconcileMinorCivLeagues(
      applyRegionalGrievanceForMinorCivConquest(garrisonRemoved, mcId, conquerorId),
    ),
    transitions,
    conquered: true,
  };
}

// #593 MR6: peaceful counterpart to conquestMinorCiv, used by a religious loyalty
// defection rather than military conquest. Same core bookkeeping (destroyed flag,
// alliance-broken transitions, city ownership transfer) but deliberately does NOT
// delete the garrison units (they're transferred to the new owner, since nothing
// hostile happened) and does NOT call applyRegionalGrievanceForMinorCivConquest
// (peaceful defection isn't a regional act of war). Territory tiles are not touched
// here -- the per-turn recalculateTerritory pass in turn-manager.ts picks up the
// city.owner change on the same turn, matching conquestMinorCiv's existing convention.
export function peacefullyAbsorbMinorCiv(
  state: GameState,
  mcId: string,
  newOwnerId: string,
): { state: GameState; transitions: ChainTransition[]; absorbed: boolean } {
  const existing = state.minorCivs[mcId];
  if (!existing || existing.isDestroyed) return { state, transitions: [], absorbed: false };
  const working = workingStateOf(state);
  const mc = existing;
  const transitions: ChainTransition[] = [];
  for (const [majorCivId, status] of Object.entries(mc.chainStatusByCiv)) {
    if (status.status === 'allied') {
      transitions.push({ type: 'alliance-broken', majorCivId, minorCivId: mcId, chainId: status.chainId });
    }
  }

  retireMinorCiv(working, mcId);
  const nextState = workingStateOf(withoutDestroyedMinorCivWars(working, mcId));

  if (nextState.cities[mc.cityId]) {
    replaceCity(nextState, mc.cityId, { owner: newOwnerId });
    updateMajorCiv(nextState, newOwnerId, civ => (
      civ.cities.includes(mc.cityId) ? civ : { ...civ, cities: [...civ.cities, mc.cityId] }
    ));
  }

  const transferredUnitIds = mc.units.filter(uid => nextState.units[uid] !== undefined);
  const garrison = transferredUnitIds.map(id => [
    id, withNewOwner(nextState, requireIndex(nextState.units, id), newOwnerId),
  ] as const);
  nextState.units = { ...nextState.units, ...Object.fromEntries(garrison) };
  updateMajorCiv(nextState, newOwnerId, civ => (
    { ...civ, units: [...civ.units, ...transferredUnitIds.filter(id => !civ.units.includes(id))] }
  ));
  nextState.minorCivs[mcId] = { ...requireIndex(nextState.minorCivs, mcId), units: [] };

  // The garrison changed hands where it stood; one left on a tile its new owner may not hold steps out (#1698).
  return { state: reconcileMinorCivLeagues(settleStrandedUnits(nextState, transferredUnitIds)), transitions, absorbed: true };
}

// === Guerrilla & Scuffles ===

export function processGuerrilla(state: GameState, mc: MinorCivState, bus: EventBus): GameState {
  if (mc.isDestroyed) return state;
  const targetCivId = Object.keys(state.civilizations)
    .find(civId => isMinorCivAtWar(state, civId, mc.id));
  if (!targetCivId) return state;

  const guerrillaCount = getOwnedUnitCount(state, mc.id) - 1;
  if (guerrillaCount >= 2) return state;

  const city = state.cities[mc.cityId];
  if (!city) return state;

  const cityKey = hexKey(city.position);
  const cityOccupied = Object.values(state.units).some(u => hexKey(u.position) === cityKey);
  if (cityOccupied) return state;

  const idCounters = draftOf(state.idCounters);
  const guerrilla = createUnit('warrior', mc.id, city.position, idCounters);
  state = {
    ...state,
    idCounters,
    units: { ...state.units, [guerrilla.id]: guerrilla },
    minorCivs: { ...state.minorCivs, [mc.id]: { ...mc, units: [...mc.units, guerrilla.id] } },
  };

  bus.emit('minor-civ:guerrilla', {
    minorCivId: mc.id,
    targetCivId,
    position: city.position,
  });
  return state;
}

export function processScuffles(state: GameState, bus: EventBus): GameState {
  const activeMcs = Object.values(state.minorCivs).filter(mc => !mc.isDestroyed);

  for (const mc of activeMcs) {
    const def = MINOR_CIV_DEFINITIONS.find(d => d.id === mc.definitionId);
    if (!def || def.archetype !== 'militaristic') continue;

    // #982: one trigger roll per militaristic minor civ per invocation of
    // processScuffles (itself once per turn). mc.id is `mc-<definitionId>`,
    // so `mc.id.charCodeAt(3)` was only the first character of the
    // definition id (e.g. 'sparta' and 'syracuse' both 's') -- a partial,
    // not total, collision, but still missing gameId and still truncated.
    const rng = createSimulationRng(state, { domain: 'minor-civ-scuffle-trigger', actorId: mc.id });
    if (rng() >= 0.10) continue;

    const mcCity = state.cities[mc.cityId];
    if (!mcCity) continue;

    for (const other of activeMcs) {
      if (other.id === mc.id) continue;
      const otherCity = state.cities[other.cityId];
      if (!otherCity) continue;

      if (mapDistance(state.map, mcCity.position, otherCity.position) <= 8) {
        const attackerUnit = mc.units.map(uid => state.units[uid]).find(u => u);
        const defenderUnit = other.units.map(uid => state.units[uid]).find(u => u);
        if (attackerUnit && defenderUnit && canAttackByProfileOnMap(attackerUnit, defenderUnit, state.map)) {
          const seed = deterministicCombatSeed(state.gameId, state.turn, attackerUnit.id, defenderUnit.id);
          // attack-contract-exempt: world-actor: neutral city-state scuffles are a flavour rule between minor civs, gated by canAttackByProfileOnMap, not by war state
          const result = resolveCombat(
            attackerUnit,
            defenderUnit,
            state.map,
            seed,
            buildCombatContextForDefender(state, attackerUnit, defenderUnit),
            resolveCombatEra(state, attackerUnit, defenderUnit),
            state,
          );
          state = {
            ...state,
            units: {
              ...state.units,
              [attackerUnit.id]: { ...attackerUnit, health: Math.max(1, attackerUnit.health - result.attackerDamage) },
              [defenderUnit.id]: { ...defenderUnit, health: Math.max(1, defenderUnit.health - result.defenderDamage) },
            },
          };
          bus.emit('minor-civ:scuffle', {
            attackerId: mc.id,
            defenderId: other.id,
            position: otherCity.position,
          });
          break;
        }
      }
    }
  }
  return state;
}

// === Barbarian Camp Evolution ===

interface EvolutionResult {
  /** The counters after the new city and garrison took their ids; they go into the state with them. */
  idCounters: IdCounters;
  newMinorCiv: MinorCivState;
  newCity: City;
  newGarrison: Unit;
  removeCampId: string;
  transferUnitIds: string[];
}

/** Register on the round's owned working state after the economy and league phases. */
export function registerEvolvedCamp(state: GameState, evolution: EvolutionResult): GameState {
  const next = transferEvolvedCampUnits(state, evolution.transferUnitIds, evolution.newMinorCiv.id);
  const minorCivs = { ...next.minorCivs, [evolution.newMinorCiv.id]: evolution.newMinorCiv };
  // Start grace on the first playable turn, as an immediate reload would.
  return registerMinorCivLeagueEligibility({ ...next, minorCivs }, next.turn + 1);
}

/** Hand the raiders that joined an evolved camp's city-state to it, through the one owner-change helper. */
export function transferEvolvedCampUnits(state: GameState, unitIds: readonly string[], minorCivId: string): GameState {
  const units = { ...state.units };
  for (const unitId of unitIds) {
    const unit = units[unitId];
    if (unit) units[unitId] = withNewOwner(state, unit, minorCivId);
  }
  return { ...state, units };
}

export function checkCampEvolution(
  state: GameState,
  currentTurn: number,
): EvolutionResult | null {
  // Every definition that has ever had a record in this campaign is spent, whatever became of that city-state:
  // living, conquered, graduated or otherwise destroyed (#1647). Reusing one would write the new record under the
  // same `mc-<definition>` id and overwrite its history. The set is derived from the records themselves, so a major
  // civilization that happens to share a definition id (for example `avalon`) is never a reservation.
  const usedDefs = new Set(Object.values(state.minorCivs).map(mc => mc.definitionId));
  const unusedDefs = MINOR_CIV_DEFINITIONS.filter(d => !usedDefs.has(d.id));
  if (unusedDefs.length === 0) return null;

  const allCityPositions = Object.values(state.cities).map(c => c.position);
  const startPositions = Object.values(state.units)
    .filter(u => u.type === 'settler')
    .map(u => u.position);

  for (const camp of Object.values(state.barbarianCamps)) {
    if (camp.strength < 8) continue;
    if (allCityPositions.some(c => mapDistance(state.map, camp.position, c) < 6)) continue;
    if (startPositions.some(s => mapDistance(state.map, camp.position, s) < 6)) continue;

    const def = requireIndex(unusedDefs, 0);
    const minorCivId = `mc-${def.id}`;
    // #1001: a mid-game city-state spawn holds no relationship with an already-eliminated civ.
    const majorCivIds = Object.entries(state.civilizations).filter(([, civ]) => !civ.isEliminated).map(([id]) => id);

    const idCounters = draftOf(state.idCounters);
    const city = foundCity(minorCivId, camp.position, state.map, idCounters, {
      civType: def.id,
      namingPool: [def.name],
      civName: def.name,
      usedNames: collectUsedCityNames(state),
    });
    city.population = 3;

    const garrison = createUnit('warrior', minorCivId, camp.position, idCounters);

    // The evolving camp is removed, but other camps still block the new city-state's units.
    const remainingCamps = { ...state.barbarianCamps };
    delete remainingCamps[camp.id];
    const blockedHexes = getBlockingMapEntityKeysForOwner({ ...state, barbarianCamps: remainingCamps }, minorCivId);
    const transferIds: string[] = [];
    for (const [uid, unit] of Object.entries(state.units)) {
      if (unit.owner === 'barbarian'
        && mapDistance(state.map, unit.position, camp.position) <= 3
        && !blockedHexes.has(hexKey(unit.position))) {
        transferIds.push(uid);
      }
    }

    const mcState: MinorCivState = {
      id: minorCivId,
      definitionId: def.id,
      cityId: city.id,
      units: [garrison.id, ...transferIds],
      diplomacy: createDiplomacyState(majorCivIds, minorCivId, 0),
      activeQuests: {},
      chainStatusByCiv: {},
      questCooldownUntilByCiv: {},
      lastNotifiedStatusByCiv: {},
      regionalGrievanceByCiv: {},
      isDestroyed: false,
      garrisonCooldown: 0,
      lastEraUpgrade: resolveNeutralPressureEra(state, camp.position) ?? 1,
      foundedTurn: currentTurn,
      // The economy phase has already run. This city joins it next round.
      economy: createDefaultMinorCivEconomyState({ turn: currentTurn + 1 }),
    };

    return {
      idCounters,
      newMinorCiv: mcState,
      newCity: city,
      newGarrison: garrison,
      removeCampId: camp.id,
      transferUnitIds: transferIds,
    };
  }

  return null;
}

// === Era Advancement ===

export function checkEraAdvancement(state: GameState): WorldAge {
  return resolveWorldAge(state);
}

// #948 (H2, #490 audit): this used to rewrite every existing unit's type to an era-appropriate
// type and grant +1 free population on every local-pressure-era tick, regardless of whether the
// economy (#505) had already trained a production-backed unit/grown the city legitimately. That
// silently overwrote real production. It is now bookkeeping-only: it tracks the highest local
// pressure era this minor civ has observed (for future systems, e.g. #951/#954, to read without
// recomputing it) and does nothing else. Era-appropriate defenders now come exclusively from
// getMinorCivBuildCandidates/chooseMinorCivQueueItem (production), and population growth is
// bounded by getMinorCivPopulationCeiling in minor-civ-economy-system.ts. A legacy no-`economy`
// backstop is deliberately NOT retained: normalizeMinorCivEconomyState populates `economy` for
// every minor civ on every turn (processMinorCivEconomyTurn) and on every save load
// (save-manager.ts), and `lastEraUpgrade` starts at the placement-time pressure era, so the
// upgrade condition below cannot fire before at least one economy-normalizing pass has already
// run — there is no reachable state where `economy` is missing when this matters.
export function processMinorCivEraUpgrade(state: GameState, mc: MinorCivState): GameState {
  if (mc.isDestroyed) return state;
  const city = state.cities[mc.cityId];
  const pressureEra = city ? resolveNeutralPressureEra(state, city.position) : null;
  if (pressureEra === null || pressureEra <= mc.lastEraUpgrade) return state;

  return withMinorCiv(state, mc.id, { lastEraUpgrade: pressureEra });
}

export type DiplomaticReaction = 'camp_destroyed_nearby' | 'attacked_neighbor' | 'trade_established' | 'wonder_built';

const REACTION_MODIFIERS: Record<DiplomaticReaction, Record<string, number>> = {
  camp_destroyed_nearby: { militaristic: 10, mercantile: 10, cultural: 10 },
  attacked_neighbor: { militaristic: 5, mercantile: -10, cultural: -15 },
  trade_established: { militaristic: 3, mercantile: 15, cultural: 5 },
  wonder_built: { militaristic: 0, mercantile: 5, cultural: 15 },
};

/** The state after `mcId` reacts to `civId`'s `reaction`. Pure: returns `state` itself when nothing changes (#1996). */
export function applyDiplomaticReaction(
  state: GameState,
  reaction: DiplomaticReaction,
  civId: string,
  mcId: string,
): GameState {
  const mc = state.minorCivs[mcId];
  if (!mc || mc.isDestroyed) return state;

  const def = MINOR_CIV_DEFINITIONS.find(d => d.id === mc.definitionId);
  if (!def) return state;

  const modifier = REACTION_MODIFIERS[reaction][def.archetype] ?? 0;
  if (modifier === 0) return state;

  return {
    ...state,
    minorCivs: {
      ...state.minorCivs,
      [mcId]: { ...mc, diplomacy: modifyRelationship(mc.diplomacy, civId, modifier) },
    },
  };
}
