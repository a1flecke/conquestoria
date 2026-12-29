import { requireIndex } from '@/kernel/record-entry';
import { fnv1a32 } from '@/kernel/deterministic-hash';
import { CRISIS_FORCE_OWNER } from '@/kernel/owner-kind';
import type { CrisisForce, GameState, HerdRoute, HexCoord, Unit } from '@/core/types';
import { getFortificationTier } from './fortification-system';
import { hexKey, mapDistance, mapHexesInRange, mapNeighbors } from '@/kernel/hex-utils';
import { walkingStepsTo } from './npc-tactics-shared';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { getVisibility } from '@/domain/visibility';
import { isHostileOwnerTo } from '@/domain/civs';

export interface HerdRoutePresentationItem { unitId: string; steps: HexCoord[]; stopsAtFort: boolean; }
export interface HerdRoutePresentation { routes: HerdRoutePresentationItem[]; }

const LAND_TERRAINS = new Set(['grassland', 'plains', 'desert', 'tundra', 'snow', 'forest', 'hills', 'jungle', 'swamp', 'volcanic']);

function seededRank(seed: string): number {
  return fnv1a32(seed);
}

function force(state: GameState, forceId: string): CrisisForce | undefined {
  return state.crisisForces?.[forceId];
}

function targetCenter(state: GameState, record: CrisisForce, origin: HexCoord): HexCoord | undefined {
  return Object.values(state.cities)
    .filter(city => city.owner === record.targetCivId)
    // straight-line: the city the herd flees outward from, a direction and not a destination
    .sort((left, right) => mapDistance(state.map, left.position, origin) - mapDistance(state.map, right.position, origin) || left.id.localeCompare(right.id))[0]?.position;
}

function isCityCenter(state: GameState, coord: HexCoord): boolean {
  return Object.values(state.cities).some(city => hexKey(city.position) === hexKey(coord));
}

function isFort(state: GameState, coord: HexCoord): boolean {
  const tile = state.map.tiles[hexKey(coord)];
  return tile?.improvement === 'fort' && tile.improvementTurnsLeft === 0;
}

export function getHerdAvoidanceScore(state: GameState, coord: HexCoord): number {
  const tile = state.map.tiles[hexKey(coord)];
  if (!tile) return 0;
  let score = 0;
  if (isFort(state, coord)) {
    score += getFortificationTier(state.civilizations[tile.owner ?? '']?.techState.completed ?? []).id === 'citadel' ? 4 : 3;
  }
  for (const neighbor of mapNeighbors(state.map, coord)) {
    const hasFortifiedDefender = Object.values(state.units).some(candidate => {
      if (
        hexKey(candidate.position) !== hexKey(neighbor)
        || !candidate.isFortified
        || candidate.transportId
        || candidate.airBase
        || (typeof candidate.health === 'number' && (!Number.isFinite(candidate.health) || candidate.health <= 0))
      ) {
        return false;
      }
      const def = UNIT_DEFINITIONS[candidate.type];
      return def.domain !== 'naval' && def.domain !== 'air' && def.strength > 0;
    });
    if (!hasFortifiedDefender) continue;
    score += 2;
  }
  return Math.min(6, score);
}

function legal(state: GameState, unit: Unit, coord: HexCoord, allowHostileBlocker: boolean): boolean {
  const tile = state.map.tiles[hexKey(coord)];
  const blockers = Object.values(state.units)
    .filter(candidate => (
      candidate.id !== unit.id
      && !candidate.transportId
      && !candidate.airBase
      && !(typeof candidate.health === 'number' && (!Number.isFinite(candidate.health) || candidate.health <= 0))
      && hexKey(candidate.position) === hexKey(coord)
    ));
  return Boolean(tile && LAND_TERRAINS.has(tile.terrain) && !isCityCenter(state, coord)
    && (blockers.length === 0 || (blockers.length === 1 && allowHostileBlocker && isHostileOwnerTo(state, unit.owner, requireIndex(blockers, 0).owner))));
}

/** A herd this far from the city it fled has reached open country. */
const OPEN_COUNTRY_RADIUS = 6;

