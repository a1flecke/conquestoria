import { draftOf } from '@/kernel/immutability';
import { requireIndex } from '@/kernel/record-entry';
import type { CommandOutcome, EventBus } from '@/kernel/event-bus';
import type { City, GameState, HexCoord, Unit } from '@/core/types';
import {
  createEmptyPirateState,
  type PirateFactionId,
  type PirateFactionState,
  type PirateMaritimeStage,
} from '@/core/pirate-state';
import { isValidStartTile } from '@/domain/world';
import { mapDistance, hexKey, mapHexesInRange, mapNeighbors, parseHexKey, wrapHexCoord } from '@/kernel/hex-utils';
import {
  deriveHumansMateriallyAffectedByPosition,
  reserveIndependentThreatForHumans,
  type IndependentThreatSpawnPolicy,
} from './threat-pressure-system';
import { calculateProjectedCityYields } from '@/domain/cities';
import { resolveChallengeForCiv, resolveCivDefinition, withUnit } from '@/domain/civs';
import { isVisible } from '@/domain/visibility';
import { createRng } from '@/kernel/deterministic-rng';
import { canPirateHullSail, PIRATE_HULL_TYPES, type PirateHullType, UNIT_DEFINITIONS } from '@/domain/roster';
import { createUnit, removeUnits } from '@/domain/units';
import { isPirateSuppressionInForce } from './pirate-lapse';
import {
  PIRATE_FACTION_CAP_BY_MAP_SIZE,
  PIRATE_FLEET_SIZE_BY_BEHAVIOR,
  PIRATE_MAX_FLOTILLA_FACTIONS,
  PIRATE_NOTORIETY,
  PIRATE_PRESSURE,
  PIRATE_REBUILD,
  PIRATE_STAGE_DEFINITIONS,
  composePirateFleet,
  getPirateStageDefinition,
} from './pirate-definitions';

export type PirateHabitat = 'coastal-enclave' | 'deep-sea-flotilla';

export interface PirateHabitatCandidate {
  kind: PirateHabitat;
  position: HexCoord;
  score: number;
  covertOwnerId?: string;
}

export interface PirateSpawnPlan {
  habitat: PirateHabitat;
  position: HexCoord;
  stage: PirateMaritimeStage;
  fleet: PirateHullType[];
  unitPositions: HexCoord[];
  covertOwnerId?: string;
}

const PIRATE_NAMES = [
  'The Red Wake',
  'The Black Current',
  'The Salt Knives',
  'The Broken Compass',
  'The Ashen Fleet',
  'The Last Horizon',
  'The Iron Tide',
  'The Freewater Company',
] as const;

function neighbors(state: GameState, coord: HexCoord): HexCoord[] {
  return mapNeighbors(state.map, coord);
}

function range(state: GameState, coord: HexCoord, radius: number): HexCoord[] {
  return mapHexesInRange(state.map, coord, radius);
}

function canonicalCoord(state: GameState, coord: HexCoord): HexCoord {
  return state.map.wrapsHorizontally ? wrapHexCoord(coord, state.map.width) : coord;
}

function isWaterTerrain(terrain: string): boolean {
  return terrain === 'coast' || terrain === 'ocean';
}

function isCoastalPosition(state: GameState, position: HexCoord): boolean {
  return neighbors(state, position).some(coord => {
    const tile = state.map.tiles[hexKey(coord)];
    return tile ? isWaterTerrain(tile.terrain) : false;
  });
}

function isUnitOccupyingMapTile(unit: Unit): boolean {
  return Number.isFinite(unit.health) && unit.health > 0 && !unit.transportId && !unit.airBase;
}

function isMajorCombatUnit(state: GameState, unit: Unit): boolean {
  const owner = state.civilizations[unit.owner];
  return Boolean(owner && !owner.isEliminated) && Number.isFinite(unit.health) && unit.health > 0 && UNIT_DEFINITIONS[unit.type].strength > 0;
}

function hasMajorCombatUnitWithin(state: GameState, position: HexCoord, radius: number): boolean {
  return Object.values(state.units).some(unit =>
    isUnitOccupyingMapTile(unit) && isMajorCombatUnit(state, unit) && mapDistance(state.map, unit.position, position) <= radius,
  );
}

function hasMajorCombatUnitNearby(state: GameState, position: HexCoord): boolean {
  return hasMajorCombatUnitWithin(state, position, 4);
}

function getHeadquartersPositions(state: GameState): HexCoord[] {
  return Object.values(state.pirates?.factions ?? {}).flatMap(faction => {
    if (faction.headquarters.kind === 'coastal-enclave') return [faction.headquarters.position];
    const flagship = state.units[faction.headquarters.flagshipUnitId];
    return flagship && isUnitOccupyingMapTile(flagship) ? [flagship.position] : [];
  });
}

function nearestDistance(state: GameState, position: HexCoord, positions: HexCoord[], fallback = 12): number {
  if (positions.length === 0) return fallback;
  // straight-line: spacing between havens, a placement measure
  return Math.min(...positions.map(other => mapDistance(state.map, position, other)));
}

function suppressionPenalty(state: GameState, position: HexCoord): number {
  return (state.pirates?.pressure.suppression ?? [])
    .filter(record => isPirateSuppressionInForce(record, state.turn))
    .filter(record => mapDistance(state.map, position, parseHexKey(record.regionKey)) <= 8)
    .reduce((sum, record) => sum + (Number.isFinite(record.amount) ? Math.max(0, record.amount) : 0), 0);
}

