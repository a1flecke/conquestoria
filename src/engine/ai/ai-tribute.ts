/**
 * The AI's tribute-demand candidate (#1334). It asks exactly the question a human is asked: the shared legality
 * resolver `getTributeDemandEligibility`, fed this civ's own already-built perception as its intel (so no visibility
 * is rebuilt per target). There is no AI-only strength shortcut, no difficulty input and no personality gate: a demand
 * is legal or it is not, and the pending/active/cooldown rules cap it at one demand per pair per ten rounds.
 *
 * A target that refused or ignored this civ's last demand is not asked again while that grievance stands (#1934): the
 * refusal is the warning before a distant war (`refused-tribute`), and a fresh demand would reopen it as a question.
 *
 * At most one demand is chosen per civ per round: the target the civ believes it outmatches the most (ratio of its own
 * strength to the target's upper uncertainty bound), ties broken by civ id for determinism.
 */
import type { GameState, HexCoord } from '@/core/types';
import { getTributeDemandEligibility, getTributeDemandStanding, getTributeStrengthDenial } from '@/systems/diplomacy-tribute';
import { estimatePerceivedCivStrength, type ViewerMilitaryIntel } from '@/systems/diplomatic-strength';
import { classifyOwner } from '@/kernel/owner-kind';
import { isAtWar } from '@/systems/diplomacy-queries';
import { resolveCivilizationEra } from '@/systems/tech-definitions';
import { hexKey, mapDistance, mapHexesInRange } from '@/kernel/hex-utils';
import { getMovementCost } from '@/systems/unit-movement-cost';
import { findPath } from '@/systems/unit-pathfinding';
import { tilesReachingByLand } from './ai-amphibious-routing';
import { takeFeasible } from './ai-feasible-shortlist';
import type { KnownMap, MajorCivView } from '@/systems/actor-perception';
import { entryOf } from '@/kernel/record-entry';
import { requireMajorCiv } from '@/systems/civilization-liveness';

export function chooseTributeDemandTarget(
  state: GameState,
  civId: string,
  intel: ViewerMilitaryIntel & { knownCivIds: readonly string[] },
  excludedTargets: ReadonlySet<string> = new Set(),
): string | null {
  const civ = state.civilizations[civId];
  if (!civ) return null;
  const era = resolveCivilizationEra(civ.techState.completed);
  const own = estimatePerceivedCivStrength(intel, civId, era).midpoint;
  let best: { id: string; ratio: number } | null = null;
  for (const targetId of [...intel.knownCivIds].sort()) {
    if (excludedTargets.has(targetId)) continue;
    if (getTributeDemandStanding(state, civId, targetId) === 'spurned') continue;
    if (!getTributeDemandEligibility(state, civId, targetId, { intel }).ok) continue;
    const theirs = estimatePerceivedCivStrength(intel, targetId, era).uncertaintyUpper;
    const ratio = theirs > 0 ? own / theirs : Number.POSITIVE_INFINITY;
    if (!best || ratio > best.ratio) best = { id: targetId, ratio };
  }
  return best?.id ?? null;
}

/*
 * #1934: a war the civ wants, but cannot yet warn about, starts with a look. The ladder's first rung is a tribute demand
 * (`getTributeDemandStanding`), and a demand is credible only against an army the demander has observed: in
 * lh-standard-large the AIs that wanted war on the player had seen its city but never one of its units, so they could
 * never ask, and so never fight. This picks where a scout should stand to see that army: a tile beside the nearest known
 * city of such a rival, or failing that the known land nearest it, that a scout can walk to over land the civ knows
 * without entering another civ's known city. Judged only from the civ's own fog-bounded knowledge.
 */
/** A scout this close to the city sees it and whatever stands in it. */
export const WAR_SCOUT_SIGHT_RANGE = 2;
/** Known land beyond sight of the city is tried nearest first, this many tiles at most (each costs a path search). */
/** Route searches spent finding a spot to send a scout to, over land already known to join it to the scout. */
const SCOUT_ROUTE_CHECKS = 6;

export interface WarScoutTarget {
  targetCivId: string;
  cityPosition: HexCoord;
  destination: HexCoord;
}

/**
 * `scoutPositions` are where the civ's free scouts stand; with none (a scout is still to be trained) its own cities
 * stand in for them.
 */
