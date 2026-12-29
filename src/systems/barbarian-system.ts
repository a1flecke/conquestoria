import { workingStateOf } from '@/core/working-state';
import { requireIndex, withoutEntry } from '@/kernel/record-entry';
import { createEmptyOpponentAIState, OPPONENT_CHALLENGE_PROFILES, resolvePressureSeverityForCiv, updateMajorCiv } from '@/domain/civs';
import { perceiveLocally } from '@/domain/visibility';
import { rolling31UnsignedByCodePoint } from '@/kernel/deterministic-hash';
import type { BarbarianCamp, GameMap, GameState, HexCoord, ResourceType, Unit, UnitType } from '@/core/types';
import type { AIObjectiveTarget, AIStrategicPlan, OpponentAIState } from '@/core/types/ai';
import { draftOf, type Draft } from '@/kernel/immutability';
import { canAttackByProfileOnMap, getUnitAttackProfile } from './attack-targeting';
import { hexKey, mapDistance, mapNeighbors } from '@/kernel/hex-utils';
import { selectDefenderForAttack } from './combat-defense-strength';
import { getCityGarrisonUnit } from './city-siege-system';
import { applyQuestGameplayAction, type ChainTransition } from './quest-chain-system';
import { isTradeUnitTypeInDomain, UNIT_DEFINITIONS } from '@/domain/roster';
import { getBlockingMapEntityKeysForOwner } from './unit-movement-legality';
import { barbarianPlanTurnedOn, canTurnIndependentThreatOn } from './threat-pressure-system';
import { recordHuntCampKillerIfApplicable } from './hunt-crisis-linkage';
import { resolveCivilizationEra, resolveNeutralPressureEra } from '@/domain/research';
import { classifyOwner } from '@/kernel/owner-kind';
import { getActiveCampPressure, observeCampPressure } from './barbarian-pressure';
import { selectBarbarianReinforcement } from './barbarian-force-composer';
import { lehmerRng } from '@/kernel/deterministic-rng';
import { createSimulationRng } from '@/kernel/simulation-rng';
import {
  findPredatorHuntTarget,
  getBarbarianArchetypeDefinition,
  isMobilizedForAssault,
  resolveBarbarianArchetype,
} from './barbarian-archetype';
import { canPillageTile } from './pillage-system';
import {
  BARBARIAN_MIN_TRADE,
  canRaidTileUnder,
  isOutmatched,
  isPassableBarbarianTile,
  marchStep,
  pickRaidGuard,
  roamerQuarry,
  roamingGoal,
  type BarbarianField,
} from './barbarian-tactics';
import { isWorthStriking, planFocusStrikes } from './npc-tactics-shared';
import { createNpcWorldSenses } from './npc-world-senses';
import { isOnAnotherLandmass } from '@/domain/world';

export function destroyCamp(camp: BarbarianCamp): number {
  const strength = Number.isFinite(camp.strength) ? Math.max(0, camp.strength) : 0;
  return 15 + strength * 2;
}

/** The one way a camp leaves the map: its pressure record goes with it. */
export function withoutBarbarianCamp(state: GameState, campId: string): GameState {
  return {
    ...state,
    barbarianCamps: withoutEntry(state.barbarianCamps, campId),
    ...(state.barbarianCampPressure && { barbarianCampPressure: withoutEntry(state.barbarianCampPressure, campId) }),
  };
}

export function applyCampDestruction(
  state: GameState,
  civId: string,
  campId: string,
  turn: number,
): { state: GameState; reward: number; questTransitions: ChainTransition[] } {
  const camp = state.barbarianCamps[campId];
  if (!camp) {
    return { state, reward: 0, questTransitions: [] };
  }

  const reward = destroyCamp(camp);
  const nextState = workingStateOf(withoutBarbarianCamp(state, campId));
  nextState.legendaryWonderHistory = {
    ...nextState.legendaryWonderHistory,
    discoveredSites: nextState.legendaryWonderHistory?.discoveredSites ?? [],
    destroyedStrongholds: [
      ...(nextState.legendaryWonderHistory?.destroyedStrongholds ?? []),
      { civId, campId, position: camp.position, turn },
    ],
  };
  if (!nextState.civilizations[civId]?.isEliminated) {
    updateMajorCiv(nextState, civId, current => ({
      ...current,
      gold: (Number.isFinite(current.gold) ? current.gold : 0) + reward,
    }));
  }

  const progress = applyQuestGameplayAction(nextState, {
    type: 'camp_destroyed', actorCivId: civId, campId, position: camp.position, turn,
  });
  const withHuntAttribution = recordHuntCampKillerIfApplicable(progress.state, campId, civId);
  return { state: withHuntAttribution, reward, questTransitions: progress.transitions };
}

export function applyCampDestructionAtTarget(
  state: GameState,
  civId: string,
  target: HexCoord,
  turn: number,
): { state: GameState; reward: number; campId: string | null; questTransitions: ChainTransition[] } {
  const campEntry = Object.entries(state.barbarianCamps).find(([, camp]) =>
    hexKey(camp.position) === hexKey(target),
  );
  if (!campEntry) {
    return { state, reward: 0, campId: null, questTransitions: [] };
  }

  const [campId] = campEntry;
  const destroyed = applyCampDestruction(state, civId, campId, turn);
  return {
    state: destroyed.state,
    reward: destroyed.reward,
    campId,
    questTransitions: destroyed.questTransitions,
  };
}

export interface BarbarianMoveOrder {
  unitId: string;
  toCoord: HexCoord;
}

