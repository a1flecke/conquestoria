/**
 * #2309: in a war with another civilization a settler does not go out alone. The soldier that can be there soonest goes
 * ahead to the site the settler is bound for and waits on it: with a soldier there the site is safe to settle
 * (`isFoundingSiteExposed`), and the new city has its guard from the first day.
 *
 * Nothing is stored. A soldier that stands on such a site is its escort, and so is the one that sets off this turn, and
 * the army leaves both where they are. A soldier alone in a city that has not grown yet stays there too.
 */
import type { GameState, HexCoord, Unit } from '@/core/types';
import type { EventBus } from '@/kernel/event-bus';
import { hexKey, mapDistance } from '@/kernel/hex-utils';
import { majorCivWarOpponentIds } from '@/kernel/owner-kind';
import { getOwnedCities } from '@/systems/city-ownership';
import { getMajorCiv } from '@/systems/civilization-liveness';
import { entryOf } from '@/systems/record-entry';
import { UNIT_DEFINITIONS } from '@/systems/unit-definitions';
import { executeUnitMove } from '@/systems/unit-movement-system';
import { hasAICombatRole } from '@/systems/unit-strategic-roles';
import { isStruckBy, knownWarStrikers } from './ai-founding-safety';
import { createOperationalRouting, getKnownMoves } from './ai-operational-routing';
import { buildKnownPathMap } from './ai-path-knowledge';
import type { PreparedMajorCivPlan } from './ai-prepared-turn';
import { knownRoute } from './ai-standing-journeys';

/** An escort comes from no farther than this many turns' walk: the front keeps its soldiers. */
const ESCORT_TURNS = 3;
/** The route searches spent on one site. */
const ROUTE_CHECKS = 4;
/** A soldier hurt worse than this rests instead. */
const FIT_HEALTH = 60;

/** The sites the civilization's settlers are on their way to. */
function settlersBoundFor(state: GameState, civId: string, prepared: PreparedMajorCivPlan): HexCoord[] {
  const isSettler = (id: string) => {
    const unit = entryOf(state.units, id);
    return unit?.type === 'settler' && unit.owner === civId && !unit.transportId;
  };
  const planned = [prepared.portfolio.primaryPlan, ...(prepared.portfolio.secondaryPlans ?? [])].flatMap(plan =>
    plan?.objective === 'expand' && 'anchor' in plan.target
      && (prepared.assignments.assignmentsByPlanId[plan.id] ?? plan.assignedUnitIds).some(isSettler) ? [plan.target.anchor] : []);
  const walking = (getMajorCiv(state.civilizations, civId)?.units ?? []).some(id =>
    isSettler(id) && entryOf(state.units, id)?.automation?.mode === 'journey');
  const sites = [...planned, ...(walking && prepared.settlementSite ? [prepared.settlementSite.anchor] : [])];
  return [...new Map(sites.map(site => [hexKey(site), site])).values()];
}

export function escortSettlers(
  state: GameState,
  civId: string,
  prepared: PreparedMajorCivPlan,
  held: ReadonlySet<string>,
  bus: EventBus,
): { state: GameState; escortIds: ReadonlySet<string> } {
  const escortIds = new Set<string>();
  const civ = getMajorCiv(state.civilizations, civId);
  if (!civ || majorCivWarOpponentIds(civ.diplomacy.atWarWith).length === 0) return { state, escortIds };
  const soldiers = civ.units.flatMap(id => entryOf(state.units, id) ?? []).filter(unit =>
    !unit.transportId && (UNIT_DEFINITIONS[unit.type].domain ?? 'land') === 'land' && hasAICombatRole(unit.type));
  const standing = new Map<string, number>();
  for (const { position } of soldiers) standing.set(hexKey(position), (standing.get(hexKey(position)) ?? 0) + 1);
  // The city it settled is a village still: its escort is its guard, unless there is an enemy near for it to fight.
  const owned = getOwnedCities(state, civId);
  const strikers = knownWarStrikers(state, civId);
  for (const village of owned.length > 1 ? owned.filter(city => city.population <= 1) : []) {
    const [guard, ...others] = soldiers.filter(unit => hexKey(unit.position) === hexKey(village.position));
    if (guard && others.length === 0 && !isStruckBy(state, strikers, village.position)) escortIds.add(guard.id);
  }
  const sites = settlersBoundFor(state, civId, prepared);
  if (sites.length === 0) return { state, escortIds };
  const cities = new Set(owned.map(city => hexKey(city.position)));
  const isFree = (unit: Unit): boolean => !held.has(unit.id) && !escortIds.has(unit.id) && !unit.hasActed
    && unit.movementPointsLeft > 0 && unit.health >= FIT_HEALTH
    // The last soldier in a city stays there.
    && !(cities.has(hexKey(unit.position)) && standing.get(hexKey(unit.position)) === 1);

  const knownMap = buildKnownPathMap(state, civId);
  const routing = createOperationalRouting();
  let next = state;
  for (const site of sites) {
    const there = soldiers.find(unit => hexKey(unit.position) === hexKey(site));
    if (there) {
      escortIds.add(there.id);
      continue;
    }
    const turnsFor = (unit: Unit, steps: number) => steps / Math.max(1, UNIT_DEFINITIONS[unit.type].movementPoints);
    const near = soldiers
      .map(unit => ({ unit, turns: turnsFor(unit, mapDistance(state.map, unit.position, site)) }))
      .filter(({ unit, turns }) => turns <= ESCORT_TURNS && isFree(unit))
      // straight-line: only the order in which routes are looked up; the walk itself decides
      .sort((left, right) => left.turns - right.turns || left.unit.id.localeCompare(right.unit.id));
    let checks = ROUTE_CHECKS;
    for (const { unit } of near) {
      if (checks <= 0) break;
      checks -= 1;
      const route = knownRoute(next, civId, unit.id, site, knownMap);
      if (!route || turnsFor(unit, route.length - 1) > ESCORT_TURNS + 1) continue;
      const open = new Set(getKnownMoves(next, unit, routing).reachable.map(hexKey));
      const stop = route.filter(hex => open.has(hexKey(hex))).at(-1);
      const move = stop && executeUnitMove(next, unit.id, stop, { actor: 'ai', civId, bus });
      if (!move || !move.ok) continue;
      next = move.state;
      escortIds.add(unit.id);
      break;
    }
  }
  return { state: next, escortIds };
}