export function chooseWarScoutTarget(
  state: GameState,
  civId: string,
  perception: MajorCivView,
  knownMap: KnownMap,
  warTargetIds: ReadonlySet<string>,
  scoutPositions: readonly HexCoord[],
): WarScoutTarget | null {
  const origins = perception.ownCities.map(city => city.position);
  if (origins.length === 0) return null;
  const starts = scoutPositions.length > 0 ? scoutPositions : origins;
  const nearestOrigin = (coord: HexCoord) =>
    // straight-line: a ranking measure of closeness to our origins
    Math.min(...origins.map(origin => mapDistance(state.map, origin, coord)));
  const foreignCityKeys = new Set(perception.knownCities.flatMap(city => city.position ? [hexKey(city.position)] : []));
  const cityKeys = new Set([...foreignCityKeys, ...origins.map(hexKey)]);
  const standable = (coord: HexCoord) => {
    const key = hexKey(coord);
    const tile = entryOf(knownMap.tiles, key);
    return tile !== undefined && !cityKeys.has(key) && Number.isFinite(getMovementCost(tile.terrain));
  };
  const reachable = (destination: HexCoord) => starts.some(start =>
    hexKey(start) === hexKey(destination)
    || findPath(start, destination, knownMap, 'land', { blockedHexKeys: foreignCityKeys }) !== null);
  // #1922: land a scout could walk to over land its owner knows, joined to some start. Testing it before the route
  // searches keeps the bound on those searches from being spent on land fog cuts off from every scout.
  let walkable: Set<string> | null = null;
  const canWalkTo = (coord: HexCoord): boolean => {
    if (!walkable) {
      const reached = new Set<string>();
      for (const start of starts) {
        if (reached.has(hexKey(start))) continue;
        for (const key of tilesReachingByLand(knownMap, start)) reached.add(key);
      }
      walkable = reached;
    }
    return walkable.has(hexKey(coord));
  };
  const civ = requireMajorCiv(state.civilizations, civId, 'chooseWarScoutTarget');
  const era = resolveCivilizationEra(civ.techState.completed);
  const own = estimatePerceivedCivStrength(perception, civId, era);
  // #2309 (#2210): the rivals this civ wants to fight first, then every other one it has met and at peace with it whose
  // army it knows nothing of. Without that look an army could stand across the border and count as no army at all.
  const others = perception.knownCivIds.filter(id => classifyOwner(id) === 'major' && !warTargetIds.has(id)
    && !isAtWar(civ.diplomacy, id) && !estimatePerceivedCivStrength(perception, id, era).hasUsableObservation);
  for (const targetCivId of [...[...warTargetIds].sort(), ...others.sort()]) {
    if (getTributeDemandStanding(state, civId, targetCivId) === 'spurned') continue;
    const eligibility = getTributeDemandEligibility(state, civId, targetCivId, { intel: perception });
    // #2210: before the era a demand needs, the army still has to be seen: an early war on an overmatched rival is
    // judged by the same margin. `too-early` is answered before the army is looked at, so it is asked here.
    const unseen = !warTargetIds.has(targetCivId) || !eligibility.ok && (eligibility.reason === 'unknown-military' || (eligibility.reason === 'too-early'
      && getTributeStrengthDenial(own, estimatePerceivedCivStrength(perception, targetCivId, era)) === 'unknown-military'));
    if (!unseen) continue;
    // #1922: every city of the rival the civ can place, nearest first. Only the nearest used to be tried, so a rival whose
    // nearest city lay beyond any land the civ knew was passed over though another of its cities was within reach.
    const cities = perception.knownCities
      .filter((known): known is typeof known & { position: HexCoord } => known.owner === targetCivId && known.position !== null)
      .sort((left, right) => nearestOrigin(left.position) - nearestOrigin(right.position)
        || hexKey(left.position).localeCompare(hexKey(right.position)));
    for (const city of cities) {
      // straight-line: ranks tiles already filtered to ones the unit can walk to
      const byCloseness = (coords: HexCoord[]) => coords.sort((left, right) =>
        mapDistance(state.map, left, city.position) - mapDistance(state.map, right, city.position)
        || nearestOrigin(left) - nearestOrigin(right)
        || hexKey(left).localeCompare(hexKey(right)));
      // Beside the city if the civ knows land there that a scout can reach; otherwise the known land nearest it on the
      // city's own landmass, from where the scout sees more and is sent closer the next round.
      const landmass = entryOf(knownMap.tiles, hexKey(city.position))?.regionKey;
      const beside = byCloseness(mapHexesInRange(knownMap, city.position, WAR_SCOUT_SIGHT_RANGE)
        .filter(coord => standable(coord) && canWalkTo(coord)));
      const approach = landmass === undefined ? [] : byCloseness(Object.values(knownMap.tiles)
        .filter(tile => tile.regionKey === landmass && mapDistance(state.map, tile.coord, city.position) > WAR_SCOUT_SIGHT_RANGE)
        .map(tile => tile.coord)
        .filter(coord => standable(coord) && canWalkTo(coord)));
      const destination = takeFeasible([...beside, ...approach], {
        want: 1, maxChecks: SCOUT_ROUTE_CHECKS, isFeasible: reachable,
      }).at(0);
      if (destination) return { targetCivId, cityPosition: { ...city.position }, destination: { ...destination } };
    }
  }
  return null;
}