function sortCandidates(candidates: PirateHabitatCandidate[]): PirateHabitatCandidate[] {
  return candidates.sort((a, b) =>
    b.score - a.score || a.position.q - b.position.q || a.position.r - b.position.r,
  );
}

const PIRATE_LOCAL_THREAT_RADIUS = 16;

function getPirateMaritimeStageForTechs(
  completed: ReadonlySet<string> | readonly string[],
): PirateMaritimeStage {
  const has = Array.isArray(completed)
    ? (techId: string) => completed.includes(techId)
    : (techId: string) => (completed as ReadonlySet<string>).has(techId);
  for (let index = PIRATE_STAGE_DEFINITIONS.length - 1; index >= 0; index--) {
    const def = requireIndex(PIRATE_STAGE_DEFINITIONS, index);
    if (has(def.triggerTechId)) return def.stage;
  }
  return 1;
}

export function getPirateMaritimeStage(state: GameState): PirateMaritimeStage {
  const completed = new Set(
    Object.values(state.civilizations)
      .filter(civ => !civ.isEliminated)
      .flatMap(civ => civ.techState.completed),
  );
  return getPirateMaritimeStageForTechs(completed);
}

function lowerMedianStage(stages: readonly PirateMaritimeStage[]): PirateMaritimeStage {
  if (stages.length === 0) return 1;
  const sorted = [...stages].sort((left, right) => left - right);
  return requireIndex(sorted, Math.floor((sorted.length - 1) / 2));
}

/**
 * Resolves a pirate faction's maritime stage from the civilization(s) it actually threatens,
 * rather than the global tech leader (#2333 F4). A known intended target always wins; otherwise
 * living major civs with cities within local threat reach (preferring coastal cities, falling back
 * to the nearest living civs) use the lower median so even-sized groups never round upward.
 */
export function getLocalPirateMaritimeStage(
  state: GameState,
  position: HexCoord,
  intendedTargetId?: string | null,
): PirateMaritimeStage {
  if (intendedTargetId) {
    const target = state.civilizations[intendedTargetId];
    if (target && !target.isEliminated) {
      return getPirateMaritimeStageForTechs(target.techState.completed);
    }
  }

  const livingCities = Object.values(state.cities).filter(city => {
    const civ = state.civilizations[city.owner];
    return Boolean(civ && !civ.isEliminated);
  });
  if (livingCities.length > 0) {
    const coastalCities = livingCities.filter(city => isCoastalPosition(state, city.position));
    const pool = coastalCities.length > 0 ? coastalCities : livingCities;
    const withinReach = new Set(
      pool
        // straight-line: local sea-threat radius for pirate stage scaling
        .filter(city => mapDistance(state.map, position, city.position) <= PIRATE_LOCAL_THREAT_RADIUS)
        .map(city => city.owner),
    );
    if (withinReach.size > 0) {
      const stages = [...withinReach]
        .map(civId => getPirateMaritimeStageForTechs(state.civilizations[civId]?.techState.completed ?? []));
      return lowerMedianStage(stages);
    }
    let minDistance = Number.POSITIVE_INFINITY;
    for (const city of pool) {
      // straight-line: nearest threatened civ fallback when outside local radius
      const dist = mapDistance(state.map, position, city.position);
      if (dist < minDistance) minDistance = dist;
    }
    const nearestOwners = new Set(
      pool
        // straight-line: nearest threatened civ fallback when outside local radius
        .filter(city => mapDistance(state.map, position, city.position) === minDistance)
        .map(city => city.owner),
    );
    const stages = [...nearestOwners]
      .map(civId => getPirateMaritimeStageForTechs(state.civilizations[civId]?.techState.completed ?? []));
    return lowerMedianStage(stages);
  }

  const livingCivs = Object.values(state.civilizations).filter(civ => !civ.isEliminated);
  const maritimeCivs = livingCivs.filter(civ => civ.techState.completed.includes('galleys'));
  const fallbackPool = maritimeCivs.length > 0 ? maritimeCivs : livingCivs;
  const livingStages = fallbackPool.map(civ => getPirateMaritimeStageForTechs(civ.techState.completed));
  return lowerMedianStage(livingStages);
}

export function calculatePiratePressureGain(state: GameState, stage: PirateMaritimeStage): number {
  const coastalCityIds = new Set(
    Object.values(state.cities)
      .filter(city => {
        const civ = state.civilizations[city.owner];
        return Boolean(civ && !civ.isEliminated) && isCoastalPosition(state, city.position);
      })
      .map(city => city.id),
  );
  const coastalRouteCount = (state.marketplace?.tradeRoutes ?? []).filter(route =>
    !route.paused
    && !route.cancelPending
    && !route.endpointLost
    && (coastalCityIds.has(route.fromCityId) || coastalCityIds.has(route.toCityId)),
  ).length;
  const wealthyCoastalCityCount = [...coastalCityIds].filter(cityId => {
    const city = state.cities[cityId];
    const civ = city ? state.civilizations[city.owner] : undefined;
    if (!city || !civ || civ.isEliminated) return false;
    const civDefinition = resolveCivDefinition(state, civ.civType);
    return calculateProjectedCityYields(state, cityId, civDefinition?.bonusEffect).gold
      >= PIRATE_PRESSURE.wealthyGrossGold;
  }).length;
  return PIRATE_PRESSURE.baseGain
    + (stage - 1)
    + Math.min(PIRATE_PRESSURE.tradeRouteGainCap, coastalRouteCount)
    + Math.min(PIRATE_PRESSURE.wealthyCityGainCap, wealthyCoastalCityCount);
}

