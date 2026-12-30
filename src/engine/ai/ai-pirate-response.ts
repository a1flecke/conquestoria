import { requireIndex } from '@/kernel/record-entry';
import type { EventBus } from '@/kernel/event-bus';
import type { GameState, HexCoord, PersonalityTraits, Unit } from './ai-perception';
import { mapDistance, mapNeighbors, hexKey } from '@/kernel/hex-utils';
import {
  createOperationalRouting,
  getKnownOperationalRange,
  getKnownPathMap,
  getOperationalRoute,
  knownBlockedHexKeys,
} from './ai-operational-routing';
import { nearestSeaTarget } from './ai-known-sea';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { dispatchEngineMove } from '@/engine/commands';
import { getMovementRangeDetails } from '@/systems/unit-movement-queries';
import { findPathToCity } from '@/systems/unit-pathfinding';
import { buildCombatPresentation, getVisibility } from '@/domain/visibility';
import { deterministicCombatSeed, resolveCombat } from '@/systems/combat-system';
import { resolveUnitVsUnitAttack } from '@/systems/attack-targeting';
import { buildCombatContextForDefender } from '@/systems/combat-context';
import { applyCombatOutcomeToState } from '@/systems/combat-reward-system';
import { resolveCombatEra } from '@/domain/research';
import { payPirateTribute, hirePirateFlotilla, getEnclaveAssaultPreview, assaultPirateEnclave } from '@/systems/pirate-actions';
import { getPirateWatersPresentation, type PirateFactionPresentation } from '@/systems/pirate-presentation';
import { derivePirateBlockades } from '@/systems/pirate-behavior';
import { emitMinorCivQuestTransitions } from '@/systems/quest-chain-system';
import { isAIHostileOwner } from './ai-hostility';
import { getPersonality } from './ai-personality';
import { requireMajorCiv } from '@/domain/civs';
import { openGoldBudget } from './ai-gold-budget';

export function personalitySafe(state: GameState, civId: string): PersonalityTraits {
  return getPersonality(state, state.civilizations[civId]?.civType ?? 'generic');
}

function isCombatWarship(unit: Unit): boolean {
  const definition = UNIT_DEFINITIONS[unit.type];
  return definition.domain === 'naval' && definition.strength > 0 && definition.cargoCapacity === undefined;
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
        // straight-line: every tile here is one the ship can reach this turn, sailing toward unexplored water
        .sort((left, right) => left.dist - right.dist
          || left.coord.q - right.coord.q || left.coord.r - right.coord.r)[0]?.coord;
    }
  }
  if (!bestCoord) return state;
  const result = dispatchEngineMove(state, { actor: { kind: 'ai', civId }, unitId: unit.id, to: bestCoord, bus });
  return result.ok ? result.state : state;
}

function isFavorablePirateFight(attacker: Unit, defender: Unit): boolean {
  const attackerStrength = (UNIT_DEFINITIONS[attacker.type].strength) * attacker.health / 100;
  const defenderStrength = (UNIT_DEFINITIONS[defender.type].strength) * defender.health / 100;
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
  const headquarters: { position: HexCoord }[] = factionPresentations
    .filter(faction => !shouldAiAvoidPirateFaction(state, civId, faction.factionId))
    .filter(faction => faction.headquarters?.current && faction.headquarters.kind === 'coastal-enclave')
    .filter(faction => !faction.observedUnitIds.some(unitId => {
      return Object.hasOwn(state.units, unitId)
        && mapDistance(state.map, requireIndex(state.units, unitId).position, faction.headquarters!.position) === 1;
    }))
    .map(faction => ({ position: faction.headquarters!.position }));

  const blockadeShips = factionPresentations
    .filter(faction => !shouldAiAvoidPirateFaction(state, civId, faction.factionId))
    // besieging (#522) is included here -- without it, an AI civ's counter-pirate
    // warships would never be directed at the single most dangerous pirate threat.
    .filter(faction => faction.behavior === 'blockading' || faction.behavior === 'besieging')
    .flatMap(faction => faction.observedUnitIds)
    .map(unitId => state.units[unitId])
    .filter((unit): unit is Unit => Boolean(unit));

  const loadedTransports = (state.civilizations[civId]?.units ?? [])
    .map(unitId => state.units[unitId])
    .filter((unit): unit is Unit => Boolean(unit?.cargoUnitIds?.length));
  const tiers = [headquarters, blockadeShips, loadedTransports];
  if (tiers.every(tier => tier.length === 0)) return null;
  const map = getKnownPathMap(state, civId, createOperationalRouting());
  return nearestSeaTarget(map, warship.position, tiers)?.position ?? null;
}

/** `heldUnitIds` are the ships that have something else to do, such as sailing home. */
export function applyPirateAiResponse(
  state: GameState, civId: string, bus: EventBus, heldUnitIds: ReadonlySet<string> = new Set(),
): GameState {
  const civ = state.civilizations[civId];
  const presentation = getPirateWatersPresentation(state, civId);
  if (!civ || civ.isEliminated || !presentation.available) return state;
  let nextState = state;
  const blockadingFactionIds = activeBlockadeFactionIds(nextState, civId);

  for (const faction of presentation.factions) {
    if (blockadingFactionIds.has(faction.factionId) && faction.tributeQuote.available) {
      const tribute = payPirateTribute(nextState, faction.factionId, civId);
      if (tribute.ok) nextState = tribute.state;
    }
  }

  const afterTribute = getPirateWatersPresentation(nextState, civId);
  for (const faction of afterTribute.factions) {
    const target = faction.contractTargets.find(candidate =>
      civ.diplomacy.atWarWith.includes(candidate.civId)
      || nextState.civilizations[candidate.civId]?.diplomacy.atWarWith.includes(civId) === true);
    if (!target || requireMajorCiv(nextState.civilizations, civId, 'applyPirateAiResponse').gold < target.cost * 2
      || !openGoldBudget(civId).affords(nextState, target.cost, 'pirate-hire')) continue;
    const hired = hirePirateFlotilla(nextState, faction.factionId, civId, target.civId);
    if (hired.ok) {
      nextState = hired.state;
      break;
    }
  }

  const currentPresentation = getPirateWatersPresentation(nextState, civId);
  const knownPirateUnitIds = knownPirateResponseUnitIds(nextState, civId, currentPresentation.factions);
  const warshipIds = requireMajorCiv(nextState.civilizations, civId, 'applyPirateAiResponse').units.filter(unitId => {
    const unit = nextState.units[unitId];
    return Boolean(
      unit
      && Number.isFinite(unit.health)
      && unit.health > 0
      && !heldUnitIds.has(unitId)
      && isCombatWarship(unit)
      && !unit.hasActed
      && unit.movementPointsLeft > 0,
    );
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
      if (assault.ok) nextState = assault.state;
      continue;
    }

    const currentWarship = nextState.units[unitId];
    if (!currentWarship) continue;
    const goal = choosePirateGoal(nextState, civId, currentPresentation.factions, currentWarship);
    if (goal) nextState = moveWarshipToward(nextState, civId, currentWarship, goal, bus);
  }
  return nextState;
}