export interface BarbarianAttackOrder {
  attackerUnitId: string;
  defenderUnitId: string;
}

export interface BarbarianCityAttackOrder {
  attackerUnitId: string;
  cityId: string;
  damage: number;
}

export interface BarbarianPillageOrder {
  unitId: string;
  tileKey: string;
}

export interface BarbarianProcessResult {
  updatedCamps: BarbarianCamp[];
  spawnedUnits: Array<{ campId: string; position: HexCoord; unitType?: UnitType }>;
  moveOrders: BarbarianMoveOrder[];
  attackOrders: BarbarianAttackOrder[];
  cityAttackOrders: BarbarianCityAttackOrder[];
  pillageOrders: BarbarianPillageOrder[];
}

export const BARBARIAN_ROSTER_BY_ERA: Array<{
  maxEra: number;
  melee: UnitType[];
  ranged: UnitType[];
}> = [
  { maxEra: 2, melee: ['warrior', 'axeman'], ranged: ['archer'] },
  { maxEra: 4, melee: ['swordsman', 'spearman'], ranged: ['crossbowman'] },
  { maxEra: 7, melee: ['pikeman', 'musketeer'], ranged: ['crossbowman'] },
  { maxEra: 9, melee: ['rifleman'], ranged: ['grenadier'] },
  { maxEra: 11, melee: ['tank', 'rifleman'], ranged: ['machine_gunner'] },
];

export function getBarbarianRosterForEra(era: number) {
  return BARBARIAN_ROSTER_BY_ERA.find(roster => era <= roster.maxEra)
    ?? BARBARIAN_ROSTER_BY_ERA.at(-1)!;
}

function minimumEraForBarbarianUnit(unitType: UnitType): number {
  const rosterIndex = BARBARIAN_ROSTER_BY_ERA.findIndex(roster =>
    roster.melee.includes(unitType) || roster.ranged.includes(unitType));
  if (rosterIndex <= 0) return 1;
  return requireIndex(BARBARIAN_ROSTER_BY_ERA, rosterIndex - 1).maxEra + 1;
}

export function canBarbarianPressureEngage(
  state: GameState,
  unit: Unit,
  targetOwnerId: string | null | undefined,
): boolean {
  if (!targetOwnerId || classifyOwner(targetOwnerId) !== 'major') return true;
  const target = state.civilizations[targetOwnerId];
  if (!target) return true;
  return minimumEraForBarbarianUnit(unit.type)
    <= resolveCivilizationEra(target.techState.completed);
}

export interface PurposefulBarbarianProcessResult extends BarbarianProcessResult {
  /** The tiles each move order walks, ending at its destination. */
  marchRoutes: Record<string, HexCoord[]>;
  opponentAI: OpponentAIState;
  barbarianCampPressure: NonNullable<GameState['barbarianCampPressure']>;
}

const BARBARIAN_SENSE_RADIUS = 7;
const BARBARIAN_DEFENSE_RADIUS = 4;
const MAX_BARBARIAN_CAMP_STRENGTH = 10;

function isAbleToAct(unit: Unit): boolean {
  return !(typeof unit.health === 'number' && (!Number.isFinite(unit.health) || unit.health <= 0))
    && Number.isFinite(unit.movementPointsLeft)
    && unit.movementPointsLeft > 0
    && !unit.hasActed;
}

/** A camp senses from its own tile and from each of its raiders. */
function campSenseOrigins(camp: BarbarianCamp, assignedUnits: readonly Unit[]): HexCoord[] {
  return [camp.position, ...assignedUnits.map(unit => unit.position)];
}

function sensedByCamp(
  state: GameState,
  camp: BarbarianCamp,
  assignedUnits: Unit[],
  coord: HexCoord,
): boolean {
  return campSenseOrigins(camp, assignedUnits)
    .some(origin => mapDistance(state.map, origin, coord) <= BARBARIAN_SENSE_RADIUS);
}

function planTargetPosition(state: GameState, plan: AIStrategicPlan): HexCoord | null {
  if (plan.target.kind === 'unit') {
    return state.units[plan.target.id]?.position ?? null;
  }
  if (plan.target.kind === 'city') {
    return state.cities[plan.target.id]?.position ?? null;
  }
  if (plan.target.kind === 'camp') {
    return state.barbarianCamps[plan.target.id]?.position ?? null;
  }
  return plan.target.kind === 'resource' ? plan.target.position : plan.target.anchor;
}

function makeBarbarianPlan(
  state: GameState,
  camp: BarbarianCamp,
  aim: AIObjectiveTarget<'defend' | 'raid'>,
  reason: AIStrategicPlan['reasonCodes'][number],
  assignedUnitIds: string[],
): Draft<AIStrategicPlan<'defend' | 'raid'>> {
  const { objective } = aim;
  const safeTurn = Number.isFinite(state.turn) ? state.turn : 0;
  return {
    id: `barbarian-plan:${camp.id}:${safeTurn}:${objective}`,
    actorId: camp.id,
    ...aim,
    theaterId: `camp:${camp.id}`,
    phase: objective === 'defend' ? 'attacking' : 'advancing',
    reasonCodes: [reason],
    commitment: objective === 'defend' ? 1 : 0.7,
    createdTurn: safeTurn,
    reconsiderAfterTurn: safeTurn + 2,
    expiresAfterTurn: safeTurn + 8,
    lastProgressTurn: safeTurn,
    rallyPoint: { ...camp.position },
    requiredRoles: { frontline: 1 },
    assignedUnitIds,
  };
}