export function getCoastalEnclaveCandidates(state: GameState): PirateHabitatCandidate[] {
  const cityPositions = Object.values(state.cities).map(city => city.position);
  const headquartersPositions = getHeadquartersPositions(state);
  const headquartersKeys = new Set(headquartersPositions.map(position => hexKey(canonicalCoord(state, position))));
  const occupied = new Set(Object.values(state.units).filter(isUnitOccupyingMapTile).map(unit => hexKey(canonicalCoord(state, unit.position))));
  // #1704 (A3): a stronghold never shares a tile with a barbarian camp.
  for (const camp of Object.values(state.barbarianCamps)) occupied.add(hexKey(canonicalCoord(state, camp.position)));
  const candidates: PirateHabitatCandidate[] = [];

  for (const tile of Object.values(state.map.tiles)) {
    if (
      !isValidStartTile(tile)
      || occupied.has(hexKey(tile.coord))
      || headquartersKeys.has(hexKey(tile.coord))
      || !isCoastalPosition(state, tile.coord)
    ) continue;
    const cityDistance = nearestDistance(state, tile.coord, cityPositions);
    if (cityDistance <= 4) continue;

    let covertOwnerId: string | undefined;
    if (tile.owner !== null) {
      const owner = state.civilizations[tile.owner];
      if (!owner || owner.isEliminated || isVisible(owner.visibility, tile.coord)) continue;
      if (hasMajorCombatUnitWithin(state, tile.coord, 3)) continue;
      covertOwnerId = tile.owner;
    }

    const headquartersDistance = nearestDistance(state, tile.coord, headquartersPositions);
    const score = Math.max(1,
      10
      + Math.min(12, cityDistance)
      + Math.min(12, headquartersDistance)
      + (tile.owner === null ? 5 : 0)
      + (hasMajorCombatUnitNearby(state, tile.coord) ? 0 : 4)
      - suppressionPenalty(state, tile.coord),
    );
    candidates.push({
      kind: 'coastal-enclave',
      position: { ...tile.coord },
      score,
      ...(covertOwnerId ? { covertOwnerId } : {}),
    });
  }
  return sortCandidates(candidates);
}

export function getFlotillaCandidates(state: GameState): PirateHabitatCandidate[] {
  const cityPositions = Object.values(state.cities).map(city => city.position);
  const headquartersPositions = getHeadquartersPositions(state);
  const occupied = new Set(Object.values(state.units).filter(isUnitOccupyingMapTile).map(unit => hexKey(canonicalCoord(state, unit.position))));
  const candidates: PirateHabitatCandidate[] = [];

  for (const tile of Object.values(state.map.tiles)) {
    if (tile.terrain !== 'ocean' || occupied.has(hexKey(tile.coord))) continue;
    const cityDistance = nearestDistance(state, tile.coord, cityPositions);
    const headquartersDistance = nearestDistance(state, tile.coord, headquartersPositions);
    if (cityDistance < 5 || headquartersDistance < 8) continue;
    if (hasMajorCombatUnitWithin(state, tile.coord, 4)) continue;
    candidates.push({
      kind: 'deep-sea-flotilla',
      position: { ...tile.coord },
      score: Math.max(1,
        10
        + Math.min(12, cityDistance)
        + Math.min(12, headquartersDistance)
        - suppressionPenalty(state, tile.coord),
      ),
    });
  }
  return sortCandidates(candidates);
}

/**
 * Launch tiles for `fleet` around a habitat, one per ship and in fleet order: each ship takes the
 * nearest free tile it can sail (`canPirateHullSail`), so a coast-only galley or corsair never
 * starts on open ocean. A flotilla's flagship takes the habitat tile itself, and a flotilla stays on
 * open ocean. Fewer positions than ships means the habitat cannot hold this fleet.
 */
function getSpawnWaterPositions(
  state: GameState,
  candidate: PirateHabitatCandidate,
  fleet: readonly PirateHullType[],
): HexCoord[] {
  const occupied = new Set(Object.values(state.units).filter(isUnitOccupyingMapTile).map(unit => hexKey(canonicalCoord(state, unit.position))));
  const positions: HexCoord[] = [];
  const flotilla = candidate.kind === 'deep-sea-flotilla';
  let ships = fleet;
  if (flotilla) {
    const flagship = fleet[0];
    const tile = state.map.tiles[hexKey(candidate.position)];
    if (!flagship || !tile || !canPirateHullSail(flagship, tile.terrain)) return [];
    positions.push(candidate.position);
    ships = fleet.slice(1);
  }
  const available = range(state, candidate.position, 2)
    .filter(coord => hexKey(coord) !== hexKey(candidate.position))
    .filter(coord => {
      const tile = state.map.tiles[hexKey(coord)];
      if (!tile || occupied.has(hexKey(coord))) return false;
      return flotilla ? tile.terrain === 'ocean' : isWaterTerrain(tile.terrain);
    })
    // straight-line: spawn placement beside the new haven
    .sort((a, b) => mapDistance(state.map, a, candidate.position) - mapDistance(state.map, b, candidate.position)
      || a.q - b.q || a.r - b.r);
  const used = new Set<string>();
  for (const hull of ships) {
    const position = available.find(coord =>
      !used.has(hexKey(coord)) && canPirateHullSail(hull, requireIndex(state.map.tiles, hexKey(coord)).terrain));
    if (!position) break;
    used.add(hexKey(position));
    positions.push(position);
  }
  return positions;
}

