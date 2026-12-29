/**
 * The planner's scouting (#1866, #1934): which scouts a civ asks for, and where its free scouts go beyond the reach of
 * auto-explore. It reads only the civ's own perception and known map (fog-safe), and is difficulty-invariant.
 */
import type { HexCoord } from '@/kernel/hex';
import { hexKey, mapDistance } from '@/kernel/hex-utils';
import { EXPLORE_TARGET_SEARCH_RADIUS } from '@/systems/auto-explore-system';
import { civHasCoastalCity } from '@/domain/cities';
import { getObservedUnitForViewer, getVisibility, type KnownMap, type MajorCivView } from '@/domain/visibility';
import { findLandFrontier, findSeaFrontier, lastStepInSight } from './ai-path-knowledge';
import { findPath } from '@/systems/unit-pathfinding';
import { knownStructureBlockedHexKeys } from './ai-operational-routing';
import { chooseWarScoutTarget, WAR_SCOUT_SIGHT_RANGE } from './ai-tribute';
import { incrementalDemandSeed, type PreparedForceDemandSeed } from './ai-demand-seeds';
import { requireMajorCiv } from '@/domain/civs';
import {
  isLandPathfinderHull, isNavalReconnaissanceHull,
} from '@/systems/unit-strategic-roles';
import { entryOf } from '@/kernel/record-entry';

type GameState = Parameters<typeof chooseWarScoutTarget>[0];
type UnitType = Parameters<typeof isLandPathfinderHull>[0];

export interface ReconnaissanceInput {
  state: GameState;
  civId: string;
  perception: MajorCivView;
  knownMap: KnownMap;
  trainableTypes: readonly UnitType[];
  /** The round's force demands; an unmet naval-combat demand already asks for a ship. */
  forceDemands: ReadonlyArray<{ role: string; missing: number }>;
  /** Units a plan claims this round, or that are recovering: never sent scouting. */
  assignedOrRecovering: ReadonlySet<string>;
  /** A reachable crisis needs this civ's production first. */
  crisisProduction: boolean;
  /** The older port-scouting reason: a rival known but not located. */
  seekNavalReconnaissance: boolean;
  warTargetIds: ReadonlySet<string>;
}

export interface PreparedReconnaissance {
  demandSeeds: PreparedForceDemandSeed[];
  pathfinderJourneys: Array<{ unitId: string; destination: HexCoord }>;
}

