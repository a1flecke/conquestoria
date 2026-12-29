import { workingStateOf } from '@/core/working-state';
import { requireIndex } from '@/kernel/record-entry';
import { published, type EventBus } from '@/kernel/event-bus';
import type { GameState, HexCoord, HexTile, Unit } from '@/core/types';
import type { FreightVoyageCrossing } from '@/core/types/commerce';
import type { VillageOutcomeType } from '@/core/types/world';
import {
  buildMovePresentationByViewer,
  getCivCityVisionBonus,
  refreshLastSeenPresentationsForCiv,
  refreshLastSeenPresentationsForUnitMove,
  updateVisibility,
  updateVisibilityForUnitMove,
  withCivilizationContactsFromVisibility,
} from '@/domain/visibility';
import { createUnitVisionBonus } from '@/systems/civ-vision-refresh';
import { cancelInvalidNetworkPlans } from '@/domain/networks';
import { hexKey } from '@/kernel/hex-utils';
import { hasOwnKey, invariant } from '@/kernel/invariant';
import { getFreeStandingOwnedUnits, requireMajorCiv, withMajorCiv, withUnit } from '@/domain/civs';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { moveUnitWithZoneOfControl } from '@/systems/unit-low-level-move';
import { getMovementStepCost } from '@/systems/unit-movement-cost';
import {
  getOwnerCompletedTechs,
  isWorkerTaskInProgress,
  resolveUnitMoveIntent,
  type ExecuteUnitMoveOptions,
  type MovementRejection,
  type ValidatedUnitMove,
} from '@/systems/unit-movement-validation';

// #1025 MR4: validation moved to its own module so the viewer-scoped explainer can derive
// from it without an import cycle. Re-exported so every existing importer is unchanged.
export {
  isWorkerBusy,
  validateUnitMove,
  resolveUnitMoveIntent,
  getImpassableReason,
  type ValidatedUnitMove,
  type MoveResolution,
  type MovementRejection,
  type ExecuteUnitMoveOptions,
} from '@/systems/unit-movement-validation';
import { visitVillage } from '@/systems/village-system';
import { createSimulationRng } from '@/kernel/simulation-rng';
import { processWonderDiscovery } from '@/domain/wonders';
import { isNavalTransportUnit, syncTransportCargoPositions } from '@/systems/transport-system';
import { syncCarrierBasedAircraft } from '@/systems/air-base-state';
import { settleTechsCompletedSince } from '@/domain/cities';

export interface WonderDiscoveryResult {
  wonderId: string;
  position: HexCoord;
  isFirstDiscoverer: boolean;
}

export type ExecuteUnitMoveResult =
  | {
      ok: true;
      /** #1199: the resulting state. Until Task 4d this is a new object while,
       *  transitionally, the input state is also written back in place. */
      state: GameState;
      from: HexCoord;
      to: HexCoord;
      path: HexCoord[];
      revealedTiles: HexCoord[];
      discoveredWonders: WonderDiscoveryResult[];
      villageOutcome?: {
        outcome: VillageOutcomeType;
        message: string;
        position: HexCoord;
      };
      stopReason?: 'zone-of-control';
    }
  | MovementRejection;

/** `state` with the unit's job cancelled and the work it had begun on the tile gone. */
export function abandonWorkerTask(state: GameState, unitId: string): GameState {
  const unit = state.units[unitId];
  if (!unit?.workerTask) return state;
  const key = hexKey(unit.workerTask.coord);
  const tile = state.map.tiles[key];
  const units = { ...state.units, [unitId]: { ...unit, workerTask: undefined } };
  if (!tile || !isWorkerTaskInProgress(tile, unit.workerTask)) return { ...state, units };
  const cleared: HexTile = unit.workerTask.action === 'build_road'
    ? { ...tile, roadTurnsLeft: 0 }
    : { ...tile, improvement: 'none', improvementTurnsLeft: 0 };
  return { ...state, units, map: { ...state.map, tiles: { ...state.map.tiles, [key]: cleared } } };
}

function getCustomCivilizationsRef(
  stateLike: { readonly settings?: { readonly customCivilizations?: GameState['settings']['customCivilizations'] } },
): GameState['settings']['customCivilizations'] {
  return stateLike.settings?.customCivilizations;
}

function getCivCityPositions(state: GameState, civId: string): HexCoord[] {
  return state.civilizations[civId]?.cities
    .map(id => state.cities[id]?.position)
    .filter((coord): coord is HexCoord => coord !== undefined) ?? [];
}

export function executeUnitMove(
  state: GameState,
  unitId: string,
  to: HexCoord,
  options: ExecuteUnitMoveOptions,
): ExecuteUnitMoveResult {
  const resolution = resolveUnitMoveIntent(state, unitId, to, options);
  if (!resolution.ok) return resolution;
  return executeValidatedUnitMove(state, resolution.command);
}