function keptPlanStillAdmitted(state: GameState, plan: AIStrategicPlan, campId: string): boolean {
  const turnedOn = barbarianPlanTurnedOn(state, plan);
  return !turnedOn || canTurnIndependentThreatOn(state, turnedOn, `barbarian:${campId}`);
}

function planTargetOwnerId(state: GameState, plan: AIStrategicPlan): string | undefined {
  if (plan.target.kind === 'unit') return state.units[plan.target.id]?.owner;
  if (plan.target.kind === 'city') return state.cities[plan.target.id]?.owner;
  if (plan.target.kind === 'resource') return state.map.tiles[hexKey(plan.target.position)]?.owner ?? undefined;
  return undefined;
}

/**
 * Pure, camp-local barbarian planner. The returned orders must be revalidated
 * through canonical movement/combat helpers by the caller.
 */
export function processPurposefulBarbarians(state: GameState): PurposefulBarbarianProcessResult {
  const opponentAI = draftOf(state.opponentAI ?? createEmptyOpponentAIState());
  opponentAI.barbarianCamps = Object.fromEntries(
    Object.entries(opponentAI.barbarianCamps)
      .filter(([campId]) => Boolean(state.barbarianCamps[campId])),
  );
  opponentAI.barbarianHomeCampByUnitId = Object.fromEntries(
    Object.entries(opponentAI.barbarianHomeCampByUnitId)
      .filter(([unitId, campId]) =>
        state.units[unitId]?.owner === 'barbarian' && Boolean(state.barbarianCamps[campId])),
  );

  const camps = Object.values(state.barbarianCamps)
    .sort((a, b) => a.id.localeCompare(b.id));
  const nonCargoUnits: Unit[] = [];
  const nonBarbarianUnits: Unit[] = [];
  const occupiedCountByKey = new Map<string, number>();
  for (const unit of Object.values(state.units)) {
    if (unit.transportId || unit.airBase) continue;
    if (typeof unit.health === 'number' && (!Number.isFinite(unit.health) || unit.health <= 0)) continue;
    nonCargoUnits.push(unit);
    if (unit.owner !== 'barbarian') nonBarbarianUnits.push(unit);
    const key = hexKey(unit.position);
    occupiedCountByKey.set(key, (occupiedCountByKey.get(key) ?? 0) + 1);
  }
  const barbarianUnits = nonCargoUnits
    .filter(unit => unit.owner === 'barbarian')
    .sort((a, b) => a.id.localeCompare(b.id));

  // #2312: a stray joins the nearest camp it could walk to, however far it has strayed.
  for (const unit of barbarianUnits) {
    if (opponentAI.barbarianHomeCampByUnitId[unit.id]) continue;
    const nearest = camps
      .filter(camp => !isOnAnotherLandmass(state.map, unit.position, camp.position))
      // straight-line: among camps already filtered to the unit's landmass
      .sort((a, b) =>
        mapDistance(state.map, unit.position, a.position) - mapDistance(state.map, unit.position, b.position)
        || a.id.localeCompare(b.id))[0];
    if (nearest) opponentAI.barbarianHomeCampByUnitId[unit.id] = nearest.id;
  }

  // #982: one shared stream drives every camp's tick this turn (processBarbarians'
  // own internal lehmerRng() advances sequentially per camp) -- was `turn*31337`
  // alone, no gameId, shared by every campaign at a given turn.
  const campTick = processBarbarians(camps, state.map, [], Math.floor(createSimulationRng(state, { domain: 'barbarian-tick', eventId: 'barbarian-tick' })() * 2147483647));
  const spawnedUnits: PurposefulBarbarianProcessResult['spawnedUnits'] = [];
  const moveOrders: BarbarianMoveOrder[] = [];
  const attackOrders: BarbarianAttackOrder[] = [];
  const cityAttackOrders: BarbarianCityAttackOrder[] = [];
  const pillageOrders: BarbarianPillageOrder[] = [];
  const marchRoutes: Record<string, HexCoord[]> = {};
  const march = (unit: Unit, route: HexCoord[] | null | undefined): void => {
    const toCoord = route?.at(-1);
    if (!route || !toCoord) return;
    moveOrders.push({ unitId: unit.id, toCoord });
    marchRoutes[unit.id] = route;
  };
  let observationState = state;
  // #994: hexes canonical movement legality would refuse to place a barbarian-owned unit on
  // (foreign city / pirate coastal-enclave — a camp is never one of these to its own owner, so
  // this is safe to compute once for every camp this turn rather than per-camp).
  const blockedHexKeys = getBlockingMapEntityKeysForOwner(state, 'barbarian');
  const senses = createNpcWorldSenses(state, 'barbarian');
  const perceivable = nonBarbarianUnits.filter(unit => !senses.isHidden(unit));
  const field: BarbarianField = { state, senses, occupied: occupiedCountByKey, blocked: blockedHexKeys };

  for (const camp of camps) {
    const assigned = barbarianUnits.filter(unit =>
      opponentAI.barbarianHomeCampByUnitId[unit.id] === camp.id);
    const assignedIds = assigned.map(unit => unit.id);
    // #1089: bounded, legible per-camp behavioral identity -- derived (never persisted), see
    // barbarian-archetype.ts and the #1089 design doc for the full rationale.
    const archetype = resolveBarbarianArchetype(state, camp.id);
    const archetypeDef = getBarbarianArchetypeDefinition(archetype);
    const view = perceiveLocally('barbarian', state.map, perceivable, {
      actorId: camp.id,
      origins: campSenseOrigins(camp, assigned),
      radius: BARBARIAN_SENSE_RADIUS,
      isOwn: owner => owner === 'barbarian',
    });
    // straight-line: orders what the camp senses; each plan below filters what it may march on
    const sensedUnits = [...view.foreignUnits].sort((a, b) =>
      mapDistance(state.map, camp.position, a.position) - mapDistance(state.map, camp.position, b.position)
      || a.id.localeCompare(b.id));
    observationState = observeCampPressure(observationState, view);
    const spawn = campTick.spawnedUnits.find(candidate => candidate.campId === camp.id);
    if (spawn && assigned.length < Math.min(camp.strength, MAX_BARBARIAN_CAMP_STRENGTH)) {
      const spawnPosition = [spawn.position, ...mapNeighbors(state.map, spawn.position)]
        .filter(coord => isPassableBarbarianTile(state.map, coord) && !occupiedCountByKey.has(hexKey(coord)) && !blockedHexKeys.has(hexKey(coord)))
        // straight-line: worker order within sense range, filtered by each plan
        .sort((a, b) =>
          mapDistance(state.map, a, camp.position) - mapDistance(state.map, b, camp.position)
          || a.q - b.q
          || a.r - b.r)[0];
      const seed = rolling31UnsignedByCodePoint(`${state.gameId ?? 'game'}:${state.turn}:${camp.id}`);
      const unitType = selectBarbarianReinforcement({
        era: resolveNeutralPressureEra(state, camp.position) ?? 1,
        assignedUnitTypes: assigned.map(unit => unit.type),
        observedThreats: getActiveCampPressure(observationState, camp.id, state.turn),
        escalated: camp.strength >= 8,
        seed,
        roleWeightMultipliers: archetypeDef.roleWeightMultipliers,
      });
      if (spawnPosition && unitType) {
        spawnedUnits.push({
          ...spawn,
          position: spawnPosition,
          unitType,
        });
      }
    }
    const campThreat = sensedUnits.find(unit =>
      UNIT_DEFINITIONS[unit.type].strength > 0
      && mapDistance(state.map, camp.position, unit.position) <= BARBARIAN_DEFENSE_RADIUS);
    const existing = opponentAI.barbarianCamps[camp.id];
    const existingPosition = existing ? planTargetPosition(state, existing) : null;
    // #1089: archetype is stable and derived -- within one continuous game a camp's archetype
    // never changes turn to turn, so the ladder below never CREATES a plan its own archetype
    // forbids. The one way a retained plan can still violate the current archetype is a save
    // that predates #1089 (a city-raid plan a since-resolved-Predator camp created under the
    // old, archetype-unaware ladder) -- without this check that stale plan would be retained
    // (and even acted on) for up to its remaining expiresAfterTurn window instead of being
    // re-selected through the current, archetype-correct ladder on the very next turn.
    const existingViolatesArchetype = Boolean(
      existing && existing.target.kind === 'city' && archetypeDef.avoidsCities,
    );
    const existingValid = Boolean(
      existing
      && state.turn <= existing.expiresAfterTurn
      && existingPosition
      && sensedByCamp(state, camp, assigned, existingPosition)
      && !existingViolatesArchetype
      // #1934: a kept raid re-asks the cap: what it raids may have passed to a human who is already at it.
      && keptPlanStillAdmitted(state, existing, camp.id),
    );
    const existingRaidTargetEscaped = Boolean(
      existing
      && existing.objective === 'raid'
      && existing.target.kind === 'unit'
      && (
        !existingPosition
        || !sensedByCamp(state, camp, assigned, existingPosition)
      ),
    );

    let plan: Draft<AIStrategicPlan> | null = existingRaidTargetEscaped
      ? { ...existing!, phase: 'withdrawing', lastProgressTurn: state.turn }
      : existingValid ? existing! : null;
    if (campThreat && (plan?.objective !== 'defend' || plan.target.kind !== 'unit' || plan.target.id !== campThreat.id)) {
      plan = makeBarbarianPlan(
        state,
        camp,
        { objective: 'defend', target: { kind: 'unit', id: campThreat.id, lastKnownPosition: { ...campThreat.position } } },
        'camp-defense',
        assignedIds,
      );
    }

    // #1089: a Warlord's retained mobilizing plan re-checks its mobilization gate every turn
    // (the existingValid re-adoption above would otherwise keep phase='mobilizing' forever
    // once the camp actually has enough assigned force to advance).
    if (plan && plan.phase === 'mobilizing' && isMobilizedForAssault(assigned.length, archetype)) {
      plan = { ...plan, phase: 'advancing', reasonCodes: ['nearby-opportunity'] };
    }

    // #1693: a camp turning on a human is where it starts counting against that human's pressure cap, so a target
    // owned by a human already at the cap is not offered (camp defense above is self-defense and is not gated).
    const mayTurnOn = (ownerId: string | null | undefined): boolean =>
      !ownerId || canTurnIndependentThreatOn(state, ownerId, `barbarian:${camp.id}`);
    // #2302: a raid is a march, so what stands on another landmass is not offered, however near it is.
    const canMarchTo = (coord: HexCoord): boolean => !isOnAnotherLandmass(state.map, camp.position, coord);

    const tryRaidUnitPlan = (): typeof plan => {
      // #1503 MR06: any *land* trade tier counts, not just the first caravan — the roster comes from
      // the shared trade-role query, so a new wagon is raid-able without editing this system. Traders
      // outrank workers, exactly as the old `caravan`-first priority did.
      const raidUnit = sensedUnits
        .filter(unit => (unit.type === 'worker' || isTradeUnitTypeInDomain(unit.type, 'land')) && mayTurnOn(unit.owner) && canMarchTo(unit.position))
        // straight-line: nearest among prey already filtered to the camp landmass
        .sort((a, b) => {
          const priority = (unit: Unit) => isTradeUnitTypeInDomain(unit.type, 'land') ? 0 : 1;
          return priority(a) - priority(b)
            || mapDistance(state.map, camp.position, a.position) - mapDistance(state.map, camp.position, b.position)
            || a.id.localeCompare(b.id);
        })[0];
      return raidUnit
        ? makeBarbarianPlan(
            state,
            camp,
            { objective: 'raid', target: { kind: 'unit', id: raidUnit.id, lastKnownPosition: { ...raidUnit.position } } },
            'opportunistic-raid',
            assignedIds,
          )
        : null;
    };

    const tryRaidResourcePlan = (): typeof plan => {
      const resource = Object.values(state.map.tiles)
        .filter(tile =>
          Boolean(tile.resource)
          && tile.improvement !== 'none'
          && tile.improvementTurnsLeft === 0
          && tile.owner !== null
          && tile.owner !== 'barbarian'
          && mayTurnOn(tile.owner)
          && canMarchTo(tile.coord)
          && sensedByCamp(state, camp, assigned, tile.coord))
        // straight-line: nearest among tiles already filtered to the camp landmass
        .sort((a, b) =>
          mapDistance(state.map, camp.position, a.coord) - mapDistance(state.map, camp.position, b.coord)
          || hexKey(a.coord).localeCompare(hexKey(b.coord)))[0];
      return resource?.resource
        ? makeBarbarianPlan(
            state,
            camp,
            { objective: 'raid', target: { kind: 'resource', resource: resource.resource as ResourceType, position: { ...resource.coord } } },
            'opportunistic-raid',
            assignedIds,
          )
        : null;
    };

    const tryPredatorHuntPlan = (): typeof plan => {
      const target = findPredatorHuntTarget(
        state,
        camp.position,
        view,
        unit => UNIT_DEFINITIONS[unit.type].strength > 0 && mayTurnOn(unit.owner) && canMarchTo(unit.position),
      );
      return target
        ? makeBarbarianPlan(
            state,
            camp,
            { objective: 'raid', target: { kind: 'unit', id: target.id, lastKnownPosition: { ...target.position } } },
            'predator-hunt',
            assignedIds,
          )
        : null;
    };

    // #1089: Raider keeps the original raid-unit/raid-resource ladder (higher-difficulty
    // preference for pillage-capable resource tiles over a lone worker/caravan, #541,
    // unchanged); Predator replaces it with a proactive hunt for a wounded/isolated combat
    // unit; Warlord never raids at all -- it only ever mobilizes toward a city (below).
    if (!plan && archetype === 'raider') {
      const unitRaidPlan = tryRaidUnitPlan();
      const resourceRaidPlan = tryRaidResourcePlan();
      const resourceOwnerId = resourceRaidPlan && planTargetOwnerId(state, resourceRaidPlan);
      const resourceProfile = OPPONENT_CHALLENGE_PROFILES[resourceOwnerId
        ? resolvePressureSeverityForCiv(state, resourceOwnerId)
        : 'standard'];
      plan = resourceProfile.pillageAggressivenessMultiplier > 1
        ? (resourceRaidPlan ?? unitRaidPlan)
        : (unitRaidPlan ?? resourceRaidPlan);
      if (plan) plan.commitment = archetypeDef.commitment;
    } else if (!plan && archetypeDef.huntsIsolatedWounded) {
      plan = tryPredatorHuntPlan();
      if (plan) plan.commitment = archetypeDef.commitment;
    }

    if (!plan && !archetypeDef.avoidsCities) {
      const city = Object.values(state.cities)
        .filter(city =>
          city.owner !== 'barbarian'
          && mayTurnOn(city.owner)
          && canMarchTo(city.position)
          && sensedByCamp(state, camp, assigned, city.position)
          && (typeof city.hp === 'number' && Number.isFinite(city.hp) ? city.hp : 100) <= Math.max(40, camp.strength * 10))
        // straight-line: nearest among cities already filtered to the camp landmass
        .sort((a, b) =>
          mapDistance(state.map, camp.position, a.position) - mapDistance(state.map, camp.position, b.position)
          || a.id.localeCompare(b.id))[0];
      if (city) {
        const mobilized = isMobilizedForAssault(assigned.length, archetype);
        plan = makeBarbarianPlan(
          state,
          camp,
          { objective: 'raid', target: { kind: 'city', id: city.id, lastKnownPosition: { ...city.position } } },
          mobilized ? 'nearby-opportunity' : 'warlord-mobilizing',
          assignedIds,
        );
        plan.commitment = archetypeDef.commitment;
        if (!mobilized) plan.phase = 'mobilizing';
      }
    }

    if (!plan) {
      plan = makeBarbarianPlan(
        state,
        camp,
        { objective: 'defend', target: { kind: 'region', id: `patrol:${camp.id}`, anchor: { ...camp.position } } },
        'homeland-secure',
        assignedIds,
      );
      plan.phase = 'scouting';
      plan.commitment = 0.3;
    }

    const targetPosition = planTargetPosition(state, plan);
    const resourceTarget = plan.target.kind === 'resource' ? plan.target : null;
    const able = assigned.filter(isAbleToAct);
    // A raider that came for a resource wrecks it on arrival.
    const arrived = resourceTarget !== null
      ? able.find(unit => hexKey(unit.position) === hexKey(resourceTarget.position)
        && canPillageTile(state.map.tiles[hexKey(unit.position)], 'barbarian'))
      : undefined;
    if (arrived) {
      pillageOrders.push({ unitId: arrived.id, tileKey: hexKey(arrived.position) });
    }
    const completedResourceRaid = resourceTarget !== null
      && plan.createdTurn < state.turn
      && assigned.some(unit => hexKey(unit.position) === hexKey(resourceTarget.position));
    const lostUnitTarget = plan.target.kind === 'unit' && !state.units[plan.target.id];
    if (completedResourceRaid || lostUnitTarget) {
      plan = {
        ...plan,
        phase: 'withdrawing',
        lastProgressTurn: state.turn,
      };
    }

    // #1089: Raider's recovery cooldown -- once every assigned unit is back at camp after a
    // withdrawing raid, replace the plan with a low-commitment holding plan whose
    // reconsiderAfterTurn/expiresAfterTurn are pushed out by the archetype's own
    // recoveryCooldownTurns. This reuses the SAME existingValid re-adoption mechanism every
    // other plan already relies on (a 'region' target anchored at the camp is always sensed,
    // so this plan is re-adopted verbatim every turn until it expires) -- no new field, no
    // new check. Camp-defense still overrides it immediately (computed above, unconditionally).
    // "Back" is beside the camp: only one raider can stand on its tile (#2312).
    if (
      archetype === 'raider'
      && plan.phase === 'withdrawing'
      && plan.objective === 'raid'
      && assigned.length > 0
      && assigned.every(unit => mapDistance(state.map, unit.position, camp.position) <= 1)
    ) {
      plan = makeBarbarianPlan(
        state,
        camp,
        { objective: 'defend', target: { kind: 'region', id: `recover:${camp.id}`, anchor: { ...camp.position } } },
        'homeland-secure',
        assignedIds,
      );
      plan.phase = 'scouting';
      plan.commitment = 0.3;
      plan.reconsiderAfterTurn = state.turn + archetypeDef.recoveryCooldownTurns;
      plan.expiresAfterTurn = state.turn + archetypeDef.recoveryCooldownTurns;
    }

    plan = { ...plan, assignedUnitIds: assignedIds };
    opponentAI.barbarianCamps[camp.id] = plan;

    const targetOwnerIdForProfile = planTargetOwnerId(state, plan);
    const profile = OPPONENT_CHALLENGE_PROFILES[targetOwnerIdForProfile
      ? resolvePressureSeverityForCiv(state, targetOwnerIdForProfile)
      : 'standard'];

    const soldiers = sensedUnits.filter(unit => UNIT_DEFINITIONS[unit.type].strength > 0);
    const falling = new Set(able
      .filter(unit => plan!.phase === 'withdrawing' || unit.health < profile.retreatHealthPercent
        || (archetype === 'predator' && isOutmatched(state.map, unit, soldiers, assigned)))
      .map(unit => unit.id));
    const targets = sensedUnits.filter(foe =>
      mapDistance(state.map, camp.position, foe.position) <= BARBARIAN_DEFENSE_RADIUS || mayTurnOn(foe.owner));
    // #2312: the camp's blows are one decision: who falls to whom, at odds worth taking.
    const strikes = planFocusStrikes(
      able.filter(unit => unit.id !== arrived?.id),
      targets,
      (attacker, defender) => canAttackByProfileOnMap(attacker, defender, state.map)
        && canBarbarianPressureEngage(state, attacker, defender.owner)
        && isWorthStriking(attacker, defender, senses.forecast, BARBARIAN_MIN_TRADE)
        // A raider on its way out stops only to finish somebody off.
        && (!falling.has(attacker.id) || senses.forecast(attacker, defender).defenderDamage >= defender.health),
      senses.forecast,
    );
    attackOrders.push(...strikes);
    const busy = new Set(strikes.map(strike => strike.attackerUnitId));
    // #2312: with nobody worth fighting, a raider wrecks what it stands on, and a raid that has its plunder goes home.
    const opportunist = !arrived && archetype === 'raider'
      ? able.find(unit => !busy.has(unit.id) && canRaidTileUnder(
        field, unit, ownerId => mayTurnOn(ownerId) && canBarbarianPressureEngage(state, unit, ownerId)))
      : undefined;
    if (opportunist) {
      pillageOrders.push({ unitId: opportunist.id, tileKey: hexKey(opportunist.position) });
      if (plan.objective === 'raid') {
        plan = { ...plan, phase: 'withdrawing', lastProgressTurn: state.turn };
        opponentAI.barbarianCamps[camp.id] = plan;
      }
    }
    // A pillager still gets its way home queued; the pillage spends the turn first (#541).
    const marching = able.filter(unit => !busy.has(unit.id));
    const guard = plan.objective === 'raid' ? pickRaidGuard(state.map, camp.position, marching) : undefined;

    for (const unit of marching) {
      const homeward = falling.has(unit.id) || guard?.id === unit.id;
      // #1089: Warlord accumulating force below its mobilization threshold stays at camp --
      // "defend the camp while mobilizing" (the campThreat branch above already overrides
      // `plan` to a 'defend' plan first when the camp is actually threatened, so this only
      // ever suppresses an unthreatened advance-toward-target).
      if (!homeward && plan.phase === 'mobilizing') continue;
      if (!homeward && !canBarbarianPressureEngage(state, unit, planTargetOwnerId(state, plan))) continue;
      const destination = homeward ? camp.position : targetPosition;
      if (!destination) continue;
      const reach = getUnitAttackProfile(unit.type).range;
      if (!homeward && plan.target.kind === 'city' && mapDistance(state.map, unit.position, destination) <= reach) {
        const city = state.cities[plan.target.id];
        const garrison = city ? getCityGarrisonUnit(state.units, city) : undefined;
        if (!garrison) {
          cityAttackOrders.push({ attackerUnitId: unit.id, cityId: plan.target.id, damage: 10 });
        } else if (canAttackByProfileOnMap(unit, garrison, state.map) && senses.forecast(unit, garrison).attackerSurvived) {
          attackOrders.push({ attackerUnitId: unit.id, defenderUnitId: garrison.id });
        }
        continue;
      }
      march(unit, marchStep(field, unit, destination, homeward ? 0 : reach));
    }
  }

  // #2312: a raider with no camp it can reach fends for itself: it raids, strikes or keeps moving.
  const retreatBelow = OPPONENT_CHALLENGE_PROFILES.standard.retreatHealthPercent;
  for (const unit of barbarianUnits) {
    if (opponentAI.barbarianHomeCampByUnitId[unit.id] || !isAbleToAct(unit)) continue;
    const mayRaid = (ownerId: string): boolean =>
      canTurnIndependentThreatOn(state, ownerId, `barbarian:${unit.id}`)
      && canBarbarianPressureEngage(state, unit, ownerId);
    if (canRaidTileUnder(field, unit, mayRaid)) {
      pillageOrders.push({ unitId: unit.id, tileKey: hexKey(unit.position) });
      continue;
    }
    const sensed = perceiveLocally('barbarian', state.map, perceivable, {
      actorId: unit.id,
      origins: [unit.position],
      radius: BARBARIAN_SENSE_RADIUS,
      isOwn: owner => owner === 'barbarian',
    }).foreignUnits;
    const strikes = planFocusStrikes(
      [unit],
      sensed.filter(foe => mayRaid(foe.owner)),
      (attacker, defender) => canAttackByProfileOnMap(attacker, defender, state.map)
        && isWorthStriking(attacker, defender, senses.forecast, BARBARIAN_MIN_TRADE),
      senses.forecast,
    );
    if (strikes.length > 0) {
      attackOrders.push(...strikes);
      continue;
    }
    const hurt = unit.health < retreatBelow;
    // Wounded, soldiers on it and no camp to run to: it stands its ground.
    if (hurt && sensed.some(foe => UNIT_DEFINITIONS[foe.type].strength > 0
      && mapDistance(state.map, unit.position, foe.position) <= 2)) continue;
    const quarry = hurt ? undefined : roamerQuarry(field, unit, sensed, BARBARIAN_SENSE_RADIUS, mayRaid);
    const goal = quarry && mapDistance(state.map, unit.position, quarry) > 1 ? quarry : roamingGoal(field, unit);
    march(unit, goal && marchStep(field, unit, goal));
  }

  return {
    updatedCamps: campTick.updatedCamps,
    spawnedUnits,
    moveOrders,
    marchRoutes,
    attackOrders,
    cityAttackOrders,
    pillageOrders,
    opponentAI,
    barbarianCampPressure: observationState.barbarianCampPressure ?? {},
  };
}

