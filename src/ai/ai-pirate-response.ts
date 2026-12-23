import { requireIndex } from '@/systems/record-entry';
import type { EventBus } from '@/core/event-bus';
import type { GameState, HexCoord, PersonalityTraits, Unit } from './ai-perception';
import { mapDistance, mapNeighbors, hexKey } from '@/systems/hex-utils';
import {
  createOperationalRouting,
  getKnownOperationalRange,
  getKnownPathMap,
  getOperationalRoute,
  knownBlockedHexKeys,
} from './ai-operational-routing';
import { UNIT_DEFINITIONS } from '@/systems/unit-definitions';
import { executeUnitMove } from '@/systems/unit-movement-system';
import { getMovementRangeDetails } from '@/systems/unit-movement-queries';
import { findPathToCity } from '@/systems/unit-pathfinding';
import { getVisibility } from '@/systems/fog-of-war';
import { deterministicCombatSeed, resolveCombat } from '@/systems/combat-system';
import { resolveUnitVsUnitAttack } from '@/systems/attack-targeting';
import { buildCombatContextForDefender } from '@/systems/combat-context';
import { applyCombatOutcomeToState } from '@/systems/combat-reward-system';
import { resolveCivDefinition } from '@/systems/civ-registry';
import { resolveCombatEra } from '@/systems/era-resolution';
import { payPirateTribute, hirePirateFlotilla, getEnclaveAssaultPreview, assaultPirateEnclave } from '@/systems/pirate-actions';
import { getPirateWatersPresentation, type PirateFactionPresentation } from '@/systems/pirate-presentation';
import { derivePirateBlockades } from '@/systems/pirate-behavior';
import { buildCombatPresentation } from '@/systems/viewer-event-presentation';
import { emitMinorCivQuestTransitions } from '@/systems/quest-chain-system';
import { isAIHostileOwner } from './ai-hostility';

function getPersonality(state: GameState, civType: string): PersonalityTraits {
  const def = resolveCivDefinition(state, civType);
  return def?.personality ?? {
    traits: [],
    warLikelihood: 0.5,
    diplomacyFocus: 0.5,
    expansionDrive: 0.5,
  };
}

export function personalitySafe(state: GameState, civId: string): PersonalityTraits {
  return getPersonality(state, state.civilizations[civId]?.civType ?? 'generic');
}

function isCombatWarship(unit: Unit): boolean {
  const definition = UNIT_DEFINITIONS[unit.type];
  return definition?.domain === 'naval' && definition.strength > 0 && definition.cargoCapacity === undefined;
}

function moveWarshipToward(state: GameState, civId: string, unit: Unit, target: HexCoord, bus: EventBus): GameState {
  const routing = createOperationalRouting();
  const visibility = state.civilizations[civId]?.visibility;
  const hasFog = getVisibility(visibility, unit.position) !== 'unexplored';
  const blocked = knownBlockedHexKeys(state, unit, routing).keys;
  const route = hasFog
    ? getOperationalRoute(state, unit, target, routing)
    : findPathToCity(unit.position, target, state.map, 'naval', { unit, blockedHexKeys: blocked });
  const range = (hasFog ? getKnownOperationalRange(state, unit, routing) : getMovementRangeDetails(state, unit.id).reachable)
    .filter(coord => !blocked.has(hexKey(coord)));

  let bestCoord: HexCoord | undefined;
  if (route && route.length > 1) {
    const progressByKey = new Map(route.slice(1).map((coord, index) => [hexKey(coord), index + 1]));
    bestCoord = range
      .map(coord => ({ coord, progress: progressByKey.get(hexKey(coord)) ?? 0 }))
      .filter(candidate => candidate.progress > 0)
      .sort((left, right) => right.progress - left.progress
        || left.coord.q - right.coord.q || left.coord.r - right.coord.r)[0]?.coord;
  } else if (hasFog) {
    const knownMap = getKnownPathMap(state, civId, routing);
    const hasUnexploredWaterFrontier = Object.values(knownMap.tiles).some(tile =>
      (tile.terrain === 'coast' || tile.terrain === 'ocean')
      && mapNeighbors(state.map, tile.coord).some(neighbor => getVisibility(visibility, neighbor) === 'unexplored'));
    if (hasUnexploredWaterFrontier) {
      const startDist = mapDistance(state.map, unit.position, target);
      bestCoord = range
        .map(coord => ({ coord, dist: mapDistance(state.map, coord, target) }))
        .filter(candidate => candidate.dist < startDist)
        .sort((left, right) => left.dist - right.dist
          || left.coord.q - right.coord.q || left.coord.r - right.coord.r)[0]?.coord;
    }
  }
  if (!bestCoord) return state;
  const next = structuredClone(state);
  const result = executeUnitMove(next, unit.id, bestCoord, { actor: 'ai', civId, bus });
  return result.ok ? result.state : state;
}

