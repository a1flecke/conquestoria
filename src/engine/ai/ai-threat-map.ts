/**
 * #2307: what the enemy a civ can see could do to its units next turn. One ply: each visible hostile walks as far as
 * its movement lets it over the ground this civ knows, then strikes once.
 *
 * Fog-safe by construction: hostiles in fog or concealed are left out, the ground is the civ's own known map, and the
 * odds come from `buildObservedCombatContext`. Beasts count although the AI may be barred from hunting them.
 *
 * One map serves a civ's whole look-ahead. An enemy's reach is worked out once, the first time a tile near it is
 * asked about; `at` reads a scratch state's losses and its own units' new places without recomputing the reach.
 */
import type { GameState, HexCoord, Unit } from '@/core/types';
import { classifyOwner } from '@/kernel/owner-kind';
import { hexKey, mapDistance, mapNeighbors } from '@/kernel/hex-utils';
import { canAttackUnitDomain, getUnitAttackProfile } from '@/systems/attack-targeting';
import { forecastCombat } from '@/systems/battle-forecast';
import { buildObservedCombatContext } from '@/systems/combat-context';
import { selectDefenderForAttack } from '@/systems/combat-defense-strength';
import { isUnitConcealedFrom } from '@/systems/concealment';
import { estimateCombatEraForViewer } from '@/systems/era-resolution';
import { projectUnitForPlayer } from '@/systems/espionage-stealth';
import { getVisibility } from '@/systems/fog-of-war';
import { requireIndex } from '@/systems/record-entry';
import { UNIT_DEFINITIONS } from '@/systems/unit-definitions';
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
interface Threat { id: string; seen: Unit; recalled?: true }
interface Hit { damage: number; spread: number; killChance: number }
/** A hit that lands only if the enemy comes for it: 1 for one that need not move. */
interface Strike extends Hit { resolve: number }
interface OwnUnits { ids: Map<string, string[]>; fighters: Unit[] }
/** A tile an enemy can walk to, with the movement it has left there. */
interface Step { tile: HexCoord; left: number }

const SAFE: Danger = { damage: 0, killRisk: 0 };

function seenThreats(state: GameState, actorId: string): Threat[] {
  const visibility = state.civilizations[actorId]?.visibility;
  const hasFog = hasExploredVisibility(state, actorId);
  return Object.values(state.units).flatMap(unit => {
    if (unit.owner === actorId || unit.transportId || unit.airBase) return [];
    if (hasFog && getVisibility(visibility, unit.position) !== 'visible') return [];
    if (isUnitConcealedFrom(state, unit, actorId)) return [];
    const seen = projectUnitForPlayer(unit, state, actorId);
    const dangerous = seen && UNIT_DEFINITIONS[seen.type].strength > 0
      && getUnitAttackProfile(seen.type).targets.includes('unit')
      && (classifyOwner(seen.owner) === 'beast' || isAIHostileOwner(state, actorId, seen.owner));
    return dangerous ? [{ id: unit.id, seen }] : [];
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

  /** The tiles an enemy could stand on after moving, its own first. Ground this civ has never seen counts as open. */
  const reachOf = (enemy: Unit): ReadonlyMap<string, Step> => {
    const known = reaches.get(enemy.id);
    if (known) return known;
    const map = hasExploredVisibility(origin, actorId) ? getKnownPathMap(origin, actorId, routing) : origin.map;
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
    reaches.set(enemy.id, reach);
    return reach;
  };

  const ownUnits = (state: GameState): OwnUnits => {
    let units = own.get(state.units);
    if (units) return units;
    units = { ids: new Map(), fighters: [] };
    for (const unit of Object.values(state.units)) {
      if (unit.owner !== actorId || unit.transportId || unit.airBase) continue;
      const key = hexKey(unit.position);
      units.ids.set(key, [...(units.ids.get(key) ?? []), unit.id]);
      if (hasAICombatRole(unit.type)) units.fighters.push(unit);
    }
    own.set(state.units, units);
    return units;
  };

  /** Where `enemy` could strike `hex` from. A tile one of this civ's other units holds is closed to it. */
  const strikingTiles = (state: GameState, enemy: Unit, hex: HexCoord, unit: Unit): HexCoord[] => {
    const { range } = getUnitAttackProfile(enemy.type);
    const span = mapDistance(state.map, enemy.position, hex);
    if (span === 0 || span > UNIT_DEFINITIONS[enemy.type].movementPoints + range) return [];
    const target = hexKey(hex);
    const held = ownUnits(state).ids;
    return [...reachOf(enemy)].flatMap(([key, { tile }]) => {
      if (key === target || mapDistance(state.map, tile, hex) > range) return [];
      return held.get(key)?.some(id => id !== unit.id) ? [] : [tile];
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
  const livingIn = (state: GameState, fought: ReadonlyMap<string, number>): Unit[] => {
    threats ??= [...seenThreats(origin, actorId), ...remembered.map(seen => ({ id: seen.id, seen, recalled: true as const }))];
    return threats.flatMap(({ id, seen, recalled }) => {
      const health = fought.get(id) ?? (recalled ? seen : state.units[id])?.health;
      return health ? [{ ...seen, health }] : [];
    });
  };

  const measure = (state: GameState, hex: HexCoord, unit: Unit, enemies: readonly Unit[]): Danger => {
    const melee: Array<{ hit: Strike; tiles: HexCoord[] }> = [];
    const landing: Strike[] = [];
    for (const enemy of enemies) {
      if (!canAttackUnitDomain(enemy, unit)) continue;
      const tiles = strikingTiles(state, enemy, hex, unit);
      const [from] = tiles;
      if (!from) continue;
      const { range } = getUnitAttackProfile(enemy.type);
      const hit = { ...hitOf(state, enemy, from, hex, unit), resolve: mapDistance(state.map, enemy.position, hex) <= range ? 1 : COMES_OVER };
      if (range > 1) landing.push(hit);
      else melee.push({ hit, tiles });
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
    let enemies: readonly Unit[] | undefined;
    const living = (): readonly Unit[] => enemies ??= livingIn(state, fought);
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
      arrivals: hex => living().filter(enemy =>
        mapDistance(state.map, enemy.position, hex) <= UNIT_DEFINITIONS[enemy.type].movementPoints
        && [...reachOf(enemy).values()].some(({ tile, left }) => left > 0 && mapDistance(state.map, tile, hex) === 1)),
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