function chooseWeightedCandidate(candidates: PirateHabitatCandidate[], rng: () => number): PirateHabitatCandidate {
  const total = candidates.reduce((sum, candidate) => sum + candidate.score, 0);
  let draw = rng() * total;
  for (const candidate of candidates) {
    draw -= candidate.score;
    if (draw < 0) return candidate;
  }
  return requireIndex(candidates, candidates.length - 1);
}

export function choosePirateSpawn(state: GameState, seed: string): PirateSpawnPlan | null {
  const factions = Object.values(state.pirates?.factions ?? {});
  if (factions.length >= PIRATE_FACTION_CAP_BY_MAP_SIZE[state.settings.mapSize]) return null;
  const enclaves = getCoastalEnclaveCandidates(state)
    .filter(candidate => {
      const stage = getLocalPirateMaritimeStage(state, candidate.position);
      const fleet = composePirateFleet(stage, 'patrolling', `${seed}:fleet`);
      return getSpawnWaterPositions(state, candidate, fleet).length === fleet.length;
    });
  const flotillaCount = factions.filter(faction => faction.headquarters.kind === 'deep-sea-flotilla').length;
  const flotillas = flotillaCount < PIRATE_MAX_FLOTILLA_FACTIONS
    ? getFlotillaCandidates(state).filter(candidate => {
      const stage = getLocalPirateMaritimeStage(state, candidate.position);
      if (stage < 2) return false;
      // A deep-sea flotilla is crewed only by ocean-going hulls: none exist before the frigate era, so
      // the galley and corsair eras raise coastal havens only.
      const flotillaFleet = composePirateFleet(stage, 'patrolling', `${seed}:fleet`, 'ocean');
      return flotillaFleet.length > 0 && getSpawnWaterPositions(state, candidate, flotillaFleet).length === flotillaFleet.length;
    })
    : [];
  if (enclaves.length === 0 && flotillas.length === 0) return null;

  const rng = createRng(`pirate-habitat:${seed}`);
  const enclaveWeight = enclaves.length > 0 ? 3 : 0;
  const flotillaWeight = flotillas.length > 0 ? 2 : 0;
  const chooseEnclave = rng() * (enclaveWeight + flotillaWeight) < enclaveWeight;
  const pool = chooseEnclave ? enclaves : flotillas;
  const candidate = chooseWeightedCandidate(pool, rng);
  const stage = getLocalPirateMaritimeStage(state, candidate.position);
  const chosenFleet = candidate.kind === 'deep-sea-flotilla'
    ? composePirateFleet(stage, 'patrolling', `${seed}:fleet`, 'ocean')
    : composePirateFleet(stage, 'patrolling', `${seed}:fleet`);
  return {
    habitat: candidate.kind,
    position: candidate.position,
    stage,
    fleet: chosenFleet,
    unitPositions: getSpawnWaterPositions(state, candidate, chosenFleet),
    ...(candidate.covertOwnerId ? { covertOwnerId: candidate.covertOwnerId } : {}),
  };
}

export function applyRegionalSuppression(
  state: GameState,
  center: HexCoord,
  destroyedTurn: number,
): GameState {
  const pirates = state.pirates ?? createEmptyPirateState();
  const canonical = canonicalCoord(state, center);
  const regionKey = hexKey(canonical);
  const record = { regionKey, amount: 8, expiresAfterRound: destroyedTurn + 8 };
  return {
    ...state,
    pirates: {
      ...pirates,
      pressure: {
        ...pirates.pressure,
        suppression: [
          ...pirates.pressure.suppression.filter(existing => existing.regionKey !== regionKey && isPirateSuppressionInForce(existing, state.turn)),
          record,
        ],
      },
    },
  };
}

function allocatePirateName(state: GameState, factionId: PirateFactionId, seed: string): string {
  const number = Number(factionId.slice('pirate-'.length));
  const rng = createRng(`pirate-name:${seed}`);
  const start = (number - 1 + Math.floor(rng() * PIRATE_NAMES.length)) % PIRATE_NAMES.length;
  const activeNames = new Set(Object.values(state.pirates?.factions ?? {}).map(faction => faction.name));
  for (let offset = 0; offset < PIRATE_NAMES.length; offset++) {
    const name = requireIndex(PIRATE_NAMES, (start + offset) % PIRATE_NAMES.length);
    if (!activeNames.has(name)) return name;
  }
  return `${PIRATE_NAMES[start]} ${number}`;
}

function isSpawnPlanStillLegal(state: GameState, plan: PirateSpawnPlan): boolean {
  const factions = Object.values(state.pirates?.factions ?? {});
  if (factions.length >= PIRATE_FACTION_CAP_BY_MAP_SIZE[state.settings.mapSize]) return false;
  if (
    plan.stage !== getLocalPirateMaritimeStage(state, plan.position)
    || plan.fleet.length === 0
    || plan.unitPositions.length !== plan.fleet.length
    || plan.fleet.some(type => !PIRATE_HULL_TYPES.includes(type))
  ) return false;
  if (new Set(plan.unitPositions.map(position => hexKey(canonicalCoord(state, position)))).size !== plan.unitPositions.length) {
    return false;
  }
  if (
    plan.habitat === 'deep-sea-flotilla'
    && factions.filter(faction => faction.headquarters.kind === 'deep-sea-flotilla').length >= PIRATE_MAX_FLOTILLA_FACTIONS
  ) return false;

  const candidates = plan.habitat === 'coastal-enclave'
    ? getCoastalEnclaveCandidates(state)
    : getFlotillaCandidates(state);
  const headquartersPosition = canonicalCoord(state, plan.position);
  if (!candidates.some(candidate => hexKey(candidate.position) === hexKey(headquartersPosition))) return false;

  const occupied = new Set(Object.values(state.units)
    .filter(isUnitOccupyingMapTile)
    .map(unit => hexKey(canonicalCoord(state, unit.position))));
  return plan.unitPositions.every((position, index) => {
    const canonical = canonicalCoord(state, position);
    const tile = state.map.tiles[hexKey(canonical)];
    if (!tile || occupied.has(hexKey(canonical))) return false;
    if (!canPirateHullSail(requireIndex(plan.fleet, index), tile.terrain)) return false;
    return plan.habitat === 'deep-sea-flotilla' ? tile.terrain === 'ocean' : isWaterTerrain(tile.terrain);
  });
}

