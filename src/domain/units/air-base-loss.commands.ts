import { withNotification } from '@/core/notification-log';
import type { AirBaseRef, Unit } from './unit.types';
import type { GameState } from '@/core/types';
import { withUnit } from '@/domain/civs';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { fnv1a32CodePointLead } from '@/kernel/deterministic-hash';
import { requireIndex } from '@/kernel/record-entry';
import { getAirBaseCapacity, getAirBasePosition, getAirBaseRoster, reachableBases } from './air-bases.queries';
import { withNewOwner } from './unit-handover.commands';
import { removeUnits } from './unit-removal.commands';

/**
 * Air bases and what happens to their aircraft when one is lost: rosters, capacity, compatible
 * rebase destinations and `resolveAirBaseLoss`. A leaf below `air-operations-system` (which
 * re-exports all of it) so systems that destroy or remove a city — the raze path, a siege that
 * destroys a city — can resolve its airfield without an import cycle.
 */
export interface AirBaseLossResult {
  state: GameState;
  outcomes: Array<{ aircraftId: string; outcome: 'destroyed' | 'evacuated' | 'captured' }>;
}

export function resolveAirBaseLoss(
  state: GameState,
  base: AirBaseRef,
  cause: { kind: 'captured'; victorId: string } | { kind: 'facility-removed' } | { kind: 'carrier-destroyed' },
): AirBaseLossResult {
  const roster = getAirBaseRoster(state, base);
  if (cause.kind === 'facility-removed') {
    let nextState = state;
    const outcomes: AirBaseLossResult['outcomes'] = [];
    for (const unit of roster) {
      const destination = reachableBases(nextState, unit.id)[0];
      if (destination) {
        const position = getAirBasePosition(nextState, destination)!;
        nextState = withUnit(nextState, { ...requireIndex(nextState.units, unit.id), airBase: destination, position: { ...position } });
        outcomes.push({ aircraftId: unit.id, outcome: 'evacuated' });
      } else {
        const removed = removeAirUnits(nextState, new Set([unit.id]));
        nextState = removed;
        outcomes.push({ aircraftId: unit.id, outcome: 'destroyed' });
      }
    }
    return { state: appendAirBaseLossNotifications(nextState, roster, outcomes), outcomes };
  }
  if (cause.kind === 'captured') {
    let nextState = state;
    const outcomes: AirBaseLossResult['outcomes'] = [];
    for (const unit of roster) {
      const roll = stableAirLossRoll(state, base, unit.id);
      const destination = reachableBases(nextState, unit.id)[0];
      const resolution = roll === 0 && destination
        ? 'evacuated'
        : roll === 0
          ? (stableAirLossRoll(state, base, `${unit.id}:reroll`) % 2 === 0 ? 'destroyed' : 'captured')
          : roll === 1 ? 'destroyed' : 'captured';
      if (resolution === 'evacuated') {
        const position = getAirBasePosition(nextState, destination!)!;
        nextState = withUnit(nextState, { ...requireIndex(nextState.units, unit.id), airBase: destination!, position: { ...position } });
      } else if (resolution === 'destroyed') {
        nextState = removeAirUnits(nextState, new Set([unit.id]));
      } else {
        // #884: a captured aircraft comes up fresh for its new owner; strain is the old owner's tempo.
        const { airStrain: _capturedStrain, ...current } = requireIndex(nextState.units, unit.id);
        const previousOwner = current.owner;
        nextState = {
          ...withUnit(nextState, withNewOwner(nextState, current, cause.victorId)),
          civilizations: Object.fromEntries(Object.entries(nextState.civilizations).map(([civId, civilization]) => [
            civId,
            civId === previousOwner
              ? { ...civilization, units: civilization.units.filter(id => id !== unit.id) }
              : civId === cause.victorId
                ? { ...civilization, units: civilization.units.includes(unit.id) ? civilization.units : [...civilization.units, unit.id] }
                : civilization,
          ])),
        };
      }
      outcomes.push({ aircraftId: unit.id, outcome: resolution });
    }
    // The victor may have no Air Force Command, so the airfield it took can hold fewer than it held before.
    return { state: fitAircraftToBases(appendAirBaseLossNotifications(nextState, roster, outcomes), cause.victorId), outcomes };
  }
  const removedIds = new Set(roster.map(unit => unit.id));
  const removed = removeAirUnits(state, removedIds);
  return {
    state: appendAirBaseLossNotifications(removed, roster, roster.map(unit => ({ aircraftId: unit.id, outcome: 'destroyed' as const }))),
    outcomes: roster.map(unit => ({ aircraftId: unit.id, outcome: 'destroyed' })),
  };
}