const BARBARIAN_CHASE_RANGE = 5;

function selectPlayerDefenderAtTarget(playerUnits: Unit[], targetKey: string, map: GameMap): Unit | undefined {
  return selectDefenderForAttack(
    playerUnits.filter(unit => hexKey(unit.position) === targetKey),
    map,
  );
}

export function processBarbarians(
  camps: BarbarianCamp[],
  map: GameMap,
  playerUnits: Unit[],
  seed: number,
  barbarianUnits?: Unit[],
  playerCities?: Array<{ id: string; position: HexCoord; owner: string }>,
): BarbarianProcessResult {
  const rng = lehmerRng(seed ^ 0xdeadbeef);
  const updatedCamps: BarbarianCamp[] = [];
  const spawnedUnits: Array<{ campId: string; position: HexCoord }> = [];
  const moveOrders: BarbarianMoveOrder[] = [];
  const attackOrders: BarbarianAttackOrder[] = [];
  const cityAttackOrders: BarbarianCityAttackOrder[] = [];

  // --- Camp processing: cooldowns and spawning ---
  for (const camp of camps) {
    const safeStrength = Number.isFinite(camp.strength) ? Math.max(0, camp.strength) : 1;
    const safeCooldown = Number.isFinite(camp.spawnCooldown) ? camp.spawnCooldown : 1;
    const newCooldown = safeCooldown - 1;

    if (newCooldown <= 0) {
      spawnedUnits.push({ campId: camp.id, position: { ...camp.position } });
      updatedCamps.push({
        ...camp,
        spawnCooldown: 4 + Math.floor(rng() * 3),
        strength: Math.min(MAX_BARBARIAN_CAMP_STRENGTH, safeStrength + 1),
      });
    } else {
      updatedCamps.push({
        ...camp,
        strength: Math.min(MAX_BARBARIAN_CAMP_STRENGTH, safeStrength),
        spawnCooldown: newCooldown,
      });
    }
  }

  // --- Barbarian unit movement and attack ---
  if (!barbarianUnits || barbarianUnits.length === 0) {
    return { updatedCamps, spawnedUnits, moveOrders, attackOrders, cityAttackOrders, pillageOrders: [] };
  }

  // Build a set of all occupied positions (for collision avoidance)
  const occupiedByUnit: Map<string, string> = new Map(); // hexKey → unitId
  const isOnMapLiving = (u: Unit): boolean =>
    !u.transportId && !u.airBase && !(typeof u.health === 'number' && (!Number.isFinite(u.health) || u.health <= 0));
  for (const u of barbarianUnits) {
    if (isOnMapLiving(u)) occupiedByUnit.set(hexKey(u.position), u.id);
  }
  for (const u of playerUnits) {
    if (isOnMapLiving(u)) occupiedByUnit.set(hexKey(u.position), u.id);
  }

  for (const barbUnit of barbarianUnits) {
    if (
      !isOnMapLiving(barbUnit)
      || !Number.isFinite(barbUnit.movementPointsLeft)
      || barbUnit.movementPointsLeft <= 0
    ) {
      continue;
    }

    // Find the nearest player unit within chase range
    let nearestTarget: Unit | null = null;
    let nearestDist = BARBARIAN_CHASE_RANGE + 1;
    for (const playerUnit of playerUnits) {
      if (!isOnMapLiving(playerUnit)) continue;
      const dist = mapDistance(map, barbUnit.position, playerUnit.position);
      // straight-line: the legacy chase inside a short range; the live planner passes it no player units
      if (dist < nearestDist) {
        nearestDist = dist;
        nearestTarget = playerUnit;
      }
    }

    if (!nearestTarget) {
      if (playerCities && playerCities.length > 0) {
        let nearestCity: (typeof playerCities)[0] | null = null;
        let nearestCityDist = BARBARIAN_CHASE_RANGE + 1;
        for (const city of playerCities) {
          const dist = mapDistance(map, barbUnit.position, city.position);
          // straight-line: the legacy chase inside a short range; the live planner passes it no player units
          if (dist < nearestCityDist) {
            nearestCityDist = dist;
            nearestCity = city;
          }
        }
        if (nearestCity) {
          if (nearestCityDist <= 1) {
            cityAttackOrders.push({ attackerUnitId: barbUnit.id, cityId: nearestCity.id, damage: 10 });
          } else {
            const neighbors = mapNeighbors(map, barbUnit.position);
            const passable = neighbors.filter(coord => {
              const t = map.tiles[hexKey(coord)];
              if (!t) return false;
              if (t.terrain === 'ocean' || t.terrain === 'coast' || t.terrain === 'mountain') return false;
              return !occupiedByUnit.get(hexKey(coord));
            });
            if (passable.length > 0) {
              let best = requireIndex(passable, 0);
              let bestD = mapDistance(map, requireIndex(passable, 0), nearestCity.position);
              for (const coord of passable) {
                const d = mapDistance(map, coord, nearestCity.position);
                if (d < bestD) { bestD = d; best = coord; }
              }
              moveOrders.push({ unitId: barbUnit.id, toCoord: best });
              occupiedByUnit.delete(hexKey(barbUnit.position));
              occupiedByUnit.set(hexKey(best), barbUnit.id);
            }
          }
        }
      }
      continue;
    }

    // If adjacent to target, issue an attack order
    if (canAttackByProfileOnMap(barbUnit, nearestTarget, map)) {
      const targetKey = hexKey(nearestTarget.position);
      const defender = selectPlayerDefenderAtTarget(playerUnits, targetKey, map) ?? nearestTarget;
      attackOrders.push({ attackerUnitId: barbUnit.id, defenderUnitId: defender.id });
      continue;
    }

    // Otherwise, move one step toward the target
    const neighbors = mapNeighbors(map, barbUnit.position);
    // Filter to passable, unoccupied tiles
    const passable = neighbors.filter(coord => {
      const tile = map.tiles[hexKey(coord)];
      if (!tile) return false;
      if (tile.terrain === 'ocean' || tile.terrain === 'coast' || tile.terrain === 'mountain') return false;
      const key = hexKey(coord);
      // Allow moving onto player unit tiles (will become an attack next turn)
      const occupant = occupiedByUnit.get(key);
      return !occupant || occupant === nearestTarget.id;
    });

    if (passable.length === 0) continue;

    // Pick the neighbor closest to the target
    let bestCoord = requireIndex(passable, 0);
    let bestDist = mapDistance(map, requireIndex(passable, 0), nearestTarget.position);
    for (const coord of passable) {
      const d = mapDistance(map, coord, nearestTarget.position);
      if (d < bestDist) {
        bestDist = d;
        bestCoord = coord;
      }
    }

    // If the best step is onto the target tile, issue attack instead
    if (hexKey(bestCoord) === hexKey(nearestTarget.position)) {
      const targetKey = hexKey(nearestTarget.position);
      const defender = selectPlayerDefenderAtTarget(playerUnits, targetKey, map) ?? nearestTarget;
      attackOrders.push({ attackerUnitId: barbUnit.id, defenderUnitId: defender.id });
    } else {
      moveOrders.push({ unitId: barbUnit.id, toCoord: bestCoord });
      // Update occupancy map so later units in this loop don't collide
      occupiedByUnit.delete(hexKey(barbUnit.position));
      occupiedByUnit.set(hexKey(bestCoord), barbUnit.id);
    }
  }

  return { updatedCamps, spawnedUnits, moveOrders, attackOrders, cityAttackOrders, pillageOrders: [] };
}
