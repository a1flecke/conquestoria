/**
 * #2312: what a city-state does with its soldiers on a turn. It keeps one at home, strikes together what it can bring
 * down, and marches the rest only when it is strong enough for what it would meet.
 */
import type { City, GameState, HexCoord, MinorCivState, Unit } from '@/core/types';
import type { AIObjectiveTarget, AIStrategicPlan } from '@/core/types/ai';
import { isMinorCivHostileToOwner, OPPONENT_CHALLENGE_PROFILES, resolveOpponentChallenge } from '@/domain/civs';
import { type MinorCivView, perceiveLocally } from '@/domain/visibility';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { isOnAnotherLandmass } from '@/domain/world';
import type { EventBus } from '@/kernel/event-bus';
import { hexKey, mapDistance, mapNeighbors } from '@/kernel/hex-utils';
import { isAlwaysHostilePair } from '@/kernel/owner-kind';
import { requireIndex } from '@/kernel/record-entry';
import { canUnitAttackTarget, getUnitAttackProfile } from './attack-targeting';
import { getTerrainDefenseBonus } from './combat-defense-strength';
import { MINOR_CIV_DEFINITIONS } from './minor-civ-definitions';
import { isWorthStriking, type NpcWorldSenses, planFocusStrikes, routeNpcUnitFullTurn } from './npc-tactics-shared';
import { resolveWorldActorAttack, walkNpcRoute } from './npc-world-actions';
import type { CombatCommandPort } from './combat-command-port';
import type { MovementCommandPort } from './movement-command-port';
import { createNpcWorldSenses } from './npc-world-senses';
import { getBlockingMapEntityKeysForOwner } from './unit-movement-legality';

export interface PurposefulMinorCivPlanResult {
  plan: AIStrategicPlan | null;
  /** Made before the attacks, so a shooter steps back and then fires. */
  moveOrders: Array<{ unitId: string; to: HexCoord; route: HexCoord[] }>;
  attackOrders: Array<{ attackerUnitId: string; defenderUnitId: string }>;
}

const MINOR_OPERATIONAL_RADIUS = 6;
const MINOR_RESOURCE_RADIUS = 4;
/** Hostiles this near the city count together against its soldiers. */
const MINOR_THREAT_RADIUS = 5;
/** The least a blow must cost its target, as a multiple of what it costs the striker (shares of health). */
const MINOR_MIN_TRADE = { explorer: 1, standard: 0.75, veteran: 0.75 } as const;

function makeMinorPlan(
  state: GameState,
  mc: MinorCivState,
  aim: AIObjectiveTarget<'defend' | 'repel' | 'support-ally'>,
  reason: AIStrategicPlan['reasonCodes'][number],
): AIStrategicPlan {
  const city = requireIndex(state.cities, mc.cityId);
  const { objective, target } = aim;
  const safeTurn = Number.isFinite(state.turn) ? state.turn : 0;
  return {
    id: `minor-plan:${mc.id}:${safeTurn}:${objective}`,
    actorId: mc.id,
    ...aim,
    theaterId: `minor:${mc.id}`,
    phase: target.kind === 'region' ? 'scouting' : 'advancing',
    reasonCodes: [reason],
    commitment: objective === 'defend' ? 1 : 0.7,
    createdTurn: safeTurn,
    reconsiderAfterTurn: safeTurn + 2,
    expiresAfterTurn: safeTurn + 6,
    lastProgressTurn: safeTurn,
    rallyPoint: { ...city.position },
    requiredRoles: { frontline: 1 },
    assignedUnitIds: mc.units.filter(unitId => {
      const unit = state.units[unitId];
      return Boolean(unit && Number.isFinite(unit.health) && unit.health > 0);
    }).sort(),
  };
}

function minorPlanPosition(state: GameState, plan: AIStrategicPlan): HexCoord | null {
  if (plan.target.kind === 'unit') return state.units[plan.target.id]?.position ?? null;
  if (plan.target.kind === 'city') return state.cities[plan.target.id]?.position ?? null;
  if (plan.target.kind === 'camp') return state.barbarianCamps[plan.target.id]?.position ?? null;
  return plan.target.kind === 'resource' ? plan.target.position : plan.target.anchor;
}