export function spawnPirateFaction(
  state: GameState,
  plan: PirateSpawnPlan,
  bus: EventBus,
  seed = `${state.gameId}:${state.turn}`,
): GameState {
  if (!isSpawnPlanStillLegal(state, plan)) return state;
  const headquartersPosition = canonicalCoord(state, plan.position);
  const unitPositions = plan.unitPositions.map(position => canonicalCoord(state, position));
  const idCounters = draftOf(state.idCounters);
  const factionNumber = idCounters.nextPirateFactionId ?? 1;
  idCounters.nextPirateFactionId = factionNumber + 1;
  const factionId = `pirate-${factionNumber}` as PirateFactionId;
  const units = { ...state.units };
  const createdUnits = plan.fleet.map((type, index) => {
    const unit = createUnit(type, factionId, requireIndex(unitPositions, index), idCounters);
    units[unit.id] = unit;
    return unit;
  });
  const factionName = allocatePirateName(state, factionId, seed);
  const faction: PirateFactionState = {
    id: factionId,
    name: factionName,
    spawnedRound: state.turn,
    behavior: 'patrolling',
    maritimeStage: plan.stage,
    notoriety: 0,
    shipIds: createdUnits.map(unit => unit.id),
    headquarters: plan.habitat === 'coastal-enclave'
      ? { kind: 'coastal-enclave', position: headquartersPosition, integrity: 100, maxIntegrity: 100 }
      : {
          kind: 'deep-sea-flotilla',
          flagshipUnitId: requireIndex(createdUnits, 0).id,
          relocation: { planned: null, lastRelocatedRound: null },
        },
    tributeByCiv: {},
    demandByCiv: {},
    contract: null,
    intent: null,
    transitionGuards: { emittedEventKeys: [] },
    blockadeStreakByCity: {},
  };
  const pirates = state.pirates ?? createEmptyPirateState();
  const covertOwnerId = plan.habitat === 'coastal-enclave'
    ? getCoastalEnclaveCandidates(state).find(candidate =>
        hexKey(canonicalCoord(state, candidate.position)) === hexKey(headquartersPosition))?.covertOwnerId
    : undefined;
  let intelByCiv = pirates.intelByCiv;
  if (covertOwnerId && state.civilizations[covertOwnerId]) {
    const possibleCenters = neighbors(state, headquartersPosition)
      .map(position => canonicalCoord(state, position))
      .filter(position => Boolean(state.map.tiles[hexKey(position)]));
    const rng = createRng(`pirate-rumor:${seed}:${covertOwnerId}:${factionId}`);
    const center = possibleCenters[Math.floor(rng() * possibleCenters.length)] ?? headquartersPosition;
    intelByCiv = {
      ...pirates.intelByCiv,
      [covertOwnerId]: {
        ...(pirates.intelByCiv[covertOwnerId] ?? {}),
        [factionId]: {
          factionId,
          level: 'rumor',
          discoveredRound: state.turn,
          lastUpdatedRound: state.turn,
          approximateRegion: { center, radius: 4 },
        },
      },
    };
  }
  const nextState: GameState = {
    ...state,
    units,
    idCounters,
    pirates: { ...pirates, factions: { ...pirates.factions, [factionId]: faction }, intelByCiv },
  };
  for (const unit of createdUnits) bus.emit('unit:created', { unit });
  bus.emit('pirate:faction-spawned', {
    factionId,
    factionName,
    headquartersKind: faction.headquarters.kind,
    position: headquartersPosition,
    maritimeStage: plan.stage,
  });
  return nextState;
}

function hasPirateActivationTech(state: GameState): boolean {
  return Object.values(state.civilizations).some(civ => !civ.isEliminated && civ.techState.completed.includes('galleys'));
}

