/**
 * #2308: what the aircraft do for the army. Scouts fly first, so that the decisions of the same turn see what is there,
 * as a player's do. Strike wings with nothing in reach move to a base, or sail with their carrier, from where they
 * cover the next fight. The strikes themselves are blows of a kill chain (`ai-kill-chain.ts`).
 */
import type { GameState, HexCoord, Unit } from '@/core/types';
import { hexKey, mapDistance, mapHexesInRange } from '@/kernel/hex-utils';
import { getAirBasePosition, getLegalRebaseDestinations } from '@/systems/air-base-loss';
import { getLegalAirMissionTargets } from '@/systems/air-operations-system';
import { getAirMissionDenial, getAirReadinessStatus } from '@/systems/air-readiness';
import { getVisibility } from '@/domain/visibility';
import { updateAndRefreshVisibility } from '@/systems/civ-vision-refresh';
import { entryOf } from '@/kernel/record-entry';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { observedInterceptThreat } from './ai-air-cover';
import type { BattleContext } from './ai-assault';
import type { TurnUnderway } from './ai-coordinated-turn';
import { sailingSteps } from './ai-known-sea';
import { getKnownMoves, getKnownPathMap } from './ai-operational-routing';
import { exposureAt } from './ai-tactics-ranking';
import { PTE } from './ai-value-model';
import { because, sumOf, type AITerms } from './ai-decision-why';

type Mission = 'recon' | 'patrol' | 'strike';

const operationOf = (unit: Unit) => UNIT_DEFINITIONS[unit.type].airOperation;

/** The civilization's aircraft that fly `mission` and have not flown this turn, but for those in `held`. */
function aircraftFor(state: GameState, civId: string, held: ReadonlySet<string>, mission: Mission): Unit[] {
  return (state.civilizations[civId]?.units ?? []).flatMap(id => {
    const unit = entryOf(state.units, id);
    return unit?.airBase && !unit.hasActed && !held.has(id) && operationOf(unit)?.missions.includes(mission) ? [unit] : [];
  });
}

/** Whether an enemy bomber in view is this fighter's to guard against. */
function standsGuard(state: GameState, unit: Unit): boolean {
  const operation = operationOf(unit);
  return operation !== undefined && operation.missions.includes('intercept')
    && observedInterceptThreat({ state, actorId: unit.owner }, unit.position, operation.operationalRange) === 'strike-aircraft';
}

/** The aircraft that may open an attack this turn. */
export function strikeWings(state: GameState, civId: string, held: ReadonlySet<string>): Unit[] {
  return aircraftFor(state, civId, held, 'strike').filter(unit => !getAirMissionDenial(state, unit.id, 'strike') && !standsGuard(state, unit));
}

/**
 * Looks from the air before anybody decides: over the nearest of `targets` that is out of view, and over the nearest
 * convoy in `waters` that no patrol covers yet, which also finds the submarines near it.
 */
export function lookAhead(
  turn: TurnUnderway, civId: string, held: ReadonlySet<string>,
  { targets, waters }: { targets: readonly HexCoord[]; waters: readonly HexCoord[] },
): void {
  const outOfView = (hex: HexCoord): boolean => getVisibility(turn.state.civilizations[civId]?.visibility, hex) !== 'visible';
  const unpatrolled = (hex: HexCoord): boolean => !(turn.state.patrolReveals ?? []).some(({ ownerCivId, center, range, expiresAtTurn }) =>
    ownerCivId === civId && expiresAtTurn >= turn.state.turn && mapDistance(turn.state.map, center, hex) <= range);
  const fly = (mission: 'recon' | 'patrol', places: readonly HexCoord[], unknown: (hex: HexCoord) => boolean): void => {
    if (places.length === 0) return;
    for (const unit of aircraftFor(turn.state, civId, held, mission)) {
      if (getAirReadinessStatus(unit) !== 'ready') continue;
      const inReach = new Set(getLegalAirMissionTargets(turn.state, unit.id, mission).map(hexKey));
      const from = (hex: HexCoord): number => mapDistance(turn.state.map, unit.position, hex);
      const place = places.filter(hex => inReach.has(hexKey(hex)) && unknown(hex))
        // straight-line: an aircraft flies over whatever lies between
        .sort((left, right) => from(left) - from(right) || hexKey(left).localeCompare(hexKey(right)))
        .at(0);
      const flown = place && turn.order(mission === 'recon'
        ? { kind: 'air-recon', unitId: unit.id, target: { ...place } }
        : { kind: 'patrol', unitId: unit.id, center: { ...place } },
      because(mission === 'recon' ? { 'a look at the target': PTE.recon } : { 'the sea watched': PTE.patrol }));
      if (flown) turn.advance(updateAndRefreshVisibility(turn.state, civId));
    }
  };
  fly('recon', targets, outOfView);
  fly('patrol', waters, unpatrolled);
}