/**
 * The raw executor. Accepts only a `ValidatedUnitMove` produced by
 * `resolveUnitMoveIntent`, so a caller structurally cannot execute an
 * unvalidated move. Every other movement executor in the codebase either calls
 * this or is a documented, source-rule-exempt special case
 * (`.claude/rules/movement-actions.md`).
 */
function assertPostMoveInvariants(
  state: GameState,
  unitId: string,
  expectedTo: HexCoord,
  wasInOwnerRoster: boolean,
): void {
  invariant(hasOwnKey(state.units, unitId), 'executeValidatedUnitMove: moved unit missing from state.units', { unitId });
  const movedUnit = requireIndex(state.units, unitId);
  const destinationKey = hexKey(movedUnit.position);
  invariant(destinationKey === hexKey(expectedTo), 'executeValidatedUnitMove: unit position disagrees with move result', {
    unitId,
    destinationKey,
    expectedKey: hexKey(expectedTo),
  });
  invariant(hasOwnKey(state.map.tiles, destinationKey), 'executeValidatedUnitMove: unit ended off map', {
    unitId,
    destinationKey,
  });
  invariant(movedUnit.movementPointsLeft >= 0, 'executeValidatedUnitMove: negative movementPointsLeft', {
    unitId,
    movementPointsLeft: movedUnit.movementPointsLeft,
  });
  if (wasInOwnerRoster) {
    invariant(
      state.civilizations[movedUnit.owner]?.units.includes(unitId) === true,
      'executeValidatedUnitMove: owner roster lost moved unit',
      { unitId, owner: movedUnit.owner },
    );
  }
  if (movedUnit.cargoUnitIds?.length) {
    for (const cargoId of movedUnit.cargoUnitIds) {
      invariant(
        hasOwnKey(state.units, cargoId) && hexKey(requireIndex(state.units, cargoId).position) === destinationKey,
        'executeValidatedUnitMove: cargo position desynchronized from transport',
        { unitId, cargoId, destinationKey },
      );
    }
  }
}

/**
 * Follow executed movement only. Entering a channel and backing out is not a crossing.
 * Once this load completes a crossing, later movement cannot replace its historical attribution.
 */
function recordFreightPassageTravel(state: GameState, unit: Unit, executedPath: readonly HexCoord[]): GameState {
  if (!unit.committedToRouteId || unit.routeDirection !== 'inbound' || !state.marketplace) return state;
  const route = state.marketplace.tradeRoutes.find(candidate => candidate.id === unit.committedToRouteId);
  const manifest = route?.manifest;
  const voyage = manifest?.freightVoyage;
  if (!route || !manifest || !voyage || voyage.crossing?.crossed
    || manifest.carrierUnitId !== unit.id || manifest.ownerCivId !== unit.owner) return state;

  let crossing: FreightVoyageCrossing | undefined = voyage.crossing;
  for (let step = 1; step < executedPath.length; step++) {
    const from = hexKey(requireIndex(executedPath, step - 1));
    const to = hexKey(requireIndex(executedPath, step));
    if (crossing) {
      const passage = state.map.tiles[from]?.freightPassage;
      if (from === crossing.passageHex && passage?.id === crossing.passageId && to === crossing.exitHex) {
        crossing = { ...crossing, crossed: true };
        break;
      }
      crossing = undefined;
    }

    const passage = state.map.tiles[to]?.freightPassage;
    if (!passage) continue;
    const [first, second] = passage.approaches;
    const firstKey = hexKey(first);
    const secondKey = hexKey(second);
    if (from !== firstKey && from !== secondKey) continue;
    crossing = {
      passageId: passage.id,
      passageOwnerCivId: passage.ownerId,
      passageHex: to,
      exitHex: from === firstKey ? secondKey : firstKey,
      crossed: false,
    };
  }
  if (crossing === voyage.crossing) return state;
  const recorded = { ...route, manifest: { ...manifest, freightVoyage: { ...voyage, crossing } } };
  return {
    ...state,
    marketplace: {
      ...state.marketplace,
      tradeRoutes: state.marketplace.tradeRoutes.map(candidate => candidate.id === route.id ? recorded : candidate),
    },
  };
}

export interface PostStepVisibilityResult {
  readonly state: GameState;
  readonly revealedTiles: HexCoord[];
  readonly discoveredWonders: WonderDiscoveryResult[];
}

interface PostStepMoveReuse {
  readonly preMoveState: GameState;
  readonly unitId: string;
  readonly from: HexCoord;
  readonly to: HexCoord;
}