const BASE_LOST = {
  evacuated: 'evacuated after its air base was lost.',
  captured: 'was captured when its air base fell.',
  destroyed: 'was destroyed when its air base was lost.',
} as const;

/**
 * An airfield holds one aircraft fewer once its owner's Air Force Command is gone (the project aged out, or its city
 * was lost). Every transition that can lower a civilization's capacity calls this: the surplus moves to other bases
 * within ferry range, and what no base has room for is lost, the least fit first, as when an airfield is removed.
 */
export function fitAircraftToBases(state: GameState, civId: string): GameState {
  let next = state;
  for (const city of Object.values(state.cities).filter(candidate => candidate.owner === civId)) {
    const base: AirBaseRef = { kind: 'city', cityId: city.id };
    const capacity = getAirBaseCapacity(next, base);
    // A captured city's former aircraft are somebody else's until `resolveAirBaseLoss` has settled them.
    const roster = getAirBaseRoster(next, base).filter(unit => unit.owner === civId);
    let surplus = roster.length - capacity;
    if (surplus <= 0) continue;
    const leastFitFirst = roster.sort((left, right) =>
      left.health - right.health
      || UNIT_DEFINITIONS[left.type].strength - UNIT_DEFINITIONS[right.type].strength
      || left.id.localeCompare(right.id));
    const outcomes: AirBaseLossResult['outcomes'] = [];
    for (const unit of leastFitFirst) {
      if (surplus === 0) break;
      const destination = reachableBases(next, unit.id)[0];
      const position = destination && getAirBasePosition(next, destination);
      if (!destination || !position) continue;
      next = withUnit(next, { ...unit, airBase: destination, position: { ...position } });
      outcomes.push({ aircraftId: unit.id, outcome: 'evacuated' });
      surplus -= 1;
    }
    const stranded = leastFitFirst.filter(unit => !outcomes.some(({ aircraftId }) => aircraftId === unit.id)).slice(0, surplus);
    if (stranded.length > 0) next = removeAirUnits(next, new Set(stranded.map(unit => unit.id)));
    for (const unit of stranded) outcomes.push({ aircraftId: unit.id, outcome: 'destroyed' });
    next = appendAirBaseLossNotifications(next, roster, outcomes, {
      evacuated: `moved to another base: ${city.name} now holds ${capacity} aircraft.`,
      destroyed: `was lost: ${city.name} now holds ${capacity} aircraft and no other base had room.`,
      captured: BASE_LOST.captured,
    });
  }
  return next;
}

function appendAirBaseLossNotifications(
  state: GameState,
  roster: Unit[],
  outcomes: AirBaseLossResult['outcomes'],
  wording: Readonly<Record<AirBaseLossResult['outcomes'][number]['outcome'], string>> = BASE_LOST,
): GameState {
  if (outcomes.length === 0) return state;
  let nextState = state;
  for (const outcome of outcomes) {
    const aircraft = roster.find(unit => unit.id === outcome.aircraftId);
    if (!aircraft) continue;
    const name = UNIT_DEFINITIONS[aircraft.type].name;
    const message = `${name} ${wording[outcome.outcome]}`;
    nextState = withNotification(nextState, aircraft.owner, {
      message,
      type: 'warning',
      turn: state.turn,
      target: { kind: 'map', coord: { ...aircraft.position }, label: name },
    }).state;
  }
  return nextState;
}

function stableAirLossRoll(state: GameState, base: AirBaseRef, aircraftId: string): number {
  const baseId = base.kind === 'city' ? base.cityId : base.unitId;
  return fnv1a32CodePointLead(`${state.gameId ?? 'legacy'}:${state.turn}:${baseId}:${aircraftId}`) % 3;
}

function removeAirUnits(state: GameState, removedIds: ReadonlySet<string>): GameState {
  return removeUnits(state, removedIds, { reason: 'destroyed' }).state;
}