function isAlliedDefenseTarget(state: GameState, mc: MinorCivState, unit: Unit): boolean {
  return Object.entries(mc.chainStatusByCiv).some(([allyId, status]) => {
    if (status.status !== 'allied') return false;
    const ally = state.civilizations[allyId];
    if (!ally || ally.isEliminated) return false;
    const atWar = ally.diplomacy.atWarWith.includes(unit.owner)
      || Boolean(state.civilizations[unit.owner]?.diplomacy.atWarWith.includes(allyId));
    if (!atWar) return false;
    return ally.cities.some(cityId => {
      const city = state.cities[cityId];
      return city && mapDistance(state.map, city.position, unit.position) <= 2;
    }) || ally.units.some(unitId => {
      const allyUnit = state.units[unitId];
      return allyUnit
        && Number.isFinite(allyUnit.health)
        && allyUnit.health > 0
        && !allyUnit.transportId
        && !allyUnit.airBase
        && mapDistance(state.map, allyUnit.position, unit.position) <= 1;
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

function isLive(unit: Unit): boolean {
  return typeof unit.health !== 'number' || (Number.isFinite(unit.health) && unit.health > 0);
}

function strengthOf(unit: Unit): number {
  return UNIT_DEFINITIONS[unit.type].strength * unit.health / 100;
}

/** The soldier that stays with the city: the one already nearest it, then the healthiest. */
function homeGuardId(state: GameState, city: City, soldiers: readonly Unit[]): string | undefined {
  return soldiers
    .filter(unit => unit.type !== 'scout' && UNIT_DEFINITIONS[unit.type].strength > 0)
    // straight-line: which soldier is already at home
    .sort((a, b) =>
      mapDistance(state.map, city.position, a.position) - mapDistance(state.map, city.position, b.position)
      || b.health - a.health
      || a.id.localeCompare(b.id))[0]?.id;
}

export function planPurposefulMinorCivTurn(
  state: GameState,
  minorCivId: string,
  senses: NpcWorldSenses = createNpcWorldSenses(state, minorCivId),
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
  const legalHostiles = nearestHostiles(state, view, city.position).filter(unit => !senses.isHidden(unit));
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
    .filter(event => event.type === 'military_attacked'
      && Number.isFinite(event.turn)
      && Number.isFinite(state.turn)
      && state.turn - event.turn <= 6)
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
  const existingTargetUnit = existing?.target.kind === 'unit' ? state.units[existing.target.id] : undefined;
  const existingTargetRemainsHostile = existing?.target.kind !== 'unit'
    || Boolean(
      existingTargetUnit
      && isLive(existingTargetUnit)
      && isMinorCivHostileToOwner(state, mc.id, existingTargetUnit.owner),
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
    && Number.isFinite(state.turn)
    && Number.isFinite(existing.expiresAfterTurn)
    && state.turn <= existing.expiresAfterTurn
    && mapDistance(state.map, city.position, existingPosition) <= MINOR_OPERATIONAL_RADIUS
    && (!chosen || existingMatchesChosen)
  ) {
    plan = { ...existing, assignedUnitIds: plan.assignedUnitIds };
  }

  const challenge = resolveOpponentChallenge(state);
  const profile = OPPONENT_CHALLENGE_PROFILES[challenge];
  const challengeThreshold = challenge === 'explorer' ? 1.15 : challenge === 'veteran' ? 0.9 : 1;
  const archetypeThreshold = definition.archetype === 'militaristic' ? 0.9 : 1.2;
  const soldiers = [...mc.units].sort().flatMap(unitId => {
    const unit = state.units[unitId];
    return unit && isLive(unit) ? [unit] : [];
  });
  const threats = legalHostiles.filter(unit => mapDistance(state.map, city.position, unit.position) <= MINOR_THREAT_RADIUS);
  const ownStrength = soldiers.reduce((total, unit) => total + strengthOf(unit), 0);
  const threatStrength = threats.reduce((total, unit) => total + strengthOf(unit), 0);
  const targetPosition = minorPlanPosition(state, plan) ?? city.position;
  const targetUnit = plan.target.kind === 'unit' ? state.units[plan.target.id] : undefined;
  const targetStrength = targetUnit ? UNIT_DEFINITIONS[targetUnit.type].strength : 0;
  const leavingHome = mapDistance(state.map, city.position, targetPosition) > 3;
  const requiredRatio = Math.max(0.75, leavingHome ? archetypeThreshold * challengeThreshold : 0.75);
  const authorized = targetStrength === 0 || ownStrength >= Math.max(targetStrength, threatStrength) * requiredRatio;

  const able = soldiers.filter(unit =>
    Number.isFinite(unit.movementPointsLeft) && unit.movementPointsLeft > 0 && !unit.hasActed);
  const guardId = homeGuardId(state, city, soldiers);
  const occupied = new Set(Object.values(state.units)
    .filter(unit => !unit.transportId)
    .map(unit => hexKey(unit.position)));
  // #1704 (A3): the canonical blocker rule (foreign cities, barbarian camps, pirate enclaves).
  const blocked = getBlockingMapEntityKeysForOwner(state, mc.id);
  const isOpen = (coord: HexCoord): boolean => {
    const terrain = state.map.tiles[hexKey(coord)]?.terrain;
    return terrain !== undefined && terrain !== 'ocean' && terrain !== 'coast' && terrain !== 'mountain'
      && !occupied.has(hexKey(coord)) && !blocked.has(hexKey(coord));
  };
  const moveOrders: PurposefulMinorCivPlanResult['moveOrders'] = [];
  const order = (unit: Unit, route: HexCoord[]): void => {
    const to = route.at(-1);
    if (!to) return;
    occupied.delete(hexKey(unit.position));
    occupied.add(hexKey(to));
    moveOrders.push({ unitId: unit.id, to, route });
  };
  const march = (unit: Unit, goal: HexCoord, standOff: number): void => {
    const route = routeNpcUnitFullTurn(state.map, unit, goal, {
      canEnter: isOpen,
      stopsOn: senses.zoneOfControlKeys(unit),
    });
    if (!route) return;
    const halt = standOff > 1
      ? route.path.findIndex(coord => mapDistance(state.map, coord, goal) <= standOff)
      : -1;
    order(unit, halt < 0 ? route.path : route.path.slice(0, halt + 1));
  };

  // A shooter with a blade beside it steps back to a tile it can still fire from, and is judged as it will stand there.
  const pressed = (coord: HexCoord): boolean => legalHostiles.some(hostile =>
    getUnitAttackProfile(hostile.type).kind === 'melee' && mapDistance(state.map, coord, hostile.position) <= 1);
  const steppedBack = new Map<string, { unit: Unit; path: HexCoord[] }>();
  const claimed = new Set<string>();
  for (const unit of able) {
    const range = getUnitAttackProfile(unit.type).range;
    if (range < 2 || !pressed(unit.position)) continue;
    const zones = senses.zoneOfControlKeys(unit);
    for (const coord of mapNeighbors(state.map, unit.position)) {
      if (!isOpen(coord) || claimed.has(hexKey(coord)) || pressed(coord)) continue;
      if (!legalHostiles.some(hostile => mapDistance(state.map, coord, hostile.position) <= range)) continue;
      if (unit.id === guardId && mapDistance(state.map, coord, city.position) > 1) continue;
      const route = routeNpcUnitFullTurn(state.map, unit, coord, { canEnter: isOpen, stopsOn: zones });
      // It must still have movement left to fire with.
      if (!route || hexKey(route.destination) !== hexKey(coord) || route.cost >= unit.movementPointsLeft) continue;
      claimed.add(hexKey(coord));
      steppedBack.set(unit.id, {
        unit: { ...unit, position: coord, movementPointsLeft: unit.movementPointsLeft - route.cost, hasMoved: true },
        path: route.path,
      });
      break;
    }
  }

  const strikes = planFocusStrikes(
    able.map(unit => steppedBack.get(unit.id)?.unit ?? unit),
    legalHostiles,
    (attacker, target) =>
      canUnitAttackTarget(state, attacker, target.position, { requireVisibility: false }).ok
      // A badly hurt soldier only takes a blow that finishes the fight.
      && isWorthStriking(attacker, target, senses.forecast,
        !Number.isFinite(attacker.health) || attacker.health < profile.retreatHealthPercent ? Number.POSITIVE_INFINITY : MINOR_MIN_TRADE[challenge]),
    senses.forecast,
  );
  for (const strike of strikes) {
    const unit = state.units[strike.attackerUnitId];
    const back = steppedBack.get(strike.attackerUnitId);
    if (unit && back) order(unit, back.path);
  }

  const striking = new Set(strikes.map(strike => strike.attackerUnitId));
  for (const unit of able) {
    if (striking.has(unit.id)) continue;
    const fromCity = mapDistance(state.map, unit.position, city.position);
    const guarding = unit.id === guardId;
    const falling = !Number.isFinite(unit.health) || unit.health < profile.retreatHealthPercent;
    if (guarding && threats.length > 0) {
      // A soldier in the city is what stops it being walked into.
      if (hexKey(unit.position) !== hexKey(city.position)) march(unit, city.position, 0);
    } else if (guarding || falling || !authorized) {
      if (fromCity > 1) march(unit, city.position, 0);
      else if (threats.length > 0 && !falling) {
        const cover = (coord: HexCoord) => getTerrainDefenseBonus(state.map.tiles[hexKey(coord)]?.terrain ?? '');
        const better = mapNeighbors(state.map, unit.position)
          .filter(coord => isOpen(coord) && mapDistance(state.map, coord, city.position) <= 1
            && cover(coord) > cover(unit.position))
          .sort((a, b) => cover(b) - cover(a) || hexKey(a).localeCompare(hexKey(b)))[0];
        if (better) march(unit, better, 0);
      }
    } else if (chosen || fromCity > 3) {
      if (hexKey(unit.position) !== hexKey(targetPosition)) march(unit, targetPosition, getUnitAttackProfile(unit.type).range);
    }
  }

  if (!authorized && chosen) plan = { ...plan, phase: 'mobilizing', commitment: 0.4 };
  return { plan, moveOrders, attackOrders: strikes };
}

export function executePurposefulMinorCivOrders(
  state: GameState,
  planned: PurposefulMinorCivPlanResult,
  bus: EventBus,
  movementPort?: MovementCommandPort,
  combatPort?: CombatCommandPort,
): GameState {
  let next = state;
  for (const order of planned.moveOrders) next = walkNpcRoute(next, order.unitId, order.route, bus, movementPort);
  for (const strike of planned.attackOrders) {
    next = resolveWorldActorAttack(next, strike.attackerUnitId, strike.defenderUnitId, bus, combatPort);
  }
  return next;
}