function isFavorablePirateFight(attacker: Unit, defender: Unit): boolean {
  const attackerStrength = (UNIT_DEFINITIONS[attacker.type]?.strength ?? 0) * attacker.health / 100;
  const defenderStrength = (UNIT_DEFINITIONS[defender.type]?.strength ?? 0) * defender.health / 100;
  return attackerStrength >= defenderStrength * 1.15;
}

function activeBlockadeFactionIds(state: GameState, civId: string): Set<string> {
  return new Set(derivePirateBlockades(state)
    .filter(blockade => blockade.victimCivId === civId)
    .map(blockade => blockade.factionId));
}

function shouldAiAvoidPirateFaction(state: GameState, civId: string, factionId: string): boolean {
  return !isAIHostileOwner(state, civId, factionId);
}

function knownPirateResponseUnitIds(
  state: GameState,
  civId: string,
  factionPresentations: PirateFactionPresentation[],
): Set<string> {
  return new Set(factionPresentations
    .filter(faction => !shouldAiAvoidPirateFaction(state, civId, faction.factionId))
    .flatMap(faction => faction.observedUnitIds));
}

function choosePirateGoal(
  state: GameState,
  civId: string,
  factionPresentations: PirateFactionPresentation[],
  warship: Unit,
): HexCoord | null {
  const headquarters = factionPresentations
    .filter(faction => !shouldAiAvoidPirateFaction(state, civId, faction.factionId))
    .filter(faction => faction.headquarters?.current && faction.headquarters.kind === 'coastal-enclave')
    .filter(faction => !faction.observedUnitIds.some(unitId => {
      return Object.hasOwn(state.units, unitId)
        && mapDistance(state.map, requireIndex(state.units, unitId).position, faction.headquarters!.position) === 1;
    }))
    .map(faction => faction.headquarters!.position)
    .sort((left, right) => mapDistance(state.map, warship.position, left) - mapDistance(state.map, warship.position, right))[0];
  if (headquarters) return headquarters;

  const blockadeShip = factionPresentations
    .filter(faction => !shouldAiAvoidPirateFaction(state, civId, faction.factionId))
    // besieging (#522) is included here -- without it, an AI civ's counter-pirate
    // warships would never be directed at the single most dangerous pirate threat.
    .filter(faction => faction.behavior === 'blockading' || faction.behavior === 'besieging')
    .flatMap(faction => faction.observedUnitIds)
    .map(unitId => state.units[unitId])
    .filter((unit): unit is Unit => Boolean(unit))
    .sort((left, right) => mapDistance(state.map, warship.position, left.position) - mapDistance(state.map, warship.position, right.position))[0];
  if (blockadeShip) return blockadeShip.position;

  const loadedTransport = state.civilizations[civId]?.units
    .map(unitId => state.units[unitId])
    .filter((unit): unit is Unit => Boolean(unit?.cargoUnitIds?.length))
    .sort((left, right) => mapDistance(state.map, warship.position, left.position) - mapDistance(state.map, warship.position, right.position))[0];
  return loadedTransport?.position ?? null;
}

