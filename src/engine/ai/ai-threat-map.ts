/**
 * #2307: what the enemy a civ can see could do to its units next turn. One ply: each visible hostile walks as far as
 * its movement lets it over the ground this civ knows, then strikes once.
 *
 * Fog-safe by construction: hostiles in fog or concealed are left out, the ground is the civ's own known map, and the
 * odds come from `buildObservedCombatContext`. Beasts count although the AI may be barred from hunting them.
 *
 * #2573: visible or remembered hostile naval transports also project fog-safe amphibious landing threats estimated
 * strictly from hull capacity and viewer-estimated era (never inspecting hidden `cargoUnitIds`).
 *
 * One map serves a civ's whole look-ahead. An enemy's reach is worked out once, the first time a tile near it is
 * asked about; `at` reads a scratch state's losses and its own units' new places without recomputing the reach.
 */
import type { GameState, HexCoord, Unit, UnitType } from '@/core/types';
import { classifyOwner } from '@/kernel/owner-kind';
import { hexKey, mapDistance, mapNeighbors } from '@/kernel/hex-utils';
import { canAttackUnitDomain, getUnitAttackProfile } from '@/systems/attack-targeting';
import { forecastCombat } from '@/systems/battle-forecast';
import { buildObservedCombatContext } from '@/systems/combat-context';
import { selectDefenderForAttack } from '@/systems/combat-defense-strength';
import { getVisibility, isUnitConcealedFrom, projectUnitForPlayer } from '@/domain/visibility';
import { estimateCombatEraForViewer } from '@/domain/research';
import { requireIndex } from '@/kernel/record-entry';
import { isNavalTransportUnitType, UNIT_DEFINITIONS } from '@/domain/roster';
import { getMovementStepCostFor, movementStepCostParamsForType } from '@/systems/unit-movement-cost';
import { hasAICombatRole } from '@/systems/unit-strategic-roles';
import { isAIHostileOwner } from './ai-hostility';
import { getKnownPathMap, type AIOperationalRouting } from './ai-operational-routing';
import { hasExploredVisibility } from './ai-seen-hostiles';
import { SUPPORT_RADIUS } from './ai-value-model';

/** A tile is safe to hold when a kill there is this unlikely and a strike leaves this much of the unit's health. */
const SAFE_KILL_RISK = 0.05;
const SAFE_DAMAGE_SHARE = 0.4;
/**
 * #2308: how often an enemy that must first walk to a tile strikes there. One already in range has no better target;
 * one that must come over has others to choose from, and leaves its own post to do it.
 */
const COMES_OVER = 0.7;
/**
 * #2573: fog-safe discount for capacity-estimated transport landings (direct amphibious assault vs next-turn inland
 * strike after disembarking onto an adjacent beach).
 */
const AMPHIBIOUS_RESOLVE = 0.6;
const LANDED_NEXT_TURN_RESOLVE = 0.45;

export interface Danger {
  /** Health the unit is expected to lose, over every strike that can land. */
  damage: number;
  /** 0..1 chance those strikes together kill it. */
  killRisk: number;
}

export interface ThreatField {
  danger(hex: HexCoord, unit: Unit): Danger;
  expectedIncomingDamage(hex: HexCoord, unit: Unit): number;
  expectedKillRisk(hex: HexCoord, unit: Unit): number;
  /** Whether `unit` can stand at `hex` through the enemy's next turn. A harmless scout nearby does not make it unsafe. */
  isSafeScreeningHex(hex: HexCoord, unit: Unit): boolean;
  /** Own combat units other than `unit` near enough to `hex` to share the enemy's attention. */
  supporters(hex: HexCoord, unit: Unit): number;
  /** The own unit that would answer a blow at `hex` in place of `unit`, if one stands there already. */
  shield(hex: HexCoord, unit: Unit): Unit | undefined;
  /** #2308: the enemies that could stand beside `hex` next turn with a move left to use there. */
  arrivals(hex: HexCoord): readonly Unit[];
}