export function processPirateEcology(
  state: GameState,
  bus: EventBus,
  seed: string,
  options: { spawnPolicy?: IndependentThreatSpawnPolicy } = {},
): GameState {
  if (!Number.isFinite(state.turn) || !hasPirateActivationTech(state)) return state;
  const pirates = state.pirates ?? createEmptyPirateState();
  if (pirates.activatedTurn === null) {
    return {
      ...state,
      pirates: {
        ...pirates,
        activatedTurn: state.turn,
        nextSpawnCheckTurn: state.turn + PIRATE_PRESSURE.checkInterval,
        pressure: { ...pirates.pressure, value: PIRATE_PRESSURE.activationSeed },
      },
    };
  }
  if (state.turn < pirates.nextSpawnCheckTurn) {
    if (!pirates.pressure.suppression.some(record => !Number.isFinite(record.expiresAfterRound) || record.expiresAfterRound <= state.turn)) return state;
    return {
      ...state,
      pirates: {
        ...pirates,
        pressure: {
          ...pirates.pressure,
          suppression: pirates.pressure.suppression.filter(record => Number.isFinite(record.expiresAfterRound) && record.expiresAfterRound > state.turn),
        },
      },
    };
  }

  const stage = getPirateMaritimeStage(state);
  const pressureValue = Math.min(
    PIRATE_PRESSURE.cap,
    pirates.pressure.value + calculatePiratePressureGain(state, stage),
  );
  let nextState: GameState = {
    ...state,
    pirates: {
      ...pirates,
      nextSpawnCheckTurn: state.turn + PIRATE_PRESSURE.checkInterval,
      pressure: {
        value: pressureValue,
        suppression: pirates.pressure.suppression.filter(record => isPirateSuppressionInForce(record, state.turn)),
      },
    },
  };
  if (pressureValue < PIRATE_PRESSURE.threshold) return nextState;
  const plan = choosePirateSpawn(nextState, `${seed}:${state.turn}`);
  if (!plan) return nextState;
  const pendingFactionId = `pirate-${nextState.idCounters.nextPirateFactionId ?? 1}`;
  const affectedHumanIds = deriveHumansMateriallyAffectedByPosition(
    nextState,
    plan.position,
    20,
  );
  if (
    affectedHumanIds.length > 0
    && options.spawnPolicy
    && !options.spawnPolicy.canStart(nextState, {
      threatId: `pirate:${pendingFactionId}`,
      position: { ...plan.position },
      affectedHumanIds,
    })
  ) {
    return nextState;
  }
  nextState = spawnPirateFaction(nextState, plan, bus, `${seed}:${state.turn}`);
  if (options.spawnPolicy && affectedHumanIds.length > 0) {
    nextState = reserveIndependentThreatForHumans(
      nextState,
      `pirate:${pendingFactionId}`,
      affectedHumanIds,
    );
  }
  return {
    ...nextState,
    pirates: {
      ...nextState.pirates!,
      pressure: {
        ...nextState.pirates!.pressure,
        value: pressureValue - PIRATE_PRESSURE.threshold,
      },
    },
  };
}

/**
 * Raises a real raiding deep-sea-flotilla pirate faction for a `corsair-armada` hunt crisis,
 * scaled to the target civilization's own maritime stage so it moves, raids, and fights
 * through `processPiratesForCompletedRound` instead of sitting idle.
 */
export function spawnCorsairArmadaFaction(
  state: GameState,
  targetCivId: string,
  landmassId: string,
  targetCity: City,
  foeName: string,
  rng: () => number,
): { state: GameState; factionId: PirateFactionId | null } {
  const stage = getPirateMaritimeStageForTechs(state.civilizations[targetCivId]?.techState.completed ?? []);
  const fleetSeed = `${state.gameId}:${state.turn}:${targetCity.id}:corsair-armada`;
  const oceanFleet = composePirateFleet(stage, 'raiding', fleetSeed, 'ocean');
  const fleet = oceanFleet.length > 0 ? oceanFleet : composePirateFleet(stage, 'raiding', fleetSeed);
  if (fleet.length === 0) return { state, factionId: null };

  const flagshipHull = requireIndex(fleet, 0);
  const occupied = new Set(
    Object.values(state.units)
      .filter(isUnitOccupyingMapTile)
      .map(unit => hexKey(canonicalCoord(state, unit.position))),
  );
  const cityPositions = Object.values(state.cities).map(city => city.position);
  const isCandidateTile = (terrainFilter: (terrain: string) => boolean) =>
    Object.values(state.map.tiles)
      .filter(tile => {
        if (!terrainFilter(tile.terrain)) return false;
        if (!canPirateHullSail(flagshipHull, tile.terrain)) return false;
        const canonicalKey = hexKey(canonicalCoord(state, tile.coord));
        if (occupied.has(canonicalKey)) return false;
        const nearLandmass = neighbors(state, tile.coord).some(nb => state.map.tiles[hexKey(nb)]?.regionKey === landmassId);
        if (!nearLandmass) return false;
        return cityPositions.every(pos => mapDistance(state.map, tile.coord, pos) >= 5);
      })
      .sort((a, b) => hexKey(a.coord).localeCompare(hexKey(b.coord)));

  const oceanCandidates = canPirateHullSail(flagshipHull, 'ocean')
    ? isCandidateTile(terrain => terrain === 'ocean')
    : [];
  const candidates = oceanCandidates.length > 0
    ? oceanCandidates
    : isCandidateTile(isWaterTerrain);
  if (candidates.length === 0) return { state, factionId: null };

  const flagshipTile = requireIndex(candidates, Math.floor(rng() * candidates.length));
  const flagshipCoord = canonicalCoord(state, flagshipTile.coord);
  const placed: Array<{ hull: PirateHullType; coord: HexCoord }> = [{ hull: flagshipHull, coord: flagshipCoord }];
  const usedKeys = new Set<string>([hexKey(flagshipCoord)]);

  const nearbyWater = range(state, flagshipCoord, 2)
    .map(coord => canonicalCoord(state, coord))
    .filter(coord => {
      const key = hexKey(coord);
      if (usedKeys.has(key) || occupied.has(key)) return false;
      const tile = state.map.tiles[key];
      return Boolean(tile && isWaterTerrain(tile.terrain));
    })
    // straight-line: escort spawn placement beside the armada flagship
    .sort((a, b) =>
      mapDistance(state.map, a, flagshipCoord) - mapDistance(state.map, b, flagshipCoord)
      || a.q - b.q || a.r - b.r,
    );

  for (const hull of fleet.slice(1)) {
    const coord = nearbyWater.find(candidate => {
      const key = hexKey(candidate);
      if (usedKeys.has(key)) return false;
      const tile = state.map.tiles[key];
      return Boolean(tile && canPirateHullSail(hull, tile.terrain));
    });
    if (!coord) break;
    usedKeys.add(hexKey(coord));
    placed.push({ hull, coord });
  }

  const idCounters = draftOf(state.idCounters);
  const factionNumber = idCounters.nextPirateFactionId ?? 1;
  idCounters.nextPirateFactionId = factionNumber + 1;
  const factionId = `pirate-${factionNumber}` as PirateFactionId;

  const units = { ...state.units };
  const createdUnits = placed.map(({ hull, coord }) => {
    const unit = createUnit(hull, factionId, coord, idCounters);
    units[unit.id] = unit;
    return unit;
  });
  const flagshipUnit = requireIndex(createdUnits, 0);
  const faction: PirateFactionState = {
    id: factionId,
    name: foeName,
    spawnedRound: state.turn,
    behavior: 'raiding',
    maritimeStage: stage,
    notoriety: PIRATE_NOTORIETY.raiding,
    shipIds: createdUnits.map(unit => unit.id),
    headquarters: {
      kind: 'deep-sea-flotilla',
      flagshipUnitId: flagshipUnit.id,
      relocation: { planned: null, lastRelocatedRound: null },
    },
    tributeByCiv: {},
    demandByCiv: {},
    contract: null,
    intent: {
      kind: 'raid',
      targetCivId,
      targetCityId: targetCity.id,
      leaderUnitId: flagshipUnit.id,
      mode: 'engage',
      plannedRound: state.turn,
    },
    transitionGuards: { emittedEventKeys: [] },
    blockadeStreakByCity: {},
  };
  const pirates = state.pirates ?? createEmptyPirateState();
  const nextState: GameState = {
    ...state,
    units,
    idCounters,
    pirates: {
      ...pirates,
      factions: { ...pirates.factions, [factionId]: faction },
    },
  };
  return { state: nextState, factionId };
}

