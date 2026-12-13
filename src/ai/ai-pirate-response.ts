import type { EventBus } from '@/core/event-bus';
import type { GameState, HexCoord, PersonalityTraits, Unit } from './ai-perception';
import { hexDistance, hexKey, wrappedHexDistance } from '@/systems/hex-utils';
import { createOperationalRouting, knownBlockedHexKeys } from './ai-operational-routing';
import { UNIT_DEFINITIONS } from '@/systems/unit-definitions';
import { executeUnitMove } from '@/systems/unit-movement-system';
import { deterministicCombatSeed, resolveCombat } from '@/systems/combat-system';
import { resolveUnitVsUnitAttack } from '@/systems/attack-targeting';
import { buildCombatContextForDefender } from '@/systems/combat-context';
import { applyCombatOutcomeToState } from '@/systems/combat-reward-system';
import { resolveCivDefinition } from '@/systems/civ-registry';
import { resolveCombatEra } from '@/systems/era-resolution';
import { getMovementRangeDetails } from '@/systems/unit-movement-queries';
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

function pirateDistance(state: GameState, from: HexCoord, to: HexCoord): number {
  return state.map.wrapsHorizontally
    ? wrappedHexDistance(from, to, state.map.width)
    : hexDistance(from, to);
}

function isCombatWarship(unit: Unit): boolean {
  const definition = UNIT_DEFINITIONS[unit.type];
  return definition?.domain === 'naval' && definition.strength > 0 && definition.cargoCapacity === undefined;
}

function moveWarshipToward(state: GameState, civId: string, unit: Unit, target: HexCoord, bus: EventBus): GameState {
  const range = getMovementRangeDetails(state, unit.id).reachable;
  // The range also contains adjacent assault targets. A declined fight
  // must not turn into an attempt to sail through the defending ship.
  const blocked = knownBlockedHexKeys(state, unit, createOperationalRouting()).keys;
  const best = range
    .filter(coord => !blocked.has(hexKey(coord)))
    .map(coord => ({ coord, distance: pirateDistance(state, coord, target) }))
    .filter(candidate => candidate.distance < pirateDistance(state, unit.position, target))
    .sort((left, right) => left.distance - right.distance
      || left.coord.q - right.coord.q || left.coord.r - right.coord.r)[0];
  if (!best) return state;
  // #1025: route through the canonical movement resolver rather than mutating
  // position via the low-level mover — the destination already came from the
  // canonical reachable set, so this only formalises the contract (and picks up
  // visibility/discovery side effects the raw mutation skipped). Thread `bus` so
  // the resulting mutations (fog reveal, first-contact) match their events, the
  // same as every other executeUnitMove call in this file.
  const next = structuredClone(state);
  const result = executeUnitMove(next, unit.id, best.coord, { actor: 'ai', civId, bus });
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
      const ship = state.units[unitId];
      return Boolean(ship && pirateDistance(state, ship.position, faction.headquarters!.position) === 1);
    }))
    .map(faction => faction.headquarters!.position)
    .sort((left, right) => pirateDistance(state, warship.position, left) - pirateDistance(state, warship.position, right))[0];
  if (headquarters) return headquarters;

  const blockadeShip = factionPresentations
    .filter(faction => !shouldAiAvoidPirateFaction(state, civId, faction.factionId))
    // besieging (#522) is included here -- without it, an AI civ's counter-pirate
    // warships would never be directed at the single most dangerous pirate threat.
    .filter(faction => faction.behavior === 'blockading' || faction.behavior === 'besieging')
    .flatMap(faction => faction.observedUnitIds)
    .map(unitId => state.units[unitId])
    .filter((unit): unit is Unit => Boolean(unit))
    .sort((left, right) => pirateDistance(state, warship.position, left.position) - pirateDistance(state, warship.position, right.position))[0];
  if (blockadeShip) return blockadeShip.position;

  const loadedTransport = state.civilizations[civId]?.units
    .map(unitId => state.units[unitId])
    .filter((unit): unit is Unit => Boolean(unit?.cargoUnitIds?.length))
    .sort((left, right) => pirateDistance(state, warship.position, left.position) - pirateDistance(state, warship.position, right.position))[0];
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
    if (!target || nextState.civilizations[civId].gold < target.cost * 2) continue;
    const hired = hirePirateFlotilla(nextState, faction.factionId, civId, target.civId);
    if (hired.success) {
      nextState = hired.state;
      break;
    }
  }

  const currentPresentation = getPirateWatersPresentation(nextState, civId);
  const knownPirateUnitIds = knownPirateResponseUnitIds(nextState, civId, currentPresentation.factions);
  const warshipIds = nextState.civilizations[civId].units.filter(unitId => {
    const unit = nextState.units[unitId];
    return Boolean(unit && isCombatWarship(unit) && !unit.hasActed && unit.movementPointsLeft > 0);
  });

  for (const unitId of warshipIds) {
    let warship = nextState.units[unitId];
    if (!warship) continue;
    const adjacentPirate = [...knownPirateUnitIds]
      .map(pirateUnitId => nextState.units[pirateUnitId])
      .filter((unit): unit is Unit => Boolean(unit) && pirateDistance(nextState, warship.position, unit.position) === 1)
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

    warship = nextState.units[unitId];
    if (!warship) continue;
    const goal = choosePirateGoal(nextState, civId, currentPresentation.factions, warship);
    if (goal) nextState = moveWarshipToward(nextState, civId, warship, goal, bus);
  }
  return nextState;
}

