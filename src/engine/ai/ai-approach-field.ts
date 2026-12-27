/**
 * #2308: how far every tile is from where a unit could strike a target, over the ground a civilization knows. One search
 * outward from the target answers for every unit and every tile it might stop on, so a march weighs the turns left and
 * not the straight line.
 *
 * The turns are the movement rules' own: a unit stops beside an enemy, a turn's last movement point is lost on a step
 * that costs two, and any single step can be a whole turn's march. A field that left the stops out saw no gain in the
 * step that brings an army beside its enemy, and so the army never took it.
 */
import type { HexCoord, Unit } from '@/core/types';
import { BinaryHeap } from '@/kernel/binary-heap';
import { hexKey, mapHexesInRange, mapNeighbors } from '@/kernel/hex-utils';
import type { KnownMap } from '@/systems/actor-perception';
import { getUnitAttackProfile } from '@/systems/attack-targeting';
import { isTileDeniedBy } from '@/systems/territorial-access';
import { UNIT_DEFINITIONS } from '@/systems/unit-definitions';
import { getMovementStepCostFor, isEnterableMovementTile, movementStepCostParamsForType } from '@/systems/unit-movement-cost';

/** Movement points a search looks out: a dozen turns on foot. A unit farther off marches by its own plan's route. */
export const APPROACH_REACH = 24;
/** A unit needs movement left to strike, if only what a step along a good road leaves it. */
const TO_STRIKE = 0.5;

/** The ground a land army crosses, as its civilization knows it. */
export interface ApproachGround {
  readonly map: KnownMap;
  readonly owner: string;
  readonly completedTechs: readonly string[];
  /** Tiles no unit of this army may enter: the cities, camps and other structures it knows of. */
  readonly blocked: ReadonlySet<string>;
  /** Owners whose land is closed to its armies. */
  readonly denied: ReadonlySet<string>;
  /** Tiles beside an enemy, where whoever enters must stop. */
  readonly watched: ReadonlySet<string>;
}

/** Who is walking: how far off it strikes, and its movement points a turn. */
export interface Walker {
  readonly range: number;
  readonly points: number;
}

export const walkerOf = ({ type, movementBonus = 0 }: Pick<Unit, 'type' | 'movementBonus'>): Walker =>
  ({ range: getUnitAttackProfile(type).range, points: UNIT_DEFINITIONS[type].movementPoints + movementBonus });

export interface ApproachField {
  readonly points: number;
  /** Movement points until it strikes, from each tile it could start a turn on, with those it cannot use on the way. */
  readonly left: ReadonlyMap<string, number>;
}

/** The field of `target` for one kind of walker. `target` itself is never entered. */
export function approachField(ground: ApproachGround, target: HexCoord, { range, points }: Walker, reach = APPROACH_REACH): ApproachField {
  const { map, blocked, denied, watched } = ground;
  const params = movementStepCostParamsForType(undefined, 'land', { owner: ground.owner, completedTechs: ground.completedTechs });
  const targetKey = hexKey(target);
  const open = (key: string): boolean => {
    const tile = map.tiles[key];
    return tile !== undefined && key !== targetKey && !blocked.has(key) && !isTileDeniedBy(denied, tile)
      && isEnterableMovementTile(params, tile);
  };
  const field = new Map<string, number>();
  const heap = new BinaryHeap<{ hex: HexCoord; key: string; left: number }>((one, other) =>
    one.left - other.left || one.key.localeCompare(other.key));
  for (const hex of mapHexesInRange(map, target, range)) {
    const key = hexKey(hex);
    if (!open(key)) continue;
    field.set(key, TO_STRIKE);
    heap.push({ hex, key, left: TO_STRIKE });
  }
  for (let next = heap.pop(); next !== undefined; next = heap.pop()) {
    const { hex, key, left } = next;
    if (left > (field.get(key) ?? 0)) continue;
    // The way on from here, in whole turns, and what the first of them could still have walked before it came here.
    const turns = points * Math.ceil(left / points);
    const spare = watched.has(key) ? 0 : turns - left;
    for (const from of mapNeighbors(map, hex)) {
      const fromKey = hexKey(from);
      // The step is walked toward the target, so it costs what entering `hex` costs.
      const step = getMovementStepCostFor(params, map, from, hex);
      const total = step <= spare ? left + step : turns + Math.min(step, points);
      if (total > reach || total >= (field.get(fromKey) ?? Infinity) || !open(fromKey)) continue;
      field.set(fromKey, total);
      heap.push({ hex: from, key: fromKey, left: total });
    }
  }
  return { points, left: field };
}

/** Turns until a unit that starts one on `hex` can strike: 0 when it can in that same turn, `Infinity` off the field. */
export function turnsToStrike({ left, points }: ApproachField, hex: HexCoord): number {
  const way = left.get(hexKey(hex));
  return way === undefined ? Infinity : Math.ceil(way / points) - 1;
}
