/**
 * #2312: what one barbarian unit does with its turn: how far it marches, when it holds back, what it raids on the way
 * and what a raider with no camp does. Which plan a camp follows is `barbarian-system.ts`.
 */
import type { GameMap, GameState, HexCoord, HexTile, Unit } from '@/core/types';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { isOnAnotherLandmass } from '@/domain/world';
import { hexKey, mapDistance, mapHexesInRange } from '@/kernel/hex-utils';
import { createStableIdentityRng } from '@/kernel/simulation-rng';
import { routeNpcUnitFullTurn, type NpcWorldSenses } from './npc-tactics-shared';
import { canPillageTile } from './pillage-system';

/** A raider swaps blows it gets a little the worse of. */
export const BARBARIAN_MIN_TRADE = 0.75;
/** A camp with this many raiders ready keeps one at home while the rest raid. */
const GUARD_SPLIT_SIZE = 3;
/** A predator weighs the soldiers this close against the friends this close. */
const STACK_RADIUS = 2;
const STRONG_STACK_RATIO = 1.5;
/** How long a raider with no camp and nothing in sight keeps to one heading. */
const ROAM_EPOCH_TURNS = 5;

export interface BarbarianField {
  readonly state: GameState;
  readonly senses: NpcWorldSenses;
  /** Units standing on each tile, kept up as marches are planned so two raiders never make for one tile. */
  readonly occupied: Map<string, number>;
  /** Tiles canonical movement would refuse a barbarian (#994). */
  readonly blocked: ReadonlySet<string>;
}

export function isPassableBarbarianTile(map: GameMap, coord: HexCoord): boolean {
  const terrain = map.tiles[hexKey(coord)]?.terrain;
  return Boolean(terrain && terrain !== 'ocean' && terrain !== 'coast' && terrain !== 'mountain');
}

const fightingWeight = (unit: Unit): number => UNIT_DEFINITIONS[unit.type].strength * unit.health / 100;

/** Whether the soldiers around `unit` are far stronger than the raiders around it. */
export function isOutmatched(map: GameMap, unit: Unit, foes: readonly Unit[], friends: readonly Unit[]): boolean {
  const near = (units: readonly Unit[]) => units
    .filter(other => mapDistance(map, unit.position, other.position) <= STACK_RADIUS)
    .reduce((sum, other) => sum + fightingWeight(other), 0);
  return near(foes) > STRONG_STACK_RATIO * near(friends);
}

/** The raider that stays by the camp while the others go out, when the camp can spare one. */
export function pickRaidGuard(map: GameMap, camp: HexCoord, raiders: readonly Unit[]): Unit | undefined {
  if (raiders.length < GUARD_SPLIT_SIZE) return undefined;
  // straight-line: which raider is already closest to home
  return [...raiders].sort((a, b) =>
    mapDistance(map, a.position, camp) - mapDistance(map, b.position, camp) || a.id.localeCompare(b.id))[0];
}

/**
 * The tiles of one turn's march towards `goal`, as far as the unit's movement carries it. With a `standOff` above one the unit halts
 * as soon as the goal is that near, so a shooter stays behind the line that closes.
 */
export function marchStep(field: BarbarianField, unit: Unit, goal: HexCoord, standOff = 0): HexCoord[] | null {
  const { map } = field.state;
  if (standOff > 1 && mapDistance(map, unit.position, goal) <= standOff) return null;
  const selfKey = hexKey(unit.position);
  const route = routeNpcUnitFullTurn(map, unit, goal, {
    canEnter: coord => {
      const key = hexKey(coord);
      return isPassableBarbarianTile(map, coord) && !field.blocked.has(key)
        && (field.occupied.get(key) ?? 0) <= (key === selfKey ? 1 : 0);
    },
    stopsOn: field.senses.zoneOfControlKeys(unit),
  });
  if (!route) return null;
  const halt = standOff > 1 ? route.path.findIndex(coord => mapDistance(map, coord, goal) <= standOff) : -1;
  const path = halt < 0 ? route.path : route.path.slice(0, halt + 1);
  const step = path.at(-1) ?? route.destination;
  const key = hexKey(step);
  field.occupied.set(selfKey, (field.occupied.get(selfKey) ?? 1) - 1);
  field.occupied.set(key, (field.occupied.get(key) ?? 0) + 1);
  return path;
}

/** Something to wreck here, on unclaimed land or land of someone the raider may turn on. */
function isRaidable(tile: HexTile | undefined, mayRaid: (ownerId: string) => boolean): boolean {
  return canPillageTile(tile, 'barbarian') && (!tile?.owner || mayRaid(tile.owner));
}

/** Whether the unit stands on something it may wreck. */
export function canRaidTileUnder(
  field: BarbarianField,
  unit: Unit,
  mayRaid: (ownerId: string) => boolean,
): boolean {
  return isRaidable(field.state.map.tiles[hexKey(unit.position)], mayRaid);
}

/**
 * Where a raider that belongs to no camp, with nothing in sight, is heading: one tile of its landmass, the same for a
 * few turns so it does not pace.
 */
export function roamingGoal(field: BarbarianField, unit: Unit): HexCoord | undefined {
  const { map } = field.state;
  const open = Object.keys(map.tiles).sort()
    .flatMap(key => {
      const tile = map.tiles[key];
      return tile && isPassableBarbarianTile(map, tile.coord) && !isOnAnotherLandmass(map, unit.position, tile.coord)
        ? [tile.coord]
        : [];
    });
  const safeTurn = Number.isFinite(field.state.turn) ? Math.max(0, field.state.turn) : 0;
  const roll = createStableIdentityRng(field.state, {
    domain: 'barbarian-roam', actorId: unit.id, ordinal: Math.floor(safeTurn / ROAM_EPOCH_TURNS),
  })();
  return open[Math.floor(roll * open.length)];
}

/**
 * What a raider with no camp goes for, nearest first: a sensed unit, a city, then a worked tile. Each must be on its
 * own landmass and belong to someone it may turn on.
 */
export function roamerQuarry(
  field: BarbarianField,
  unit: Unit,
  sensed: readonly Unit[],
  radius: number,
  mayRaid: (ownerId: string) => boolean,
): HexCoord | undefined {
  const { map, cities } = field.state;
  const reachable = (coord: HexCoord) => !isOnAnotherLandmass(map, unit.position, coord);
  const nearest = (coords: readonly HexCoord[]) => coords
    .filter(reachable)
    // straight-line: among prey already filtered to this landmass
    .sort((a, b) => mapDistance(map, unit.position, a) - mapDistance(map, unit.position, b)
      || hexKey(a).localeCompare(hexKey(b)))[0];
  return nearest(sensed.filter(foe => mayRaid(foe.owner)).map(foe => foe.position))
    ?? nearest(Object.values(cities)
      .filter(city => mayRaid(city.owner) && mapDistance(map, unit.position, city.position) <= radius)
      .map(city => city.position))
    ?? nearest(mapHexesInRange(map, unit.position, radius)
      .filter(coord => isRaidable(map.tiles[hexKey(coord)], mayRaid)));
}