/**
 * Dismisses a pirate faction unfought (e.g. a Corsair Armada sailing off when its hunted city
 * or target civilization is lost), removing its ships and intel without awarding a bounty or
 * recording a destruction history entry.
 */
export function dismissPirateFaction(
  state: GameState,
  factionId: string,
): CommandOutcome<GameState> {
  const pirates = state.pirates;
  const faction = pirates?.factions[factionId];
  if (!pirates || !faction) return { state, events: [] };

  const unitIds = new Set(faction.shipIds);
  if (faction.headquarters.kind === 'deep-sea-flotilla') {
    unitIds.add(faction.headquarters.flagshipUnitId);
  }
  const removed = removeUnits(state, unitIds, { reason: 'eliminated' });
  const { [factionId]: _removedFaction, ...factions } = pirates.factions;
  const intelByCiv = Object.fromEntries(
    Object.entries(pirates.intelByCiv).map(([civId, intel]) => {
      const { [factionId]: _removedIntel, ...nextIntel } = intel;
      return [civId, nextIntel];
    }),
  );
  return {
    state: {
      ...removed.state,
      pirates: { ...pirates, factions, intelByCiv },
    },
    events: removed.endedRoutes.map(route => ({ type: 'trade:route-ended' as const, data: route })),
  };
}

function rebuildReferencePosition(state: GameState, faction: PirateFactionState): HexCoord | null {
  if (faction.headquarters.kind === 'coastal-enclave') return faction.headquarters.position;
  const flagship = state.units[faction.headquarters.flagshipUnitId];
  if (flagship && Number.isFinite(flagship.health) && flagship.health > 0 && !flagship.transportId && !flagship.airBase) {
    return flagship.position;
  }
  return faction.shipIds
    .map(id => state.units[id])
    .find((unit): unit is Unit => Boolean(unit && Number.isFinite(unit.health) && unit.health > 0 && !unit.transportId && !unit.airBase))?.position
    ?? null;
}

function isExplorerOnlyGame(state: GameState): boolean {
  const livingHumans = Object.values(state.civilizations).filter(civ => !civ.isEliminated && civ.isHuman);
  if (livingHumans.length === 0) return state.opponentChallenge === 'explorer';
  return livingHumans.every(civ => resolveChallengeForCiv(state, civ.id) === 'explorer');
}

function withRebuildGuards(
  faction: PirateFactionState,
  nextProgress: number,
  activePauseUntil: number | undefined,
): PirateFactionState['transitionGuards'] {
  const { rebuildProgress: _p, rebuildPausedUntilRound: _r, ...restGuards } = faction.transitionGuards;
  return {
    ...restGuards,
    ...(nextProgress > 0 ? { rebuildProgress: nextProgress } : {}),
    ...(activePauseUntil !== undefined ? { rebuildPausedUntilRound: activePauseUntil } : {}),
  };
}