/** The walk out to open country from each tile near the city, round water, mountains and the city itself. */
function walkToOpenCountry(state: GameState, center: HexCoord): ReadonlyMap<string, number> {
  const ring = mapHexesInRange(state.map, center, OPEN_COUNTRY_RADIUS)
    .filter(coord => mapDistance(state.map, coord, center) === OPEN_COUNTRY_RADIUS);
  return walkingStepsTo(state.map, ring, coord => {
    const tile = state.map.tiles[hexKey(coord)];
    return tile !== undefined && LAND_TERRAINS.has(tile.terrain) && !isCityCenter(state, coord)
      && mapDistance(state.map, coord, center) <= OPEN_COUNTRY_RADIUS;
  });
}

function nextStep(state: GameState, record: CrisisForce, unit: Unit, center: HexCoord, from: HexCoord, allowHostileBlocker: boolean): HexCoord | undefined {
  const currentDistance = mapDistance(state.map, from, center);
  const walk = walkToOpenCountry(state, center);
  const here = walk.get(hexKey(from));
  // Nearer open country first, so a pocket is walked out of; where there is no way, or it is already there, outward.
  const inward = (coord: HexCoord): number => {
    const there = walk.get(hexKey(coord));
    if (here !== undefined && here > 0 && there !== undefined) return there < here ? 0 : 1;
    return mapDistance(state.map, coord, center) > currentDistance ? 0 : 1;
  };
  return mapNeighbors(state.map, from)
    .filter(coord => legal(state, unit, coord, allowHostileBlocker))
    // straight-line: one hex away from that city, among legal neighbors
    .sort((left, right) => {
      return inward(left) - inward(right)
        || getHerdAvoidanceScore(state, left) - getHerdAvoidanceScore(state, right)
        || seededRank(`${state.gameId}:${record.id}:${unit.id}:${state.turn}:${hexKey(left)}`) - seededRank(`${state.gameId}:${record.id}:${unit.id}:${state.turn}:${hexKey(right)}`);
    })[0];
}

export function planHerdRoute(state: GameState, forceId: string, unitId: string): HerdRoute {
  const record = force(state, forceId);
  const unit = state.units[unitId];
  if (!record || !unit || unit.owner !== CRISIS_FORCE_OWNER || !record.unitIds.includes(unitId)) return { unitId, committedTurn: state.turn, steps: [] };
  const center = targetCenter(state, record, unit.position);
  if (!center) return { unitId, committedTurn: state.turn, steps: [] };
  const first = nextStep(state, record, unit, center, unit.position, true);
  if (!first || isFort(state, first)) return { unitId, committedTurn: state.turn, steps: first ? [first] : [] };
  const second = nextStep(state, record, unit, center, first, false);
  return { unitId, committedTurn: state.turn, steps: second ? [first, second] : [first] };
}

export function commitHerdRouteForTurn(state: GameState, forceId: string, unitId: string): GameState {
  if (!Number.isFinite(state.turn)) return state;
  const record = force(state, forceId);
  if (!record) return state;
  const route = planHerdRoute(state, forceId, unitId);
  return { ...state, crisisForces: { ...state.crisisForces, [forceId]: { ...record, herdRoutes: { ...record.herdRoutes, [unitId]: route } } } };
}

export function getHerdRoutePresentationForViewer(state: GameState, viewerId: string): HerdRoutePresentation {
  const viewer = state.civilizations[viewerId];
  if (!viewer || viewer.isEliminated) return { routes: [] };
  const routes = Object.values(state.crisisForces ?? {}).flatMap(record => {
    if (record.targetCivId !== viewerId) return [];
    return Object.values(record.herdRoutes ?? {}).flatMap(route => {
      const unit = state.units[route.unitId];
      if (!unit || !Number.isFinite(unit.health) || unit.health <= 0 || getVisibility(viewer.visibility, unit.position) !== 'visible') return [];
      const visibleSteps = route.steps.filter(step => getVisibility(viewer.visibility, step) === 'visible').map(step => ({ ...step }));
      if (visibleSteps.length !== route.steps.length) return [];
      return [{ unitId: route.unitId, steps: visibleSteps, stopsAtFort: route.steps.length === 1 && isFort(state, requireIndex(route.steps, 0)) }];
    });
  });
  return { routes };
}