/**
 * Single shared post-step visibility, last-seen, contact, wonder discovery, and tech-reward
 * settlement helper (#2461 M2.2, coordinated with #2450). Called once per committed major-civ
 * move or disembarkation step; never duplicated in callers or invoked on rejections/world moves.
 */
export function applyPostStepVisibilityAndDiscovery(
  state: GameState,
  civId: string,
  bus?: EventBus,
  techsBeforeRewards?: readonly string[],
  moveReuse?: PostStepMoveReuse,
): PostStepVisibilityResult {
  let nextState = state;
  const baselineTechs = techsBeforeRewards ?? [...(nextState.civilizations[civId]?.techState.completed ?? [])];
  const civForVision = requireMajorCiv(nextState.civilizations, civId, 'applyPostStepVisibilityAndDiscovery');
  const movedForVision = moveReuse ? nextState.units[moveReuse.unitId] : undefined;
  const visibilityResult = moveReuse && movedForVision
    ? updateVisibilityForUnitMove(
        civForVision.visibility,
        movedForVision,
        () => getFreeStandingOwnedUnits(nextState, civId),
        nextState.map,
        () => getCivCityPositions(nextState, civId),
        createUnitVisionBonus(nextState, civId),
        getCivCityVisionBonus(nextState, civId),
        {
          civId,
          movedUnitId: moveReuse.unitId,
          preMoveUnitsRef: moveReuse.preMoveState.units,
          postMoveUnitsRef: nextState.units,
          citiesRef: nextState.cities,
          civCitiesRef: civForVision.cities,
          completedTechsRef: civForVision.techState.completed,
          builtNationalProjectsRef: nextState.builtNationalProjects,
          era: nextState.era,
          turn: nextState.turn,
          autonomyForCivRef: nextState.autonomyByCiv?.[civId],
          lunarGatewayOwner: nextState.completedLegendaryWonders?.['lunar-gateway']?.ownerId,
          civType: civForVision.civType,
          customCivilizationsRef: getCustomCivilizationsRef(nextState),
          isEliminated: Boolean(civForVision.isEliminated),
        },
      )
    : updateVisibility(
        civForVision.visibility,
        getFreeStandingOwnedUnits(nextState, civId),
        nextState.map,
        getCivCityPositions(nextState, civId),
        createUnitVisionBonus(nextState, civId),
        getCivCityVisionBonus(nextState, civId),
      );
  nextState = withMajorCiv(nextState, civId, current => ({
    ...current,
    visibility: visibilityResult.visibility,
  }));
  nextState = moveReuse
    ? refreshLastSeenPresentationsForUnitMove(
        moveReuse.preMoveState,
        nextState,
        civId,
        moveReuse.unitId,
        moveReuse.from,
        moveReuse.to,
        visibilityResult,
      )
    : refreshLastSeenPresentationsForCiv(nextState, civId, visibilityResult);
  const revealedTiles = visibilityResult.newlyRevealed;
  const synced = withCivilizationContactsFromVisibility(nextState, civId);
  nextState = synced.state;
  for (const contact of synced.contacts) {
    bus?.emit('civilization:first-contact', contact);
  }
  if (revealedTiles.length > 0) {
    bus?.emit('fog:revealed', { tiles: revealedTiles });
  }

  const discoveredWonders: WonderDiscoveryResult[] = [];
  for (const revealedCoord of revealedTiles) {
    const revealedTile = nextState.map.tiles[hexKey(revealedCoord)];
    if (!revealedTile?.wonder) {
      continue;
    }
    const rewarded = workingStateOf(nextState);
    const isFirstDiscoverer = processWonderDiscovery(rewarded, civId, revealedTile.wonder);
    nextState = rewarded;
    const discovery = {
      wonderId: revealedTile.wonder,
      position: revealedCoord,
      isFirstDiscoverer,
    };
    discoveredWonders.push(discovery);
    bus?.emit('wonder:discovered', {
      civId,
      wonderId: revealedTile.wonder,
      position: revealedCoord,
      isFirstDiscoverer,
    });
  }
  nextState = published(bus, settleTechsCompletedSince(baselineTechs, nextState, civId));
  return { state: nextState, revealedTiles, discoveredWonders };
}