export function rebuildPirateFleets(
  state: GameState,
  raidFactionIds: Set<string>,
  bus: EventBus,
): GameState {
  if (!state.pirates || !Number.isFinite(state.turn)) return state;
  const explorerOnly = isExplorerOnlyGame(state);
  let nextState = state;
  for (const factionId of Object.keys(state.pirates.factions).sort()) {
    const faction = nextState.pirates?.factions[factionId];
    if (!faction || faction.transitionGuards.lastStageReinforcementRound === nextState.turn) continue;
    const activeUnits = faction.shipIds
      .map(id => nextState.units[id])
      .filter((unit): unit is Unit => Boolean(unit && Number.isFinite(unit.health) && unit.health > 0 && !unit.transportId && !unit.airBase));
    const behaviorCap = PIRATE_FLEET_SIZE_BY_BEHAVIOR[faction.behavior].max;
    const pausedUntil = faction.transitionGuards.rebuildPausedUntilRound;
    const isPaused = pausedUntil !== undefined && Number.isFinite(pausedUntil) && pausedUntil >= nextState.turn;
    const activePauseUntil = isPaused ? pausedUntil : undefined;
    const pauseExpired = pausedUntil !== undefined && (!Number.isFinite(pausedUntil) || pausedUntil < nextState.turn);

    // Full-strength fleets do not stockpile rebuild points (prevents instant whack-a-mole).
    if (activeUnits.length >= behaviorCap) {
      if (pauseExpired) {
        const nextGuards = withRebuildGuards(faction, faction.transitionGuards.rebuildProgress ?? 0, undefined);
        nextState = {
          ...nextState,
          pirates: { ...nextState.pirates!, factions: { ...nextState.pirates!.factions, [factionId]: { ...faction, transitionGuards: nextGuards } } },
        };
      }
      continue;
    }

    let enclaveDamaged = false;
    if (faction.headquarters.kind === 'coastal-enclave') {
      const ratio = faction.headquarters.maxIntegrity > 0 ? faction.headquarters.integrity / faction.headquarters.maxIntegrity : 0;
      if (ratio < PIRATE_REBUILD.criticalEnclaveThreshold) continue;
      enclaveDamaged = ratio < PIRATE_REBUILD.damagedEnclaveThreshold;
    }

    const passiveGain = enclaveDamaged || isPaused ? 0 : (explorerOnly && nextState.turn % 2 !== 0 ? 0 : PIRATE_REBUILD.passiveGainPerRound);
    const raidGain = raidFactionIds.has(factionId) ? PIRATE_REBUILD.raidBonus : 0;
    const currentProgress = Number.isFinite(faction.transitionGuards.rebuildProgress) ? Math.max(0, faction.transitionGuards.rebuildProgress!) : 0;
    let nextProgress = Math.min(PIRATE_REBUILD.threshold * 2, currentProgress + passiveGain + raidGain);
    let createdUnit: Unit | null = null;

    if (nextProgress >= PIRATE_REBUILD.threshold) {
      const reference = rebuildReferencePosition(nextState, faction);
      if (reference) {
        const stageDefinition = getPirateStageDefinition(faction.maritimeStage);
        const flotilla = faction.headquarters.kind === 'deep-sea-flotilla';
        const anchorFits = !flotilla || canPirateHullSail(stageDefinition.anchorHull, 'ocean');
        const candidateFleet = composePirateFleet(
          faction.maritimeStage,
          faction.behavior,
          `${nextState.gameId ?? 'game'}:${nextState.turn}:${factionId}:rebuild`,
          flotilla ? 'ocean' : 'any',
        );
        const preferredHull: PirateHullType | undefined = anchorFits && !activeUnits.some(unit => unit.type === stageDefinition.anchorHull)
          ? stageDefinition.anchorHull
          : candidateFleet.find(hull => hull !== stageDefinition.anchorHull) ?? candidateFleet[0];
        if (preferredHull) {
          const occupied = new Set(Object.values(nextState.units).filter(unit => !unit.transportId).map(unit => hexKey(unit.position)));
          const pool = Object.values(nextState.map.tiles)
            .filter(tile => (tile.terrain === 'coast' || tile.terrain === 'ocean') && !occupied.has(hexKey(tile.coord)) && mapDistance(nextState.map, reference, tile.coord) <= 3)
            // straight-line: spawn placement within three hexes of the reference
            .sort((a, b) => mapDistance(nextState.map, reference, a.coord) - mapDistance(nextState.map, reference, b.coord) || a.coord.q - b.coord.q || a.coord.r - b.coord.r);
          const oceanSubstitute = canPirateHullSail(stageDefinition.anchorHull, 'ocean')
            ? stageDefinition.anchorHull
            : stageDefinition.rosterWeights.find(entry => canPirateHullSail(entry.hull, 'ocean'))?.hull;
          let spawnHull: PirateHullType = preferredHull;
          let tile = pool.find(candidate => canPirateHullSail(spawnHull, candidate.terrain));
          if (!tile && oceanSubstitute && !canPirateHullSail(spawnHull, 'ocean')) {
            tile = pool.find(candidate => canPirateHullSail(oceanSubstitute, candidate.terrain));
            if (tile) spawnHull = oceanSubstitute;
          }
          if (tile) {
            const idCounters = draftOf(nextState.idCounters);
            createdUnit = createUnit(spawnHull, faction.id, tile.coord, idCounters);
            nextProgress = Math.max(0, nextProgress - PIRATE_REBUILD.threshold);
            nextState = {
              ...withUnit(nextState, createdUnit),
              idCounters,
              pirates: {
                ...nextState.pirates!,
                factions: {
                  ...nextState.pirates!.factions,
                  [factionId]: {
                    ...faction,
                    shipIds: [...activeUnits.map(unit => unit.id), createdUnit.id],
                    transitionGuards: withRebuildGuards(faction, nextProgress, activePauseUntil),
                  },
                },
              },
            };
            bus.emit('unit:created', { unit: createdUnit });
          }
        }
      }
    }

    if (!createdUnit && (nextProgress !== currentProgress || pauseExpired)) {
      nextState = {
        ...nextState,
        pirates: {
          ...nextState.pirates!,
          factions: {
            ...nextState.pirates!.factions,
            [factionId]: { ...faction, transitionGuards: withRebuildGuards(faction, nextProgress, activePauseUntil) },
          },
        },
      };
    }
  }
  return nextState;
}