export interface AIThreatMap {
  /** The same enemies as they stand in `state`: the live state, or a scratch state the look-ahead made from it. */
  at(state: GameState): ThreatField;
  /** #2308: the same enemies once a fight has left some of them with this much health, 0 for a dead one. */
  after(health: ReadonlyMap<string, number>): AIThreatMap;
}

/** An enemy as this civ sees it: a disguised agent is the unit it pretends to be. A remembered one stays as recalled. */
interface Threat {
  id: string;
  /** Backing live unit id (equals `id` for direct threats, or the transport hull id for estimated landing threats). */
  sourceId: string;
  seen: Unit;
  recalled?: true;
  /** Present when `seen` is a fog-safe capacity-estimated raider projected from a hostile naval transport (#2573). */
  transportType?: UnitType;
}
interface Hit { damage: number; spread: number; killChance: number }
/** A hit that lands only if the enemy comes for it: 1 for one that need not move. */
interface Strike extends Hit { resolve: number }
interface OwnUnits { ids: Map<string, string[]>; fighters: Unit[] }
/** A tile an enemy can walk to (or sail/land onto), with the movement it has left there. */
interface Step { tile: HexCoord; left: number; resolveOverride?: number }

const SAFE: Danger = { damage: 0, killRisk: 0 };

function estimatedLandingUnitType(era: number): UnitType {
  if (era >= 9) return 'infantry';
  if (era >= 6) return 'rifleman';
  if (era >= 5) return 'musketeer';
  if (era >= 3) return 'swordsman';
  return 'warrior';
}

/**
 * #2573: fog-safe landing threat estimate for a visible or remembered hostile transport.
 * Uses only public hull facts (`id`, `owner`, `type`, `position`) and viewer-estimated era — never `cargoUnitIds`.
 */
function transportLandingThreats(
  state: GameState,
  actorId: string,
  transport: Unit,
  recalled: boolean,
): Threat[] {
  if (!isNavalTransportUnitType(transport.type) || !isAIHostileOwner(state, actorId, transport.owner)) return [];
  const capacity = UNIT_DEFINITIONS[transport.type].cargoCapacity ?? 0;
  if (capacity <= 0) return [];
  const raiderCount = Math.max(1, Math.ceil(capacity / 2));
  const era = estimateCombatEraForViewer(state, actorId, transport.owner);
  const raiderType = estimatedLandingUnitType(era);
  const raiderDef = UNIT_DEFINITIONS[raiderType];

  const entries: Threat[] = [];
  for (let slot = 0; slot < raiderCount; slot += 1) {
    const id = `${transport.id}:landing:${slot}`;
    const seen: Unit = {
      id,
      type: raiderType,
      owner: transport.owner,
      position: { ...transport.position },
      movementPointsLeft: raiderDef.movementPoints,
      health: 100,
      experience: 0,
      hasMoved: false,
      hasActed: false,
      isResting: false,
    };
    entries.push({
      id,
      sourceId: transport.id,
      seen,
      ...(recalled ? { recalled: true as const } : {}),
      transportType: transport.type,
    });
  }
  return entries;
}

function seenThreats(state: GameState, actorId: string): Threat[] {
  const visibility = state.civilizations[actorId]?.visibility;
  const hasFog = hasExploredVisibility(state, actorId);
  return Object.values(state.units).flatMap(unit => {
    if (unit.owner === actorId || unit.transportId || unit.airBase || !Number.isFinite(unit.health) || unit.health <= 0) return [];
    if (hasFog && getVisibility(visibility, unit.position) !== 'visible') return [];
    if (isUnitConcealedFrom(state, unit, actorId)) return [];
    const seen = projectUnitForPlayer(unit, state, actorId);
    if (!seen) return [];
    const result: Threat[] = [];
    const dangerous = UNIT_DEFINITIONS[seen.type].strength > 0
      && getUnitAttackProfile(seen.type).targets.includes('unit')
      && (classifyOwner(seen.owner) === 'beast' || isAIHostileOwner(state, actorId, seen.owner));
    if (dangerous) {
      result.push({ id: unit.id, sourceId: unit.id, seen });
    }
    if (isNavalTransportUnitType(seen.type) && isAIHostileOwner(state, actorId, seen.owner)) {
      result.push(...transportLandingThreats(state, actorId, seen, false));
    }
    return result;
  });
}

