import type { EventBus } from '@/kernel/event-bus';
import { hasSpyInsideCity } from '@/systems/espionage-infiltration-target';
import { isSpyUnitType } from '@/systems/espionage-system';
import { hexKey, mapDistance } from '@/kernel/hex-utils';
import { requireIndex } from '@/systems/record-entry';
import { executeUnitMove } from '@/systems/unit-movement-system';
import { takeFeasible } from './ai-feasible-shortlist';
import { createOperationalRouting, getKnownOperationalRange, getOperationalRoute } from './ai-operational-routing';
import type { GameState } from './ai-perception';
import type { MajorCivView } from '@/systems/actor-perception';
import { withUnit } from '@/systems/unit-record';
import { requireMajorCiv } from '@/systems/civilization-liveness';

/** Route searches an idle spy may spend finding a city it can walk to. */
const SPY_TARGET_ROUTE_CHECKS = 6;

/** Walks each idle spy one step toward the nearest foreign city it can reach and has no spy inside. */
export function moveIdleSpies(
  state: GameState,
  civId: string,
  knownCities: MajorCivView['knownCities'],
  bus: EventBus,
): GameState {
  let current = state;
  const unitIds = requireMajorCiv(state.civilizations, civId, 'moveIdleSpies').units;
  // #1934: call back a spy a save left exploring from before spies stopped being sent.
  for (const unitId of unitIds) {
    const unit = current.units[unitId];
    if (!unit || !isSpyUnitType(unit.type) || unit.automation?.mode !== 'auto-explore') continue;
    current = withUnit(current, { ...unit, automation: undefined });
  }

  const idleSpies = unitIds.flatMap(id => {
    const unit = current.units[id];
    return unit && isSpyUnitType(unit.type) && !unit.transportId && !unit.hasActed && unit.movementPointsLeft > 0
      ? [unit]
      : [];
  });
  for (const spy of idleSpies) {
    // A city this civ already has a spy inside is no target: a second spy would only idle beside it (#1723).
    const roster = requireIndex(current.espionage ?? {}, civId);
    const candidates = knownCities
      .flatMap(({ id, owner, position, confidence }) =>
        owner !== civId && position !== null && confidence !== 'rumored' && !hasSpyInsideCity(roster, id)
          ? [{ id, position, distance: mapDistance(current.map, spy.position, position) }]
          : [])
      // straight-line: the first only answers "already beside it?"; takeFeasible picks the target
      .sort((a, b) => a.distance - b.distance || a.id.localeCompare(b.id));
    // Spies work on a city from the tile next to it; one already there has arrived.
    if (!candidates[0] || candidates[0].distance <= 1) continue;

    const routing = createOperationalRouting();
    // #1934: the nearest city the spy can walk to. Taking the nearest by straight line and giving up when it had no
    // way there left a spy standing on its shore for good, facing a city across the water.
    const firstStep = (city: (typeof candidates)[number]) =>
      getOperationalRoute(current, spy, city.position, routing)?.[1];
    const [target] = takeFeasible(candidates, {
      want: 1, maxChecks: SPY_TARGET_ROUTE_CHECKS, isFeasible: city => firstStep(city) !== undefined,
    });
    const next = target && firstStep(target);
    if (!next) continue;
    const nextKey = hexKey(next);
    if (!getKnownOperationalRange(current, spy, routing).some(coord => hexKey(coord) === nextKey)) continue;
    const movement = executeUnitMove(current, spy.id, next, { actor: 'ai', civId, bus });
    if (movement.ok) current = movement.state;
  }
  return current;
}