export function applyPirateAiResponse(state: GameState, civId: string, bus: EventBus): GameState {
  const civ = state.civilizations[civId];
  const presentation = getPirateWatersPresentation(state, civId);
  if (!civ || !presentation.available) return state;
  let nextState = state;
  const blockadingFactionIds = activeBlockadeFactionIds(nextState, civId);

  for (const faction of presentation.factions) {
    if (blockadingFactionIds.has(faction.factionId) && faction.tributeQuote.available) {
      const tribute = payPirateTribute(nextState, faction.factionId, civId);
      if (tribute.success) nextState = tribute.state;
    }
  }

  const afterTribute = getPirateWatersPresentation(nextState, civId);
  for (const faction of afterTribute.factions) {
    const target = faction.contractTargets.find(candidate => civ.diplomacy.atWarWith.includes(candidate.civId));
    if (!target || requireIndex(nextState.civilizations, civId).gold < target.cost * 2) continue;
    const hired = hirePirateFlotilla(nextState, faction.factionId, civId, target.civId);
    if (hired.success) {
      nextState = hired.state;
      break;
    }
  }

  const currentPresentation = getPirateWatersPresentation(nextState, civId);
  const knownPirateUnitIds = knownPirateResponseUnitIds(nextState, civId, currentPresentation.factions);
  const warshipIds = requireIndex(nextState.civilizations, civId).units.filter(unitId => {
    const unit = nextState.units[unitId];
    return Boolean(unit && isCombatWarship(unit) && !unit.hasActed && unit.movementPointsLeft > 0);
  });

  for (const unitId of warshipIds) {
    const warship = nextState.units[unitId];
    if (!warship) continue;
    const adjacentPirate = [...knownPirateUnitIds]
      .map(pirateUnitId => nextState.units[pirateUnitId])
      .filter((unit): unit is Unit => !!unit && mapDistance(nextState.map, warship.position, unit.position) === 1)
      .filter(unit => isFavorablePirateFight(warship, unit))
      // #1219: favourability is only a preference. Whether this warship may fight this ship is the canonical
      // unit-vs-unit legality (domain, profile, action points, visibility, and being the tile's defender),
      // evaluated here against the same state the fight below resolves on.
      .filter(unit => resolveUnitVsUnitAttack(nextState, warship, unit, { viewerId: civId, requireVisibility: true }).ok)
      .sort((left, right) => left.id.localeCompare(right.id))[0];
    if (adjacentPirate) {
      const seed = deterministicCombatSeed(nextState.gameId, nextState.turn, warship.id, adjacentPirate.id);
      const combat = resolveCombat(
        warship,
        adjacentPirate,
        nextState.map,
        seed,
        buildCombatContextForDefender(nextState, warship, adjacentPirate),
        resolveCombatEra(nextState, warship, adjacentPirate),
        nextState,
      );
      const combatPresentation = buildCombatPresentation(nextState, combat, warship, adjacentPirate);
      const applied = applyCombatOutcomeToState(nextState, combat, seed, bus);
      nextState = applied.state;
      emitMinorCivQuestTransitions(bus, applied.questTransitions);
      bus.emit('combat:resolved', {
        result: combat,
        ...combatPresentation,
        attackerCaptureKind: applied.attackerCaptureKind,
        defenderCaptureKind: applied.defenderCaptureKind,
      });
      for (const reward of applied.rewards) bus.emit('combat:reward-earned', { reward });
      continue;
    }

    const assaultFaction = currentPresentation.factions.find(faction =>
      !shouldAiAvoidPirateFaction(nextState, civId, faction.factionId)
      &&
      faction.headquarters?.current
      && faction.headquarters.kind === 'coastal-enclave'
      && getEnclaveAssaultPreview(nextState, faction.factionId, unitId).available,
    );
    if (assaultFaction) {
      const assault = assaultPirateEnclave(nextState, assaultFaction.factionId, unitId);
      if (assault.success) nextState = assault.state;
      continue;
    }

    const currentWarship = nextState.units[unitId];
    if (!currentWarship) continue;
    const goal = choosePirateGoal(nextState, civId, currentPresentation.factions, currentWarship);
    if (goal) nextState = moveWarshipToward(nextState, civId, currentWarship, goal, bus);
  }
  return nextState;
}