export function executeValidatedUnitMove(
  state: GameState,
  command: ValidatedUnitMove,
): ExecuteUnitMoveResult {
  const { unitId, options } = command;
  const unit = requireIndex(state.units, unitId);
  const wasInOwnerRoster = state.civilizations[unit.owner]?.units.includes(unitId) === true;
  const from = { ...unit.position };
  const movePath = command.path;
  let moved = unit;
  let stopReason: 'zone-of-control' | undefined;
  const executedPath = [from];
  const movementContext = {
    completedTechs: getOwnerCompletedTechs(state, unit.owner),
    freightPassageVisibility: state.civilizations[unit.owner]?.visibility,
  };
  for (const step of movePath.slice(1)) {
    const cost = getMovementStepCost(moved, state.map, moved.position, step, movementContext);
    const movement = moveUnitWithZoneOfControl(state, moved, step, cost);
    moved = movement.unit;
    executedPath.push(step);
    if (movement.stopped) {
      stopReason = 'zone-of-control';
      break;
    }
  }
  const actualTo = moved.position;
  const presentationByViewer = buildMovePresentationByViewer(state, unit, executedPath);
  let nextState: GameState = withUnit(state, moved);
  // #1807 one-shot: a reposition spends the Seize grant's attack permission. This is the
  // grant's only `.spent` write — every attack path already zeroes the granted movement
  // itself — and it is what keeps §19's budget "reposition, or make another legal attack"
  // exclusive: after the granted reposition (including a first half-cost road step),
  // `canSpendUnitAction` refuses the attack. The marker itself survives every spend:
  // battle/capture attribution reads it whether or not it is spent.
  const grant = unit.seizeGrantedBy;
  if (grant && grant.turn === state.turn && grant.spent !== true) {
    nextState = withUnit(nextState, { ...moved, seizeGrantedBy: { ...grant, spent: true } });
  }
  nextState = recordFreightPassageTravel(nextState, moved, executedPath);
  // #1693: every naval transport hull carries its cargo, not only the plain 'transport'. Testing the type name
  // left a Carrack, Galleon, Steamship or Troop Transport sailing away from cargo still recorded at its old tile.
  if (isNavalTransportUnit(unit)) {
    nextState = syncTransportCargoPositions(nextState, unitId);
  }
  // #582: any carrier-family hull, not just plain 'carrier' -- a moving
  // Supercarrier must also carry its based aircraft along with it.
  if (UNIT_DEFINITIONS[unit.type].carrierDeckCapacity != null) {
    nextState = syncCarrierBasedAircraft(nextState, unitId);
  }
  nextState = { ...nextState, autonomyByCiv: cancelInvalidNetworkPlans(nextState).state.autonomyByCiv };
  options.bus?.emit('unit:move', {
    unitId,
    from,
    to: actualTo,
    path: executedPath,
    presentationByViewer,
  });

  if (options.actor === 'world') {
    assertPostMoveInvariants(nextState, unitId, actualTo, wasInOwnerRoster);
    return {
      ok: true,
      state: nextState,
      from,
      to: actualTo,
      path: executedPath,
      revealedTiles: [],
      discoveredWonders: [],
      stopReason,
    };
  }

  // A village or a first natural-wonder discovery can finish a tech; it is settled below like a researched one.
  const techsBeforeRewards = [...(nextState.civilizations[options.civId]?.techState.completed ?? [])];
  let villageOutcome: Extract<ExecuteUnitMoveResult, { ok: true }>['villageOutcome'];
  const villageAtDestination = Object.values(nextState.tribalVillages).find(village => hexKey(village.position) === hexKey(actualTo));
  if (villageAtDestination) {
    // #983: was `turn*16807 + unit.id.charCodeAt(0)` -- every normal unit id
    // starts with 'unit-', so charCodeAt(0) was 117 for every unit in the
    // game, and gameId was missing entirely; the village's own identity was
    // never in the seed either. No ordinal is needed: a village is deleted on
    // visit (village-system.ts), so (turn, villageId, unitId) can only ever
    // occur once.
    const villageRng = createSimulationRng(nextState, { domain: 'village-visit', actorId: unit.id, targetId: villageAtDestination.id });
    const visited = workingStateOf(nextState);
    const result = visitVillage(visited, villageAtDestination.id, requireIndex(nextState.units, unitId), villageRng);
    nextState = visited;
    villageOutcome = {
      outcome: result.outcome,
      message: result.message,
      position: villageAtDestination.position,
    };
    options.bus?.emit('village:visited', {
      civId: options.civId,
      position: villageAtDestination.position,
      outcome: result.outcome,
      message: result.message,
    });
  }

  const sight = applyPostStepVisibilityAndDiscovery(
    nextState,
    options.civId,
    options.bus,
    techsBeforeRewards,
    !villageOutcome ? { preMoveState: state, unitId, from, to: actualTo } : undefined,
  );
  nextState = sight.state;
  const { revealedTiles, discoveredWonders } = sight;
  assertPostMoveInvariants(nextState, unitId, actualTo, wasInOwnerRoster);

  return {
    ok: true,
    state: nextState,
    from,
    to: actualTo,
    path: executedPath,
    revealedTiles,
    discoveredWonders,
    villageOutcome,
    stopReason,
  };
}