export function prepareReconnaissance(input: ReconnaissanceInput): PreparedReconnaissance {
  const { state, civId, perception, knownMap, assignedOrRecovering } = input;
  const visibility = requireMajorCiv(state.civilizations, civId, 'prepareReconnaissance').visibility;
  const isUnexploredByCiv = (coord: HexCoord) => getVisibility(visibility, coord) === 'unexplored';
  const completedTechs = requireMajorCiv(state.civilizations, civId, 'prepareReconnaissance').techState.completed;
  const cityPositions = perception.ownCities.map(city => city.position);
  const queues = (matches: (type: UnitType) => boolean) =>
    perception.ownCities.some(city => city.productionQueue.some(item => matches(item as UnitType)));

  // #1934: a civ alone on its landmass meets no one on foot, so for every personality one ocean ship goes looking while
  // the sea it could sail from its ports is not all seen (lh-standard-medium: no AI met the island player in 300
  // rounds). The older reason, a rival known but not located, still asks too.
  const navalScoutHull = input.trainableTypes.find(isNavalReconnaissanceHull);
  const ownedNavalRecon = perception.ownUnits.filter(unit => isNavalReconnaissanceHull(unit.type)).length;
  const navalDemand = navalScoutHull
    && !input.crisisProduction
    && !input.forceDemands.some(demand => demand.role === 'naval-combat' && demand.missing > 0)
    && ownedNavalRecon === 0
    && civHasCoastalCity(state, civId)
    && !queues(isNavalReconnaissanceHull)
    && (input.seekNavalReconnaissance
      || findSeaFrontier(knownMap, cityPositions, isUnexploredByCiv, navalScoutHull) !== null)
    ? incrementalDemandSeed('naval-combat', 'naval-reconnaissance', 45, ownedNavalRecon, { cityCount: perception.ownCities.length })
    : [];

  // #1866: one scout at a time, for every personality and difficulty, while the civ's own known map still shows land it
  // can walk to and has never seen. Without it, exploration was left to idle soldiers leashed to 8 tiles of home, so a
  // civ never met neighbours further away and never weighed a war against them. Like port scouting, it waits while a
  // reachable crisis needs this civ's production. The frontier search runs only when the civ has no scout owned or queued.
  // #1934: a rival this civ wants to fight but has never seen the army of cannot be warned (a tribute demand needs an
  // observed army), so a scout goes to look at its city first. That need asks for a scout too.
  const warScout = chooseWarScoutTarget(state, civId, perception, knownMap, input.warTargetIds,
    perception.ownUnits.filter(unit => isLandPathfinderHull(unit.type) && !unit.transportId).map(unit => unit.position));
  const ownedLandRecon = perception.ownUnits.filter(unit => isLandPathfinderHull(unit.type)).length;
  const landDemand = !input.crisisProduction
    && input.trainableTypes.some(isLandPathfinderHull)
    && ownedLandRecon === 0
    && !queues(isLandPathfinderHull)
    && (warScout !== null || findLandFrontier(knownMap, cityPositions, isUnexploredByCiv) !== null)
    ? incrementalDemandSeed('recon', 'land-reconnaissance', 45, ownedLandRecon, { cityCount: perception.ownCities.length })
    : [];

  // #1934: a scout with no land left to explore went nowhere: it stood wherever its last frontier had been, often
  // inside another civ. lh-veteran-medium: ai-4's stood on a one-tile land bridge in ai-1 and kept ai-1's settler from
  // its site. Outside its own territory it walks home to its nearest city on that landmass.
  const scoutHome = (position: HexCoord): HexCoord | null => {
    const here = entryOf(knownMap.tiles, hexKey(position));
    if (!here || here.owner === civId) return null;
    const homes = perception.ownCities
      .filter(city => entryOf(knownMap.tiles, hexKey(city.position))?.regionKey === here.regionKey)
      // straight-line: only cities on the scout's own landmass are left
      .sort((left, right) => mapDistance(state.map, position, left.position)
        - mapDistance(state.map, position, right.position) || left.id.localeCompare(right.id));
    return homes[0] && hexKey(homes[0].position) !== hexKey(position) ? { ...homes[0].position } : null;
  };
  const freeScouts = perception.ownUnits
    .filter(unit => isLandPathfinderHull(unit.type) && !assignedOrRecovering.has(unit.id) && !unit.transportId);
  // #1934: every land scout journey walks only the part of its believed route this civ can see (`lastStepInSight`):
  // lh-standard-small sent a frontier scout for 40 rounds, and a war scout bound for a rival's far city, along a way
  // that had closed out of sight.
  // Every unit this civ sees, whoever owns it: the perception keeps only the owners the AI plans about, and a scout sent
  // onto a visible unit of a civ it has not met was refused there round after round (lh-standard-medium).
  const heldHexKeys = new Set(Object.values(state.units).flatMap(candidate => {
    const seen = candidate.owner === civId
      || candidate.transportId
      || candidate.airBase
      || !Number.isFinite(candidate.health)
      || candidate.health <= 0
      ? undefined
      : getObservedUnitForViewer(state, civId, candidate);
    return seen ? [hexKey(seen.position)] : [];
  }));
  const believedRoute = (
    unit: (typeof perception.ownUnits)[number],
    destination: HexCoord,
    blocked: ReadonlySet<string> = knownStructureBlockedHexKeys(state, unit),
  ) => findPath(unit.position, destination, knownMap, 'land', { unit, completedTechs, blockedHexKeys: blocked });
  const visibleLeg = (route: readonly HexCoord[] | null): HexCoord | null => lastStepInSight(
    route,
    coord => getVisibility(visibility, coord) === 'visible',
    coord => !heldHexKeys.has(hexKey(coord)),
  );
  // The free scout with the shortest walk goes to look, even off a journey to the frontier; none goes while one already
  // stands within sight of the city or is on its way there. #2210: "nearest" was as the crow flies, so where the way
  // led round water the scouts traded the errand every few rounds and none arrived.
  const watches = (position: HexCoord): boolean =>
    warScout !== null && mapDistance(state.map, position, warScout.cityPosition) <= WAR_SCOUT_SIGHT_RANGE;
  const warScoutJourneys = warScout && !freeScouts.some(unit =>
    watches(unit.position)
    || (unit.automation?.mode === 'journey' && hexKey(unit.automation.destination) === hexKey(warScout.destination)))
    ? freeScouts
      .flatMap(unit => {
        const route = believedRoute(unit, warScout.destination);
        return route ? [{ unit, route }] : [];
      })
      .sort((left, right) => left.route.length - right.route.length || left.unit.id.localeCompare(right.unit.id))
      // shortlist-cut: one scout goes; one already standing there explores from it instead, revealing land nearer the city
      .slice(0, 1)
      .filter(({ unit }) => hexKey(unit.position) !== hexKey(warScout.destination))
      .flatMap(({ unit, route }) => {
        const end = visibleLeg(route);
        return end ? [{ unitId: unit.id, destination: end }] : [];
      })
    : [];
  // #1934: a free ocean ship sails to the nearest unexplored edge of the sea, however far from home, and on arrival is
  // sent to the next. The older port scouting stepped it only within 24 tiles of home, so once that ring was seen it lay
  // in port for the rest of the game.
  const seaScoutJourneys = perception.ownUnits
    .filter(unit => isNavalReconnaissanceHull(unit.type) && !assignedOrRecovering.has(unit.id)
      && unit.automation?.mode !== 'journey' && !(unit.cargoUnitIds?.length))
    .flatMap(unit => {
      const frontier = findSeaFrontier(knownMap, [unit.position], isUnexploredByCiv, unit.type);
      return frontier && hexKey(frontier) !== hexKey(unit.position) ? [{ unitId: unit.id, destination: frontier }] : [];
    });
  const landScoutJourneys = freeScouts.flatMap(unit => {
    if (warScoutJourneys.some(journey => journey.unitId === unit.id)) return [];
    if (unit.automation?.mode === 'journey') return [];
    // #1934: the scout's own frontier, past only what it may enter: one beyond a foreign city it cannot walk through
    // is out of its reach, and auto-explore will not find a way either.
    const blocked = knownStructureBlockedHexKeys(state, unit);
    const send = (destination: HexCoord | null) => {
      const end = destination ? visibleLeg(believedRoute(unit, destination, blocked)) : null;
      return end ? [{ unitId: unit.id, destination: end }] : [];
    };
    const frontier = findLandFrontier(knownMap, [unit.position], isUnexploredByCiv, key => blocked.has(key));
    if (frontier) {
      // #2578: auto-explore searches `EXPLORE_TARGET_SEARCH_RADIUS` walking steps, not straight-line hex distance.
      // A frontier near as the crow flies but further than that around a bay or mountain barrier traps auto-explore
      // in a local cycle unless the pathfinder sends a journey around it.
      const route = believedRoute(unit, frontier, blocked);
      if (route && route.length - 1 > EXPLORE_TARGET_SEARCH_RADIUS) {
        const end = visibleLeg(route);
        return end ? [{ unitId: unit.id, destination: end }] : [];
      }
      return mapDistance(state.map, unit.position, frontier) > EXPLORE_TARGET_SEARCH_RADIUS ? send(frontier) : [];
    }
    // #2309: one that is watching a rival whose army nobody has seen stays and watches.
    return watches(unit.position) ? [] : send(scoutHome(unit.position));
  });

  return {
    demandSeeds: [...navalDemand, ...landDemand],
    pathfinderJourneys: [...warScoutJourneys, ...seaScoutJourneys, ...landScoutJourneys],
  };
}
