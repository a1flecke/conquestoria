import type { GameState, HexCoord } from '@/core/types';
import { EventBus } from '@/core/event-bus';
import { UNIT_DEFINITIONS } from '@/systems/unit-definitions';
import { findPath } from '@/systems/unit-pathfinding';
import { applyAutoExploreOrder } from '@/systems/auto-explore-system';
import { computeAdministrativeExploreLeash } from '@/ai/ai-exploration';
import { hexKey } from '@/systems/hex-utils';
import { executeUnitMove } from '@/systems/unit-movement-system';
import { resolveUnitCityBombardment } from '@/systems/city-bombardment-system';
import { resolveCityInteraction } from '@/systems/city-interaction';
import { getDeniedTerritoryOwners } from '@/systems/territorial-access';
import { getBlockingMapEntityKeys } from '@/systems/unit-movement-legality';
import type { CivTurn } from './types';

/** Refusals fresh movement next turn clears; anything else in the way of the first step ends a journey. */
const JOURNEY_WAITS_FOR_MOVEMENT: ReadonlySet<string> = new Set(['insufficient-movement', 'already-acted']);

/**
 * #974 Hold Siege: one turn's worth of a standing bombardment order.
 *
 * Re-resolves legality every turn through the same resolver the player's own tap uses, so a
 * standing order can never do something a manual click could not. Clears itself and tells
 * the player why the moment bombarding stops being possible -- an automation that silently
 * stops is worse than no automation.
 */
export function applyHoldSiegeOrder(
  state: GameState,
  unitId: string,
  cityId: string,
  bus: EventBus,
): GameState {
  let nextState = state;
  const clear = (reason: string) => {
    const current = nextState.units[unitId];
    if (current) {
      nextState = {
        ...nextState,
        units: { ...nextState.units, [unitId]: { ...current, automation: undefined } },
      };
    }
    bus.emit('unit:hold-siege-ended', { unitId, cityId, reason });
  };

  const unit = nextState.units[unitId];
  const city = nextState.cities[cityId];
  if (!unit) return nextState;
  if (!city) {
    clear('The city is gone.');
    return nextState;
  }
  if (city.owner === unit.owner) {
    clear(`${city.name} is yours now.`);
    return nextState;
  }

  const bombard = resolveCityInteraction(nextState, unit, city).available
    .find(action => action.kind === 'bombard');
  if (!bombard) {
    const denial = resolveCityInteraction(nextState, unit, city).denied
      .find(entry => entry.kind === 'bombard');
    clear(denial?.reason ?? `Your unit can no longer bombard ${city.name}.`);
    return nextState;
  }

  const result = resolveUnitCityBombardment(nextState, { attackerUnitId: unitId, cityId, source: 'player' });
  if (!result.ok) {
    clear(`Your unit can no longer bombard ${city.name}.`);
    return nextState;
  }

  nextState = result.state;
  if (result.cityEvent) bus.emit('city:bombarded', result.cityEvent);
  if (result.batteryEvent) bus.emit('city:coastal-battery-fired', result.batteryEvent);

  // Taking return fire ends the order: a standing order must not quietly grind a unit to
  // death while the player is looking elsewhere.
  if (result.counterFireDamage > 0 && nextState.units[unitId]) {
    clear(`Your unit is under fire at ${city.name}.`);
  }
  return nextState;
}

/**
 * Runs each unit's standing automation order: auto-explore, hold-siege, or a step of a journey.
 */
export function applyStandingOrders(state: GameState, turn: CivTurn, completedTechs: string[], bus: EventBus): GameState {
  let newState = state;
  const { civId, civ } = turn;

  for (const unitId of civ.units) {
    const unit = newState.units[unitId];
    if (unit?.automation?.mode === 'auto-explore') {
      const explored = applyAutoExploreOrder(newState, unitId, { bus, leash: computeAdministrativeExploreLeash(newState, unitId) ?? undefined });
      if (explored?.ok) newState = explored.state;
    } else if (unit?.automation?.mode === 'hold-siege') {
      newState = applyHoldSiegeOrder(newState, unitId, unit.automation.cityId, bus);
    } else if (unit?.automation?.mode === 'journey') {
      newState = advanceJourney(newState, unitId, unit.automation.destination, civId, completedTechs, bus);
    }
  }
  return newState;
}

/** A journey re-plans around this many tiles another unit turns out to hold before it gives up for the turn. */
const JOURNEY_REPLANS = 3;

/**
 * Walks a unit's journey for the turn, as a player moving it by hand would: one step a turn left a scout crossing the
 * map at a third of its speed and a settler at half (#1866). Each step is its own validated move, so a step the unit
 * cannot afford or a Zone of Control stop ends the turn's walk where it is.
 *
 * #1934: the path avoids the tiles the unit may never enter (a foreign city, a camp), and re-plans around a tile another
 * unit holds; a path through either was refused at that step every turn and never cleared. A journey whose first step
 * is refused for anything but this turn's movement or another unit in the way is ended and reported, not left to repeat
 * forever; a unit boxed in by other units keeps its order, since they move.
 */
function advanceJourney(
  state: GameState,
  unitId: string,
  destination: HexCoord,
  civId: string,
  completedTechs: string[],
  bus: EventBus,
): GameState {
  let newState = state;
  const start = newState.units[unitId]!;
  const domain = UNIT_DEFINITIONS[start.type]?.domain ?? 'land';
  const blocked = getBlockingMapEntityKeys(newState, start);
  const deniedOwnerIds = getDeniedTerritoryOwners(newState, start);
  const block = () => {
    const blockedUnit = newState.units[unitId];
    if (!blockedUnit) return newState;
    bus.emit('unit:journey-blocked', { unitId, position: { ...blockedUnit.position } });
    return { ...newState, units: { ...newState.units, [unitId]: { ...blockedUnit, automation: undefined } } };
  };
  for (let replans = 0; replans <= JOURNEY_REPLANS; replans += 1) {
    const walker = newState.units[unitId];
    if (!walker) return newState;
    const path = findPath(walker.position, destination, newState.map, domain, {
      unit: walker,
      completedTechs,
      deniedOwnerIds,
      blockedHexKeys: blocked,
    });
    if (!path || path.length < 2) return hexKey(walker.position) === hexKey(start.position) ? block() : newState;
    for (const step of path.slice(1)) {
      const mover = newState.units[unitId];
      if (!mover || mover.movementPointsLeft <= 0) return newState;
      const movement = executeUnitMove(newState, unitId, step, { actor: 'automation', civId, bus });
      if (!movement.ok) {
        if (movement.reason === 'occupied' && hexKey(step) !== hexKey(destination)) {
          blocked.add(hexKey(step));
          break;
        }
        const stuckAtStart = hexKey(mover.position) === hexKey(start.position);
        return stuckAtStart && !JOURNEY_WAITS_FOR_MOVEMENT.has(movement.reason) ? block() : newState;
      }
      newState = movement.state;
      if (hexKey(step) === hexKey(destination)) {
        const arrived = newState.units[unitId];
        return arrived ? { ...newState, units: { ...newState.units, [unitId]: { ...arrived, automation: undefined } } } : newState;
      }
    }
  }
  // Boxed in by other units on every side it tried: they move, so the order waits for next turn.
  return newState;
}