/**
 * Moves the strike wings that cannot reach any of `goals`, the places the army is going for: a carrier to water from
 * where its aircraft can, the others to the base in ferry range that is nearest to one.
 */
export function baseForward(
  contextFor: (state: GameState) => BattleContext, turn: TurnUnderway, civId: string,
  held: ReadonlySet<string>, goals: readonly HexCoord[],
): void {
  if (goals.length === 0) return;
  const { map } = turn.state;
  // straight-line: an aircraft flies over whatever lies between
  const away = (hex: HexCoord): number => Math.min(...goals.map(goal => mapDistance(map, hex, goal)));
  const rangeOf = (unit: Unit): number => operationOf(unit)?.operationalRange ?? 0;
  const idle = (): Unit[] => aircraftFor(turn.state, civId, held, 'strike').filter(unit => !turn.unitIds.has(unit.id) && away(unit.position) > rangeOf(unit));

  for (const id of [...new Set(idle().flatMap(unit => (unit.airBase?.kind === 'carrier' ? [unit.airBase.unitId] : [])))].sort()) {
    const carrier = entryOf(turn.state.units, id);
    if (!carrier || !Number.isFinite(carrier.health) || carrier.health <= 0 || held.has(id) || turn.unitIds.has(id) || carrier.hasActed || carrier.movementPointsLeft <= 0) continue;
    const context = contextFor(turn.state);
    const known = getKnownPathMap(turn.state, civId, context.routing);
    const ranges = idle().filter(unit => unit.airBase?.kind === 'carrier' && unit.airBase.unitId === id).map(rangeOf);
    if (ranges.length === 0) continue;
    const range = Math.min(...ranges);
    const sea = sailingSteps(known, carrier.type, [carrier.position]);
    const stations = goals.flatMap(goal => mapHexesInRange(map, goal, range)).filter(hex => sea.has(hexKey(hex)));
    const steps = sailingSteps(known, carrier.type, stations);
    const termsAt = (hex: HexCoord): AITerms => ({
      'turns from where its aircraft reach': -PTE.advance * (steps.get(hexKey(hex)) ?? Infinity) / UNIT_DEFINITIONS[carrier.type].movementPoints,
      'danger there': -exposureAt(context, carrier, hex),
      'the move itself': hexKey(hex) === hexKey(carrier.position) ? 0 : -PTE.stir,
    });
    const best = [carrier.position, ...getKnownMoves(turn.state, carrier, context.routing).reachable]
      .map(hex => ({ hex, worth: sumOf(termsAt(hex)) }))
      .filter(tile => Number.isFinite(tile.worth))
      .sort((left, right) => right.worth - left.worth || hexKey(left.hex).localeCompare(hexKey(right.hex)))
      .at(0);
    if (!best) continue;
    turn.claim(id);
    if (hexKey(best.hex) !== hexKey(carrier.position)) {
      turn.order({ kind: 'move', unitId: id, destination: best.hex }, because(termsAt(best.hex)));
    }
  }

  for (const unit of idle()) {
    if (standsGuard(turn.state, unit)) continue;
    const nearest = getLegalRebaseDestinations(turn.state, unit.id)
      .flatMap(base => {
        const position = getAirBasePosition(turn.state, base);
        return position && away(position) <= rangeOf(unit) ? [{ base, away: away(position) }] : [];
      })
      .sort((left, right) => left.away - right.away)
      .at(0);
    if (nearest) turn.order({ kind: 'air-rebase', unitId: unit.id, base: nearest.base }, because({ 'a base that reaches the front': PTE.advance }));
  }
}