function rememberedThreats(origin: GameState, actorId: string, remembered: readonly Unit[]): Threat[] {
  return remembered.flatMap(seen => {
    const result: Threat[] = [];
    if (UNIT_DEFINITIONS[seen.type].strength > 0 && getUnitAttackProfile(seen.type).targets.includes('unit')) {
      result.push({ id: seen.id, sourceId: seen.id, seen, recalled: true as const });
    }
    if (isNavalTransportUnitType(seen.type)) {
      result.push(...transportLandingThreats(origin, actorId, seen, true));
    }
    return result;
  });
}

/** `remembered` adds enemies the civ has lost sight of (`rememberedFoes`) to those it sees. */
export function createThreatMap(
  origin: GameState,
  actorId: string,
  routing: AIOperationalRouting,
  remembered: readonly Unit[] = [],
): AIThreatMap {
  let threats: Threat[] | undefined;
  const reaches = new Map<string, ReadonlyMap<string, Step>>();
  const hits = new Map<string, Hit>();
  const own = new WeakMap<GameState['units'], OwnUnits>();

  /** The tiles an enemy could stand on after moving (or sail/land onto for a transport), its own first. */
  const reachOf = (threat: Threat): ReadonlyMap<string, Step> => {
    const known = reaches.get(threat.id);
    if (known) return known;
    const enemy = threat.seen;
    const map = hasExploredVisibility(origin, actorId) ? getKnownPathMap(origin, actorId, routing) : origin.map;

    if (threat.transportType) {
      const navalParams = movementStepCostParamsForType(threat.transportType, 'naval', { owner: enemy.owner });
      const navalReach = new Map<string, Step>([
        [hexKey(enemy.position), { tile: enemy.position, left: UNIT_DEFINITIONS[threat.transportType].movementPoints }],
      ]);
      const queue: HexCoord[] = [enemy.position];
      for (let index = 0; index < queue.length; index += 1) {
        const from = requireIndex(queue, index);
        const remaining = navalReach.get(hexKey(from))?.left ?? 0;
        if (remaining <= 0) continue;
        for (const to of mapNeighbors(map, from)) {
          const key = hexKey(to);
          if (!map.tiles[key]) continue;
          const cost = getMovementStepCostFor(navalParams, map, from, to);
          const left = index === 0 && cost !== Infinity ? Math.max(0, remaining - cost) : remaining - cost;
          if (left < 0 || left <= (navalReach.get(key)?.left ?? -1)) continue;
          navalReach.set(key, { tile: to, left });
          queue.push(to);
        }
      }

      const combined = new Map<string, Step>();
      for (const [key, { tile }] of navalReach) {
        combined.set(key, { tile, left: 1, resolveOverride: AMPHIBIOUS_RESOLVE });
      }
      for (const { tile } of navalReach.values()) {
        for (const shore of mapNeighbors(map, tile)) {
          const shoreKey = hexKey(shore);
          if (combined.has(shoreKey)) continue;
          const terrain = map.tiles[shoreKey]?.terrain;
          if (!terrain || terrain === 'ocean' || terrain === 'coast' || terrain === 'mountain') continue;
          combined.set(shoreKey, { tile: shore, left: 1, resolveOverride: LANDED_NEXT_TURN_RESOLVE });
        }
      }
      reaches.set(threat.id, combined);
      return combined;
    }

    // Its technologies are its own secret, so none are assumed.
    const params = movementStepCostParamsForType(enemy.type, 'land', { owner: enemy.owner });
    const reach = new Map<string, Step>([[hexKey(enemy.position), { tile: enemy.position, left: UNIT_DEFINITIONS[enemy.type].movementPoints }]]);
    const queue: HexCoord[] = [enemy.position];
    for (let index = 0; index < queue.length; index += 1) {
      const from = requireIndex(queue, index);
      const remaining = reach.get(hexKey(from))?.left ?? 0;
      if (remaining <= 0) continue;
      for (const to of mapNeighbors(map, from)) {
        const key = hexKey(to);
        const cost = map.tiles[key] ? getMovementStepCostFor(params, map, from, to) : 1;
        // A unit with a point left may always take one step, as the movement range allows.
        const left = index === 0 && cost !== Infinity ? Math.max(0, remaining - cost) : remaining - cost;
        if (left < 0 || left <= (reach.get(key)?.left ?? -1)) continue;
        reach.set(key, { tile: to, left });
        queue.push(to);
      }
    }
    reaches.set(threat.id, reach);
    return reach;
  };

  const ownUnits = (state: GameState): OwnUnits => {
    let units = own.get(state.units);
    if (units) return units;
    units = { ids: new Map(), fighters: [] };
    for (const unit of Object.values(state.units)) {
      if (unit.owner !== actorId || unit.transportId || unit.airBase || !Number.isFinite(unit.health) || unit.health <= 0) continue;
      const key = hexKey(unit.position);
      units.ids.set(key, [...(units.ids.get(key) ?? []), unit.id]);
      if (hasAICombatRole(unit.type)) units.fighters.push(unit);
    }
    own.set(state.units, units);
    return units;
  };

  const maxMovementOf = (threat: Threat): number => (
    threat.transportType
      ? UNIT_DEFINITIONS[threat.transportType].movementPoints + 1
      : UNIT_DEFINITIONS[threat.seen.type].movementPoints
  );

  /** Where `threat` could strike `hex` from. A tile one of this civ's other units holds is closed to it. */
  const strikingTiles = (state: GameState, threat: Threat, hex: HexCoord, unit: Unit): Step[] => {
    const enemy = threat.seen;
    const { range } = getUnitAttackProfile(enemy.type);
    const span = mapDistance(state.map, enemy.position, hex);
    if (span === 0 || span > maxMovementOf(threat) + range) return [];
    const target = hexKey(hex);
    const held = ownUnits(state).ids;
    return [...reachOf(threat)].flatMap(([key, step]) => {
      if (key === target || mapDistance(state.map, step.tile, hex) > range) return [];
      return held.get(key)?.some(id => id !== unit.id) ? [] : [step];
    });
  };

  const hitOf = (state: GameState, enemy: Unit, from: HexCoord, hex: HexCoord, unit: Unit): Hit => {
    const key = [enemy.id, enemy.health, hexKey(from), unit.id, unit.health, hexKey(hex)].join('|');
    let hit = hits.get(key);
    if (!hit) {
      const attacker = { ...enemy, position: from };
      const defender = { ...unit, position: hex };
      const forecast = forecastCombat(attacker, defender, state.map,
        buildObservedCombatContext(state, actorId, attacker, defender),
        estimateCombatEraForViewer(state, actorId, enemy.owner), state);
      const { min, max, expected } = forecast.defenderDamage;
      hits.set(key, hit = { damage: expected, spread: (max - min) / 2, killChance: forecast.defenderKillChance });
    }
    return hit;
  };

  /** The enemies still alive in `state`, each with the health it has left there. */
  const livingIn = (state: GameState, fought: ReadonlyMap<string, number>): Threat[] => {
    threats ??= [...seenThreats(origin, actorId), ...rememberedThreats(origin, actorId, remembered)];
    return threats.flatMap(threat => {
      const sourceHealth = fought.get(threat.sourceId) ?? (threat.recalled ? threat.seen : state.units[threat.sourceId])?.health;
      if (!sourceHealth || sourceHealth <= 0) return [];
      const effectiveHealth = threat.transportType ? threat.seen.health : sourceHealth;
      return [{ ...threat, seen: { ...threat.seen, health: effectiveHealth } }];
    });
  };

  const measure = (state: GameState, hex: HexCoord, unit: Unit, enemies: readonly Threat[]): Danger => {
    const melee: Array<{ hit: Strike; tiles: HexCoord[] }> = [];
    const landing: Strike[] = [];
    for (const threat of enemies) {
      const enemy = threat.seen;
      if (!canAttackUnitDomain(enemy, unit)) continue;
      const steps = strikingTiles(state, threat, hex, unit);
      const [firstStep] = steps;
      if (!firstStep) continue;
      const { range } = getUnitAttackProfile(enemy.type);
      const bestStep = steps.reduce((best, candidate) => (
        (candidate.resolveOverride ?? 1) > (best.resolveOverride ?? 1) ? candidate : best
      ), firstStep);
      const resolve = bestStep.resolveOverride
        ?? (mapDistance(state.map, enemy.position, hex) <= range ? 1 : COMES_OVER);
      const hit = { ...hitOf(state, enemy, bestStep.tile, hex, unit), resolve };
      if (range > 1) landing.push(hit);
      else melee.push({ hit, tiles: steps.map(step => step.tile) });
    }
    // Each unit beside the tile needs a tile of its own: in a pass, only one of them gets there.
    const room = new Set(melee.flatMap(entry => entry.tiles.map(hexKey))).size;
    landing.push(...melee.map(entry => entry.hit).sort((left, right) => right.damage - left.damage).slice(0, room));
    if (landing.length === 0) return SAFE;
    const total = landing.reduce((sum, hit) => sum + hit.damage, 0);
    const spread = Math.sqrt(landing.reduce((sum, hit) => sum + hit.spread ** 2, 0));
    const together = spread > 0
      ? Math.min(1, Math.max(0, (total + spread - unit.health) / (2 * spread)))
      : Number(total >= unit.health);
    const resolve = total > 0 ? landing.reduce((sum, hit) => sum + hit.resolve * hit.damage, 0) / total : 1;
    return {
      damage: resolve * Math.min(unit.health, total),
      killRisk: resolve * (landing.length === 1 ? requireIndex(landing, 0).killChance : Math.max(together, ...landing.map(hit => hit.killChance))),
    };
  };

  const fieldFor = (state: GameState, fought: ReadonlyMap<string, number>): ThreatField => {
    const answers = new Map<string, Danger>();
    let enemies: readonly Threat[] | undefined;
    const living = (): readonly Threat[] => enemies ??= livingIn(state, fought);
    const danger = (hex: HexCoord, unit: Unit): Danger => {
      const key = `${unit.id}|${unit.health}|${hexKey(hex)}`;
      let answer = answers.get(key);
      if (!answer) answers.set(key, answer = measure(state, hex, unit, living()));
      return answer;
    };
    return {
      danger,
      expectedIncomingDamage: (hex, unit) => danger(hex, unit).damage,
      expectedKillRisk: (hex, unit) => danger(hex, unit).killRisk,
      isSafeScreeningHex: (hex, unit) => {
        const { damage, killRisk } = danger(hex, unit);
        return killRisk <= SAFE_KILL_RISK && damage <= unit.health * SAFE_DAMAGE_SHARE;
      },
      supporters: (hex, unit) => ownUnits(state).fighters.filter(other => other.id !== unit.id
        && mapDistance(state.map, other.position, hex) <= SUPPORT_RADIUS).length,
      shield: (hex, unit) => {
        const key = hexKey(hex);
        const { ids, fighters } = ownUnits(state);
        if (!ids.has(key)) return undefined;
        return selectDefenderForAttack(fighters.filter(other => other.id !== unit.id && hexKey(other.position) === key), state.map);
      },
      arrivals: hex => living().filter(threat =>
        mapDistance(state.map, threat.seen.position, hex) <= maxMovementOf(threat) + (threat.transportType ? 1 : 0)
        && [...reachOf(threat).values()].some(({ tile, left }) => left > 0 && mapDistance(state.map, tile, hex) === 1))
        .map(threat => threat.seen),
    };
  };

  const mapAfter = (fought: ReadonlyMap<string, number>): AIThreatMap => {
    const fields = new WeakMap<GameState['units'], ThreatField>();
    return {
      at(state) {
        let field = fields.get(state.units);
        if (!field) fields.set(state.units, field = fieldFor(state, fought));
        return field;
      },
      after: health => mapAfter(new Map([...fought, ...health])),
    };
  };
  return mapAfter(new Map());
}
