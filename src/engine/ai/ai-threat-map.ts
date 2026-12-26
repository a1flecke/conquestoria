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
}

export interface AIThreatMap {
  /** The same enemies as they stand in `state`: the live state, or a scratch state the look-ahead made from it. */
  at(state: GameState): ThreatField;
}

/** An enemy as this civ sees it: a disguised agent is the unit it pretends to be. */
interface Threat { id: string; seen: Unit }
interface Hit { damage: number; spread: number; killChance: number }
interface OwnUnits { ids: Map<string, string[]>; fighters: Unit[] }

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

export function createThreatMap(origin: GameState, actorId: string, routing: AIOperationalRouting): AIThreatMap {
  let threats: Threat[] | undefined;
  const reaches = new Map<string, ReadonlyMap<string, HexCoord>>();
  const hits = new Map<string, Hit>();
  const fields = new WeakMap<GameState['units'], ThreatField>();
  const own = new WeakMap<GameState['units'], OwnUnits>();

  /** The tiles an enemy could stand on after moving, its own first. Ground this civ has never seen counts as open. */
  const reachOf = (enemy: Unit): ReadonlyMap<string, HexCoord> => {
    let reach = reaches.get(enemy.id);
    if (reach) return reach;
    const map = hasExploredVisibility(origin, actorId) ? getKnownPathMap(origin, actorId, routing) : origin.map;
    // Its technologies are its own secret, so none are assumed.
    const params = movementStepCostParamsForType(enemy.type, 'land', { owner: enemy.owner });
    const budget = UNIT_DEFINITIONS[enemy.type].movementPoints;
    const left = new Map([[hexKey(enemy.position), budget]]);
    const found = new Map([[hexKey(enemy.position), enemy.position]]);
    const queue: HexCoord[] = [enemy.position];
    for (let index = 0; index < queue.length; index += 1) {
      const from = requireIndex(queue, index);
      const remaining = left.get(hexKey(from)) ?? 0;
      if (remaining <= 0) continue;
      for (const to of mapNeighbors(map, from)) {
        const key = hexKey(to);
        const cost = map.tiles[key] ? getMovementStepCostFor(params, map, from, to) : 1;
        // A unit with a point left may always take one step, as the movement range allows.
        const after = index === 0 && cost !== Infinity ? Math.max(0, remaining - cost) : remaining - cost;
        if (after < 0 || after <= (left.get(key) ?? -1)) continue;
        left.set(key, after);
        found.set(key, to);
        queue.push(to);
      }
    }
    reaches.set(enemy.id, reach = found);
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
    return [...reachOf(enemy)].flatMap(([key, tile]) => {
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

  const measure = (state: GameState, hex: HexCoord, unit: Unit): Danger => {
    const melee: Array<{ hit: Hit; tiles: HexCoord[] }> = [];
    const landing: Hit[] = [];
    for (const { id, seen } of threats ??= seenThreats(origin, actorId)) {
      const now = state.units[id];
      if (!now) continue;
      const enemy = { ...seen, health: now.health };
      if (!canAttackUnitDomain(enemy, unit)) continue;
      const tiles = strikingTiles(state, enemy, hex, unit);
      const [from] = tiles;
      if (!from) continue;
      const hit = hitOf(state, enemy, from, hex, unit);
      if (getUnitAttackProfile(enemy.type).range > 1) landing.push(hit);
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
    return {
      damage: Math.min(unit.health, total),
      killRisk: landing.length === 1 ? requireIndex(landing, 0).killChance : Math.max(together, ...landing.map(hit => hit.killChance)),
    };
  };

  const fieldFor = (state: GameState): ThreatField => {
    const answers = new Map<string, Danger>();
    const danger = (hex: HexCoord, unit: Unit): Danger => {
      const key = `${unit.id}|${unit.health}|${hexKey(hex)}`;
      let answer = answers.get(key);
      if (!answer) answers.set(key, answer = measure(state, hex, unit));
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
    };
  };

  return {
    at(state) {
      let field = fields.get(state.units);
      if (!field) fields.set(state.units, field = fieldFor(state));
      return field;
    },
  };
}
