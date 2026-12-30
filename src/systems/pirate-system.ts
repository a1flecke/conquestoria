import { entryOf } from '@/kernel/record-entry';
import { compareCanonicalKey } from '@/kernel/canonical-serialization';
import { draftOf } from '@/kernel/immutability';
import { requireIndex } from '@/kernel/record-entry';
import type { EventBus } from '@/kernel/event-bus';
import type { CombatResult, GameState, HexCoord, Unit } from '@/core/types';
import type { PirateFactionState } from '@/core/pirate-state';
import { isMajorCivOwner } from '@/kernel/owner-kind';
import { resolveCivilizationEra } from '@/domain/research';
import { getOwnedCityCount, isPiratePressureEligible, resolveChallengeForCiv, withUnit } from '@/domain/civs';
import { fallbackCombatCommandPort, type CombatCommandPort } from './combat-command-port';
import { applyCitySiegeOutcome, getCityCounterFireDamage, getCityGarrisonUnit, resolveCitySiegeDamage } from './city-siege-system';
import { resolveCoastalBatteryCounterfire } from './coastal-defense-system';
import { createSimulationRng } from '@/kernel/simulation-rng';
import type { PirateEconomyModifiers } from './economy-system';
import { mapDistance, hexKey, mapNeighbors } from '@/kernel/hex-utils';
import {
  applyBlockadeStreaks,
  applyPlannedRelocation,
  choosePersistentPirateIntent,
  getPirateSightedWarships,
  derivePirateBlockades,
  derivePirateRaids,
  derivePirateSieges,
  getPirateFleetLeader,
  planFlotillaRelocation,
  type PirateRoundFacts,
} from './pirate-behavior';
import { destroyPirateFaction, recordPirateContractRaid, recordPirateShipLoss, type PirateActionEvent } from './pirate-actions';
import {
  composePirateFleet,
  getPirateStageDefinition,
  PIRATE_FLEET_SIZE_BY_BEHAVIOR,
  PIRATE_NOTORIETY,
  PIRATE_REBUILD,
  PIRATE_SIEGE_MIN_STAGE,
} from './pirate-definitions';
import { canPirateHullSail, PIRATE_HULL_DEFINITIONS, type PirateHullType, UNIT_DEFINITIONS } from '@/domain/roster';
import { getLocalPirateMaritimeStage, processPirateEcology } from './pirate-ecology';
import {
  canStartIndependentThreat,
  reserveIndependentThreatForHumans,
  type IndependentThreatSpawnCandidate,
  type IndependentThreatSpawnPolicy,
} from './threat-pressure-system';
import { refreshPirateIntel } from './pirate-presentation';
import {
  applyPirateNotifications,
  deliverPirateActivationWarnings,
  type PirateNotificationEvent,
} from './pirate-notifications';
import {
  createUnit,
  fallbackMovementCommandPort,
  findPath,
  getMovementStepCost,
  type MovementCommandPort,
  removeUnits,
  resetUnitTurn,
} from '@/domain/units';
import { buildMovePresentationByViewer } from '@/domain/visibility';
import { isPirateContractInForce, isPirateTributeInForce } from './pirate-lapse';

export const PIRATE_ROUND_TRACE = [
  'normalize',
  'relocate',
  'reset-move-attack',
  'record-facts',
  'derive-raids-blockades',
  'apply-economy-modifiers',
  'advance-tier-reinforce',
  'pressure-spawn',
  'refresh-intel-events',
] as const;

export type PirateRoundStep = (typeof PIRATE_ROUND_TRACE)[number];

export interface PirateTransitionEvent {
  type: 'activated' | 'raid' | 'blockade' | 'behavior-changed' | 'relocated'
    | 'siege' | 'city-razed' | PirateActionEvent['type'];
  factionId: string;
  civId?: string;
  cityId?: string;
  amount?: number;
}

export interface ProcessPiratesResult {
  state: GameState;
  economyModifiers: PirateEconomyModifiers;
  events: PirateTransitionEvent[];
  facts: PirateRoundFacts;
  trace: PirateRoundStep[];
}

function neighbors(state: GameState, coord: HexCoord): HexCoord[] {
  return mapNeighbors(state.map, coord);
}

function normalizeRoundState(
  state: GameState,
): { state: GameState; events: PirateTransitionEvent[] } {
  if (!state.pirates) return { state, events: [] };
  let nextState = state;
  const events: PirateTransitionEvent[] = [];
  for (const factionId of Object.keys(state.pirates.factions).sort(compareCanonicalKey)) {
    const originalFaction = requireIndex(state.pirates.factions, factionId);
    let faction = originalFaction;
    if (faction.headquarters.kind === 'deep-sea-flotilla' && !state.units[faction.headquarters.flagshipUnitId]) {
      const replacement = getPirateFleetLeader(state, faction.id);
      if (replacement) {
        faction = {
          ...faction,
          shipIds: faction.shipIds.filter(unitId => Boolean(state.units[unitId])),
          headquarters: {
            ...faction.headquarters,
            flagshipUnitId: replacement.id,
          },
        };
      } else {
        const result = destroyPirateFaction(nextState, {
          factionId: faction.id, destroyedByOwnerId: null, reason: 'missing-flagship',
        });
        nextState = result.state;
        continue;
      }
    }
    const tributeByCiv = Object.fromEntries(Object.entries(faction.tributeByCiv)
      .filter(([civId, record]) => !nextState.civilizations[civId]?.isEliminated && isPirateTributeInForce(record, state.turn)));
    const contractSource = faction.contract;
    const employerAlive = contractSource
      ? !nextState.civilizations[contractSource.employerId]?.isEliminated && getOwnedCityCount(nextState, contractSource.employerId) > 0
      : false;
    const targetAlive = contractSource
      ? !nextState.civilizations[contractSource.targetId]?.isEliminated && getOwnedCityCount(nextState, contractSource.targetId) > 0
      : false;
    const contract = contractSource && isPirateContractInForce(contractSource, state.turn) && employerAlive && targetAlive
      ? contractSource
      : null;
    const nextFaction = { ...faction, tributeByCiv, contract };
    nextState = {
      ...nextState,
      pirates: {
        ...nextState.pirates!,
        factions: { ...nextState.pirates!.factions, [faction.id]: nextFaction },
      },
    };
  }
  return { state: nextState, events };
}

function attackTarget(
  state: GameState,
  attacker: Unit,
  targetUnitId: string | undefined,
  bus?: EventBus,
  combatPort: CombatCommandPort = fallbackCombatCommandPort,
): {
  state: GameState;
  result: CombatResult | null;
  presentation: NonNullable<PirateRoundFacts['attackPresentations']>[number] | null;
  transportKill: PirateRoundFacts['transportKills'][number] | null;
  events: PirateActionEvent[];
} {
  const defender = targetUnitId ? state.units[targetUnitId] : undefined;
  if (!defender || !isMajorCivOwner(defender.owner)) return { state, result: null, presentation: null, transportKill: null, events: [] };
  const applied = combatPort.dispatchAttackTarget(state, {
    actor: { kind: 'world' },
    attackerId: attacker.id,
    targetUnitId: defender.id,
    bus,
    emitCombatResolved: false,
  });
  if (!applied.ok) {
    return { state, result: null, presentation: null, transportKill: null, events: [] };
  }
  const result = applied.combatResult;
  const transportKill = !result.defenderSurvived && UNIT_DEFINITIONS[defender.type].cargoCapacity !== undefined
    ? { factionId: attacker.owner as `pirate-${number}`, victimCivId: defender.owner, unitId: defender.id }
    : null;
  return {
    state: applied.state,
    result,
    presentation: applied.presentation,
    transportKill,
    events: applied.pirateEvents,
  };
}

function purposefulTargetPosition(
  state: GameState,
  faction: PirateFactionState,
): HexCoord | null {
  if (faction.intent?.targetUnitId) {
    const unit = state.units[faction.intent.targetUnitId];
    if (!unit || unit.transportId || unit.airBase || (typeof unit.health === 'number' && (!Number.isFinite(unit.health) || unit.health <= 0))) {
      return null;
    }
    return unit.position;
  }
  if (faction.intent?.targetCityId) {
    return state.cities[faction.intent.targetCityId]?.position ?? null;
  }
  return null;
}

function waterApproachTiles(state: GameState, target: HexCoord): HexCoord[] {
  const targetTerrain = state.map.tiles[hexKey(target)]?.terrain;
  const adjacent = neighbors(state, target).filter(coord => {
    const terrain = state.map.tiles[hexKey(coord)]?.terrain;
    return terrain === 'coast' || terrain === 'ocean';
  });
  return targetTerrain === 'coast' || targetTerrain === 'ocean'
    ? [target, ...adjacent]
    : adjacent;
}

function purposefulRetreatTarget(
  state: GameState,
  faction: PirateFactionState,
  leader: Unit,
): HexCoord | null {
  if (faction.headquarters.kind === 'coastal-enclave') {
    // #2302: the nearest approach it can sail to; a pool or another sea beside the haven is often nearer.
    return waterApproachTiles(state, faction.headquarters.position)
      // straight-line: ranks the haven's few water tiles; the first with a sailing route is taken
      .sort((a, b) =>
        mapDistance(state.map, leader.position, a) - mapDistance(state.map, leader.position, b)
        || a.q - b.q
        || a.r - b.r)
      .find(coord => hexKey(coord) === hexKey(leader.position)
        || findPath(leader.position, coord, state.map, 'naval', { unit: leader })) ?? null;
  }
  const hostiles = getPirateSightedWarships(state, faction.id);
  if (hostiles.length === 0) return null;
  // straight-line: how far a tile keeps the flotilla from the nearest hostile warship
  const safety = (coord: HexCoord) => Math.min(...hostiles.map(unit => mapDistance(state.map, coord, unit.position)));
  // Everywhere the flagship can sail this turn (#2311): it runs as far as its movement takes it.
  const seen = new Set([hexKey(leader.position)]);
  const reachable: HexCoord[] = [];
  let frontier: HexCoord[] = [leader.position];
  for (let step = 0; step < UNIT_DEFINITIONS[leader.type].movementPoints; step++) {
    const next: HexCoord[] = [];
    for (const coord of frontier.flatMap(from => neighbors(state, from))) {
      const terrain = state.map.tiles[hexKey(coord)]?.terrain;
      if (seen.has(hexKey(coord)) || (terrain !== 'coast' && terrain !== 'ocean')) continue;
      seen.add(hexKey(coord));
      next.push(coord);
    }
    reachable.push(...next);
    frontier = next;
  }
  // straight-line: ranks tiles the walk above already reached by water
  return reachable.sort((a, b) => safety(b) - safety(a) || a.q - b.q || a.r - b.r)[0] ?? null;
}

function choosePurposefulMoveDestination(
  state: GameState,
  unit: Unit,
  desired: HexCoord,
  leaderPosition: HexCoord | null,
  // A retreat sails to the tile itself; an attack only needs to come alongside.
  exact = false,
): HexCoord | null {
  const approaches = (exact ? [desired] : waterApproachTiles(state, desired))
    .map(coord => ({
      coord,
      path: findPath(unit.position, coord, state.map, 'naval', { unit }),
    }))
    .filter((entry): entry is { coord: HexCoord; path: HexCoord[] } => Boolean(entry.path))
    .sort((a, b) =>
      a.path.length - b.path.length
      || a.coord.q - b.coord.q
      || a.coord.r - b.coord.r);
  const path = approaches[0]?.path;
  if (!path || path.length <= 1) return null;
  const occupied = new Set(Object.values(state.units)
    .filter(candidate => candidate.id !== unit.id && !candidate.transportId && !candidate.airBase && Number.isFinite(candidate.health) && candidate.health > 0)
    .map(candidate => hexKey(candidate.position)));
  if (!Number.isFinite(unit.movementPointsLeft)) return null;
  let cost = 0;
  const reachable: HexCoord[] = [];
  for (let index = 1; index < path.length; index++) {
    const stepCost = getMovementStepCost(unit, state.map, requireIndex(path, index - 1), requireIndex(path, index), {});
    if (!Number.isFinite(stepCost) || cost + stepCost > unit.movementPointsLeft) break;
    if (occupied.has(hexKey(requireIndex(path, index)))) break;
    cost += stepCost;
    reachable.push(requireIndex(path, index));
  }
  if (reachable.length === 0) return null;
  if (!leaderPosition) return reachable.at(-1)!;
  return [...reachable]
    .reverse()
    .find(coord => mapDistance(state.map, coord, leaderPosition) <= 2)
    // straight-line: keeps the escort by its leader, among tiles reachable this turn
    ?? requireIndex(reachable.sort((a, b) =>
      mapDistance(state.map, a, leaderPosition) - mapDistance(state.map, b, leaderPosition)
      || a.q - b.q
      || a.r - b.r), 0);
}

function processPurposefulMovementAndCombat(
  state: GameState,
  relocated: Set<string>,
  bus: EventBus,
  spawnPolicy?: IndependentThreatSpawnPolicy,
  movementPort: MovementCommandPort = fallbackMovementCommandPort,
  combatPort: CombatCommandPort = fallbackCombatCommandPort,
): {
  state: GameState;
  facts: PirateRoundFacts;
  events: PirateActionEvent[];
} {
  let nextState = state;
  const facts: PirateRoundFacts = {
    movements: [],
    attacks: [],
    transportKills: [],
    attackPresentations: [],
  };
  const events: PirateActionEvent[] = [];

  for (const factionId of Object.keys(state.pirates?.factions ?? {}).sort()) {
    let faction = nextState.pirates?.factions[factionId];
    if (!faction) continue;
    let intent = choosePersistentPirateIntent(nextState, factionId);
    const targetCivId = intent?.targetCivId;
    if (targetCivId && isPiratePressureEligible(nextState, targetCivId)) {
      const leader = getPirateFleetLeader(nextState, factionId);
      const targetPosition = intent?.targetCityId
        ? nextState.cities[intent.targetCityId]?.position
        : intent?.targetUnitId
          ? nextState.units[intent.targetUnitId]?.position
          : leader?.position;
      const candidate: IndependentThreatSpawnCandidate = {
        threatId: `pirate:${factionId}`,
        position: targetPosition ? { ...targetPosition } : { q: 0, r: 0 },
        affectedHumanIds: [targetCivId],
      };
      if (spawnPolicy && !spawnPolicy.canStart(nextState, candidate)) {
        intent = null;
      } else {
        nextState = reserveIndependentThreatForHumans(
          nextState,
          candidate.threatId,
          candidate.affectedHumanIds,
        );
      }
    }
    faction = { ...faction, intent };
    nextState = {
      ...nextState,
      pirates: {
        ...nextState.pirates!,
        factions: { ...nextState.pirates!.factions, [factionId]: faction },
      },
    };
    const leader = getPirateFleetLeader(nextState, factionId);
    if (!leader) continue;
    const orderedShipIds = [
      leader.id,
      ...faction.shipIds.filter(unitId => unitId !== leader.id).sort(),
    ];
    const target = intent?.mode === 'withdraw'
      ? purposefulRetreatTarget(nextState, faction, leader)
      : purposefulTargetPosition(nextState, faction);
    const beforeDistance = target ? mapDistance(nextState.map, leader.position, target) : null;
    const attacksBeforeFaction = facts.attacks.length;
    let currentLeaderPosition = { ...leader.position };

    for (const unitId of orderedShipIds) {
      let unit = nextState.units[unitId];
      if (!unit || relocated.has(unitId)) continue;
      unit = resetUnitTurn(unit);
      nextState = withUnit(nextState, unit);

      let attack = intent?.mode !== 'withdraw'
        ? attackTarget(nextState, unit, intent?.targetUnitId, bus, combatPort)
        : { state: nextState, result: null, presentation: null, transportKill: null, events: [] };
      if (attack.result) {
        nextState = attack.state;
        facts.attacks.push(attack.result);
        facts.attackPresentations!.push(attack.presentation!);
        if (attack.transportKill) facts.transportKills.push(attack.transportKill);
        events.push(...attack.events);
        if (unitId === leader.id && nextState.units[unitId]) {
          currentLeaderPosition = { ...nextState.units[unitId].position };
        }
        continue;
      }

      if (target) {
        const desired = unitId === leader.id
          ? target
          : mapDistance(nextState.map, unit.position, currentLeaderPosition) > 2
            ? currentLeaderPosition
            : target;
        const destination = choosePurposefulMoveDestination(
          nextState,
          unit,
          desired,
          unitId === leader.id ? null : currentLeaderPosition,
          intent?.mode === 'withdraw' && unitId === leader.id && faction.headquarters.kind === 'deep-sea-flotilla',
        );
        if (destination) {
          const beforeMove = nextState;
          const move = movementPort.dispatchMove(nextState, { actor: { kind: 'world' }, unitId, to: destination });
          if (move.ok) {
            nextState = move.state;
            facts.movements.push({
              unitId,
              from: move.from,
              to: move.to,
              path: move.path.slice(1),
              presentationByViewer: buildMovePresentationByViewer(
                beforeMove,
                unit,
                move.path,
              ),
            });
            unit = nextState.units[unitId];
            if (unit && unitId === leader.id) currentLeaderPosition = { ...unit.position };
          }
        }
      }

      attack = intent?.mode !== 'withdraw' && nextState.units[unitId]
        ? attackTarget(nextState, nextState.units[unitId], intent?.targetUnitId, bus, combatPort)
        : attack;
      if (attack.result) {
        nextState = attack.state;
        facts.attacks.push(attack.result);
        facts.attackPresentations!.push(attack.presentation!);
        if (attack.transportKill) facts.transportKills.push(attack.transportKill);
        events.push(...attack.events);
      }
    }

    faction = nextState.pirates?.factions[factionId];
    const currentIntent = faction?.intent;
    const currentLeader = getPirateFleetLeader(nextState, factionId);
    const currentTarget = faction ? purposefulTargetPosition(nextState, faction) : null;
    if (faction && currentIntent && currentLeader) {
      const afterDistance = currentTarget
        ? mapDistance(nextState.map, currentLeader.position, currentTarget)
        : null;
      const madeProgress = beforeDistance !== null
        && afterDistance !== null
        && (
          afterDistance < beforeDistance
          || afterDistance <= 2
          || facts.attacks.length > attacksBeforeFaction
        );
      const updatedIntent = {
        ...currentIntent,
        lastTargetDistance: afterDistance ?? currentIntent.lastTargetDistance,
        lastProgressRound: madeProgress ? state.turn : currentIntent.lastProgressRound,
        leaderUnitId: currentLeader.id,
      };
      nextState = {
        ...nextState,
        pirates: {
          ...nextState.pirates!,
          factions: {
            ...nextState.pirates!.factions,
            [factionId]: { ...faction, intent: updatedIntent },
          },
        },
      };
    }
  }
  return { state: nextState, facts, events };
}

function advanceBehavior(state: GameState, raidFactionIds: Set<string>): {
  state: GameState;
  events: PirateTransitionEvent[];
} {
  if (!state.pirates) return { state, events: [] };
  const factions = { ...state.pirates.factions };
  const events: PirateTransitionEvent[] = [];
  for (const faction of Object.values(factions)) {
    const baseNotoriety = Number.isFinite(faction.notoriety) ? Math.max(0, faction.notoriety) : 0;
    const survival = Number.isFinite(state.turn)
      && Number.isFinite(faction.spawnedRound)
      && state.turn > faction.spawnedRound
      && (state.turn - faction.spawnedRound) % PIRATE_NOTORIETY.survivalInterval === 0 ? 1 : 0;
    const notoriety = baseNotoriety + survival + (raidFactionIds.has(faction.id) ? 1 : 0);
    const behavior = notoriety >= PIRATE_NOTORIETY.besieging && faction.maritimeStage >= PIRATE_SIEGE_MIN_STAGE
      ? 'besieging' as const
      : notoriety >= PIRATE_NOTORIETY.blockading && faction.maritimeStage >= 2
      ? 'blockading' as const
      : notoriety >= PIRATE_NOTORIETY.raiding ? 'raiding' as const : 'patrolling' as const;
    factions[faction.id] = { ...faction, notoriety, behavior };
    if (behavior !== faction.behavior) events.push({ type: 'behavior-changed', factionId: faction.id });
  }
  return { state: { ...state, pirates: { ...state.pirates, factions } }, events };
}

function reinforcementReferencePosition(state: GameState, faction: PirateFactionState): HexCoord | null {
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

function advanceStageAndReinforce(state: GameState, bus: EventBus): GameState {
  if (!state.pirates) return state;
  let nextState = state;
  for (const factionId of Object.keys(state.pirates.factions).sort()) {
    const faction = nextState.pirates?.factions[factionId];
    if (!faction) continue;
    const reference = reinforcementReferencePosition(nextState, faction);
    if (!reference) continue;
    const targetCivId = faction.contract?.targetId ?? faction.intent?.targetCivId;
    const targetStage = getLocalPirateMaritimeStage(nextState, reference, targetCivId);
    if (faction.maritimeStage >= targetStage) continue;

    const activeUnits = faction.shipIds
      .map(id => nextState.units[id])
      .filter((unit): unit is Unit => Boolean(unit));
    const stageDefinition = getPirateStageDefinition(targetStage);
    // A flotilla lives on open ocean, so it is only ever reinforced with ocean-going hulls; a coastal
    // haven may mix hulls. Each new ship launches on water it can sail.
    const flotilla = faction.headquarters.kind === 'deep-sea-flotilla';
    const targetFleet = composePirateFleet(
      targetStage,
      faction.behavior,
      `${nextState.gameId ?? 'game'}:${nextState.turn}:${factionId}:reinforcement`,
      flotilla ? 'ocean' : 'any',
    );
    const anchorFits = !flotilla || canPirateHullSail(stageDefinition.anchorHull, 'ocean');
    const targetSize = Math.min(
      targetFleet.length,
      PIRATE_FLEET_SIZE_BY_BEHAVIOR[faction.behavior].max,
    );
    const retiredIds = new Set(activeUnits
      .filter(unit => {
        const hull = entryOf(PIRATE_HULL_DEFINITIONS, unit.type);
        return Boolean(hull && targetStage >= 5 && hull.introducedAtStage <= targetStage - 3);
      })
      .map(unit => unit.id));
    let retained = activeUnits.filter(unit => !retiredIds.has(unit.id));
    const hasAnchor = retained.some(unit => unit.type === stageDefinition.anchorHull);
    if (anchorFits && !hasAnchor && retained.length >= targetSize) {
      const weakest = [...retained].sort((a, b) => {
        const aStage = entryOf(PIRATE_HULL_DEFINITIONS, a.type)?.introducedAtStage ?? 0;
        const bStage = entryOf(PIRATE_HULL_DEFINITIONS, b.type)?.introducedAtStage ?? 0;
        return aStage - bStage || a.id.localeCompare(b.id);
      })[0];
      if (weakest) {
        retiredIds.add(weakest.id);
        retained = retained.filter(unit => unit.id !== weakest.id);
      }
    }

    const additions: PirateHullType[] = [];
    if (anchorFits && !retained.some(unit => unit.type === stageDefinition.anchorHull)) additions.push(stageDefinition.anchorHull);
    for (const type of targetFleet) {
      if (retained.length + additions.length >= targetSize) break;
      if (type === stageDefinition.anchorHull && additions.includes(type)) continue;
      additions.push(type);
    }
    const occupied = new Set(Object.values(nextState.units)
      .filter(unit => !retiredIds.has(unit.id) && !unit.transportId)
      .map(unit => hexKey(unit.position)));
    const pool = Object.values(nextState.map.tiles)
      .filter(tile => tile.terrain === 'coast' || tile.terrain === 'ocean')
      .filter(tile => !occupied.has(hexKey(tile.coord)))
      .filter(tile => mapDistance(nextState.map, reference, tile.coord) <= 3)
      // straight-line: spawn placement within three hexes of the reference
      .sort((a, b) => mapDistance(nextState.map, reference, a.coord) - mapDistance(nextState.map, reference, b.coord)
        || a.coord.q - b.coord.q || a.coord.r - b.coord.r);
    // A coast-only addition with no coastal water in reach is swapped for the stage's ocean-going
    // hull, so a haven ringed by open ocean is still reinforced (with different ships) rather than
    // skipped. A stage with no ocean-going hull has nothing to swap in.
    const oceanSubstitute = canPirateHullSail(stageDefinition.anchorHull, 'ocean')
      ? stageDefinition.anchorHull
      : stageDefinition.rosterWeights.find(entry => canPirateHullSail(entry.hull, 'ocean'))?.hull;
    const positions: HexCoord[] = [];
    const taken = new Set<string>();
    const placeable = (type: PirateHullType) =>
      pool.find(candidate => !taken.has(hexKey(candidate.coord)) && canPirateHullSail(type, candidate.terrain));
    for (let index = 0; index < additions.length; index++) {
      let tile = placeable(requireIndex(additions, index));
      if (!tile && oceanSubstitute && !canPirateHullSail(requireIndex(additions, index), 'ocean')) {
        tile = placeable(oceanSubstitute);
        if (tile) additions[index] = oceanSubstitute;
      }
      if (!tile) break;
      taken.add(hexKey(tile.coord));
      positions.push(tile.coord);
    }
    if (positions.length < additions.length) continue;

    const units = { ...removeUnits(nextState, retiredIds, { reason: 'consumed' }).state.units };
    const idCounters = draftOf(nextState.idCounters);
    const created = additions.map((type, index) => {
      const unit = createUnit(type, faction.id, requireIndex(positions, index), idCounters);
      units[unit.id] = unit;
      return unit;
    });
    const shipIds = [...retained.map(unit => unit.id), ...created.map(unit => unit.id)];
    const flagshipUnitId = faction.headquarters.kind === 'deep-sea-flotilla'
      ? (shipIds.includes(faction.headquarters.flagshipUnitId)
          ? faction.headquarters.flagshipUnitId
          : created.find(unit => unit.type === stageDefinition.anchorHull)?.id ?? shipIds[0])
      : undefined;
    const advancedFaction: PirateFactionState = {
      ...faction,
      maritimeStage: targetStage,
      shipIds,
      headquarters: faction.headquarters.kind === 'deep-sea-flotilla'
        ? { ...faction.headquarters, flagshipUnitId: flagshipUnitId! }
        : faction.headquarters,
      transitionGuards: {
        ...faction.transitionGuards,
        lastStageReinforcementRound: nextState.turn,
      },
    };
    nextState = {
      ...nextState,
      units,
      idCounters,
      pirates: {
        ...nextState.pirates!,
        factions: { ...nextState.pirates!.factions, [factionId]: advancedFaction },
      },
    };
    // #1985: the refit can retire the ship leading the fleet's intent. The fleet's leader now takes it on, as the fleet's
    // own turn does when a leader falls, so the intent never names a ship that has left the fleet (a reload drops one).
    const intent = advancedFaction.intent;
    if (intent?.leaderUnitId && !shipIds.includes(intent.leaderUnitId)) {
      const leader = getPirateFleetLeader(nextState, factionId);
      nextState = {
        ...nextState,
        pirates: {
          ...nextState.pirates!,
          factions: {
            ...nextState.pirates!.factions,
            [factionId]: { ...advancedFaction, intent: leader ? { ...intent, leaderUnitId: leader.id } : null },
          },
        },
      };
    }
    for (const unit of created) bus.emit('unit:created', { unit });
  }
  return nextState;
}

function isExplorerOnlyGame(state: GameState): boolean {
  const livingHumans = Object.values(state.civilizations).filter(civ => !civ.isEliminated && civ.isHuman);
  if (livingHumans.length === 0) return state.opponentChallenge === 'explorer';
  return livingHumans.every(civ => resolveChallengeForCiv(state, civ.id) === 'explorer');
}

function rebuildPirateFleets(
  state: GameState,
  raidFactionIds: Set<string>,
  bus: EventBus,
): GameState {
  if (!state.pirates || !Number.isFinite(state.turn)) return state;
  const explorerOnly = isExplorerOnlyGame(state);
  let nextState = state;
  for (const factionId of Object.keys(state.pirates.factions).sort()) {
    const faction = nextState.pirates?.factions[factionId];
    if (!faction) continue;
    // Don't double-launch in the same round as a stage upgrade reinforcement.
    if (faction.transitionGuards.lastStageReinforcementRound === nextState.turn) continue;
    const activeUnits = faction.shipIds
      .map(id => nextState.units[id])
      .filter((unit): unit is Unit => Boolean(unit && Number.isFinite(unit.health) && unit.health > 0 && !unit.transportId && !unit.airBase));
    const behaviorCap = PIRATE_FLEET_SIZE_BY_BEHAVIOR[faction.behavior].max;
    const pausedUntil = faction.transitionGuards.rebuildPausedUntilRound;
    const isPaused = pausedUntil !== undefined && Number.isFinite(pausedUntil) && pausedUntil >= nextState.turn;
    const activePauseUntil = isPaused ? pausedUntil : undefined;
    const pauseExpired = pausedUntil !== undefined && (!Number.isFinite(pausedUntil) || pausedUntil < nextState.turn);

    // Full-strength fleets do not stockpile rebuild points (prevents instant whack-a-mole
    // replacement the turn after a player sinks a ship). Still expire stale cooldowns.
    if (activeUnits.length >= behaviorCap) {
      if (pauseExpired) {
        const { rebuildPausedUntilRound: _expired, ...restGuards } = faction.transitionGuards;
        nextState = {
          ...nextState,
          pirates: {
            ...nextState.pirates!,
            factions: {
              ...nextState.pirates!.factions,
              [factionId]: { ...faction, transitionGuards: restGuards },
            },
          },
        };
      }
      continue;
    }

    // Coastal enclave damage slows (<75%) or stalls (<35%) fleet rebuilding.
    let enclaveDamaged = false;
    if (faction.headquarters.kind === 'coastal-enclave') {
      const ratio = faction.headquarters.maxIntegrity > 0
        ? faction.headquarters.integrity / faction.headquarters.maxIntegrity
        : 0;
      if (ratio < PIRATE_REBUILD.criticalEnclaveThreshold) continue;
      enclaveDamaged = ratio < PIRATE_REBUILD.damagedEnclaveThreshold;
    }

    const passiveGain = enclaveDamaged || isPaused
      ? 0
      : explorerOnly && nextState.turn % 2 !== 0
        ? 0
        : PIRATE_REBUILD.passiveGainPerRound;
    const raidGain = raidFactionIds.has(factionId) ? PIRATE_REBUILD.raidBonus : 0;
    const currentProgress = Number.isFinite(faction.transitionGuards.rebuildProgress)
      ? Math.max(0, faction.transitionGuards.rebuildProgress!)
      : 0;
    let nextProgress = Math.min(PIRATE_REBUILD.threshold * 2, currentProgress + passiveGain + raidGain);
    let createdUnit: Unit | null = null;

    if (nextProgress >= PIRATE_REBUILD.threshold) {
      const reference = reinforcementReferencePosition(nextState, faction);
      if (reference) {
        const stageDefinition = getPirateStageDefinition(faction.maritimeStage);
        const flotilla = faction.headquarters.kind === 'deep-sea-flotilla';
        const anchorFits = !flotilla || canPirateHullSail(stageDefinition.anchorHull, 'ocean');
        const hasAnchor = activeUnits.some(unit => unit.type === stageDefinition.anchorHull);
        const candidateFleet = composePirateFleet(
          faction.maritimeStage,
          faction.behavior,
          `${nextState.gameId ?? 'game'}:${nextState.turn}:${factionId}:rebuild`,
          flotilla ? 'ocean' : 'any',
        );
        const preferredHull: PirateHullType | undefined = anchorFits && !hasAnchor
          ? stageDefinition.anchorHull
          : candidateFleet.find(hull => hull !== stageDefinition.anchorHull) ?? candidateFleet[0];
        if (preferredHull) {
          const occupied = new Set(Object.values(nextState.units)
            .filter(unit => !unit.transportId)
            .map(unit => hexKey(unit.position)));
          const pool = Object.values(nextState.map.tiles)
            .filter(tile => tile.terrain === 'coast' || tile.terrain === 'ocean')
            .filter(tile => !occupied.has(hexKey(tile.coord)))
            .filter(tile => mapDistance(nextState.map, reference, tile.coord) <= 3)
            // straight-line: spawn placement within three hexes of the reference
            .sort((a, b) => mapDistance(nextState.map, reference, a.coord) - mapDistance(nextState.map, reference, b.coord)
              || a.coord.q - b.coord.q || a.coord.r - b.coord.r);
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
            const units = { ...nextState.units, [createdUnit.id]: createdUnit };
            const shipIds = [...activeUnits.map(unit => unit.id), createdUnit.id];
            const { rebuildProgress: _p, rebuildPausedUntilRound: _r, ...restGuards } = faction.transitionGuards;
            const nextGuards = {
              ...restGuards,
              ...(nextProgress > 0 ? { rebuildProgress: nextProgress } : {}),
              ...(activePauseUntil !== undefined ? { rebuildPausedUntilRound: activePauseUntil } : {}),
            };
            nextState = {
              ...nextState,
              units,
              idCounters,
              pirates: {
                ...nextState.pirates!,
                factions: {
                  ...nextState.pirates!.factions,
                  [factionId]: {
                    ...faction,
                    shipIds,
                    transitionGuards: nextGuards,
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
      const { rebuildProgress: _p, rebuildPausedUntilRound: _r, ...restGuards } = faction.transitionGuards;
      const nextGuards = {
        ...restGuards,
        ...(nextProgress > 0 ? { rebuildProgress: nextProgress } : {}),
        ...(activePauseUntil !== undefined ? { rebuildPausedUntilRound: activePauseUntil } : {}),
      };
      nextState = {
        ...nextState,
        pirates: {
          ...nextState.pirates!,
          factions: {
            ...nextState.pirates!.factions,
            [factionId]: {
              ...faction,
              transitionGuards: nextGuards,
            },
          },
        },
      };
    }
  }
  return nextState;
}

export function processPiratesForCompletedRound(
  state: GameState,
  bus: EventBus,
  options: {
    spawnPolicy?: IndependentThreatSpawnPolicy;
    movementPort?: MovementCommandPort;
    combatPort?: CombatCommandPort;
    relocateArmada?: (state: GameState, factionId: string) => ReturnType<typeof applyPlannedRelocation>;
  } = {},
): ProcessPiratesResult {
  const spawnPolicy = options.spawnPolicy ?? {
    canStart: (candidateState: GameState, candidate: IndependentThreatSpawnCandidate) =>
      candidate.affectedHumanIds.every(humanId =>
        canStartIndependentThreat(candidateState, humanId, candidate.threatId).allowed),
  };
  const trace = [...PIRATE_ROUND_TRACE];
  const wasActivated = state.pirates?.activatedTurn !== null;
  let normalized = normalizeRoundState(state);
  let nextState = normalized.state;
  const events: PirateTransitionEvent[] = [...normalized.events];
  const relocated = new Set<string>();
  const relocationFacts: PirateRoundFacts['movements'] = [];
  for (const factionId of Object.keys(nextState.pirates?.factions ?? {}).sort()) {
    const faction = requireIndex(nextState.pirates!.factions, factionId);
    if (faction.headquarters.kind !== 'deep-sea-flotilla') continue;
    if (!faction.headquarters.relocation.planned) {
      const plan = planFlotillaRelocation(nextState, factionId);
      if (plan) {
        nextState = {
          ...nextState,
          pirates: {
            ...nextState.pirates!,
            factions: {
              ...nextState.pirates!.factions,
              [factionId]: { ...faction, headquarters: { ...faction.headquarters, relocation: { ...faction.headquarters.relocation, planned: plan } } },
            },
          },
        };
      }
    }
    const beforeRelocation = nextState;
    const result = options.relocateArmada
      ? options.relocateArmada(nextState, factionId)
      : applyPlannedRelocation(nextState, factionId);
    nextState = result.state;
    for (const movement of result.facts.movements) {
      relocated.add(movement.unitId);
      const unit = beforeRelocation.units[movement.unitId];
      relocationFacts.push({
        ...movement,
        ...(unit ? {
          presentationByViewer: buildMovePresentationByViewer(
            beforeRelocation,
            unit,
            [movement.from, ...movement.path],
          ),
        } : { presentationByViewer: {} }),
      });
    }
    if (result.facts.relocation.status === 'moved') events.push({ type: 'relocated', factionId });
  }
  const processed = processPurposefulMovementAndCombat(
    nextState,
    relocated,
    bus,
    spawnPolicy,
    options.movementPort,
    options.combatPort,
  );
  nextState = processed.state;
  const facts: PirateRoundFacts = {
    movements: [...relocationFacts, ...processed.facts.movements],
    attacks: processed.facts.attacks,
    transportKills: processed.facts.transportKills,
    attackPresentations: processed.facts.attackPresentations,
  };
  events.push(...processed.events.map(event => ({ type: event.type, factionId: event.factionId })));
  const raids = derivePirateRaids(nextState, facts);
  const blockades = derivePirateBlockades(nextState);
  const economyModifiers: PirateEconomyModifiers = { plunderByCiv: {}, blockadedCityIds: [] };
  for (const raid of raids) {
    economyModifiers.plunderByCiv[raid.victimCivId] = (economyModifiers.plunderByCiv[raid.victimCivId] ?? 0) + raid.amount;
    events.push({ type: 'raid', factionId: raid.factionId, civId: raid.victimCivId, amount: raid.amount });
    const exposure = recordPirateContractRaid(nextState, raid.factionId, `${state.turn}:${raid.cityId ?? raid.transportUnitId}`);
    nextState = exposure.state;
    events.push(...exposure.events.map(event => ({ type: event.type, factionId: event.factionId })));
  }
  for (const blockade of blockades) {
    economyModifiers.blockadedCityIds.push(blockade.cityId);
    events.push({ type: 'blockade', factionId: blockade.factionId, civId: blockade.victimCivId, cityId: blockade.cityId });
  }

  // Update per-city blockade streaks from this round's blockades (the siege on-ramp),
  // then resolve any siege that has reached the threshold (#522). Streaks are applied
  // BEFORE deriving sieges so the current round counts toward the threshold, and siege
  // eligibility is re-derived from the CURRENT round's blockade set (not a cached one)
  // so a broken blockade can never carry a stale siege forward.
  nextState = applyBlockadeStreaks(nextState, blockades);
  for (const siege of derivePirateSieges(nextState, blockades)) {
    const city = nextState.cities[siege.cityId];
    if (!city) continue;
    const ownerCiv = nextState.civilizations[city.owner];
    if (!ownerCiv) continue;
    const beforeHp = typeof city.hp === 'number' && Number.isFinite(city.hp) ? city.hp : 100;

    const result = resolveCitySiegeDamage({
      city,
      ownerCiv,
      rawDamage: siege.rawDamage,
      attackerDomain: 'naval',
      hasGarrison: getCityGarrisonUnit(nextState.units, city) !== undefined,
      isOwnersLastCity: getOwnedCityCount(nextState, city.owner) <= 1,
      era: resolveCivilizationEra(ownerCiv.techState.completed),
      challenge: resolveChallengeForCiv(nextState, city.owner),
    });
    const batteryTarget = (nextState.pirates?.factions[siege.factionId]?.shipIds ?? [])
      .map(id => nextState.units[id])
      .filter((unit): unit is Unit => Boolean(unit && !unit.transportId && !unit.airBase && Number.isFinite(unit.health) && unit.health > 0))
      // straight-line: picks which ship a city battery fires on, a range question
      .sort((left, right) => {
        const distance = (unit: Unit) => mapDistance(nextState.map, unit.position, city.position);
        return distance(left) - distance(right) || left.id.localeCompare(right.id);
      })[0];
    const battery = batteryTarget
      ? resolveCoastalBatteryCounterfire(nextState, {
        cityId: city.id,
        attackerUnitId: batteryTarget.id,
        attackerDomain: 'naval',
        cityDamage: result.hpLost,
        source: 'pirate',
      })
      : undefined;
    if (battery) nextState = battery.state;
    nextState = applyCitySiegeOutcome(nextState, siege.cityId, result, bus);
    if (battery?.event) bus.emit('city:coastal-battery-fired', battery.event);

    // One-time "under siege" alert ONLY on the transition from full HP into damage —
    // the notification de-dup key is per-turn, so pushing this every damaging round
    // would re-alert every round instead of once per siege episode.
    if (result.outcome === 'damaged' && beforeHp >= 100) {
      events.push({ type: 'siege', factionId: siege.factionId, civId: siege.victimCivId, cityId: siege.cityId });
    }
    if (result.outcome === 'sacked') {
      bus.emit('city:sacked', { cityId: siege.cityId, source: 'pirate', goldLost: result.goldLost });
    } else if (result.outcome === 'destroyed') {
      bus.emit('pirate:city-destroyed', { cityId: siege.cityId, ownerId: city.owner, factionId: siege.factionId });
      events.push({ type: 'city-razed', factionId: siege.factionId, civId: city.owner, cityId: siege.cityId });
    }
    // outcome === 'blocked' -> garrison stopped it; no HP change, no alert (silent, by design).

    // Counter-fire (#522): a walled, ungarrisoned city fights back at one ship from the
    // besieging faction -- the nearest to the city, tie-broken by unit id for
    // determinism. A well-defended city can now sink a besieging ship over time.
    if (result.outcome !== 'blocked') {
      const faction = nextState.pirates?.factions[siege.factionId];
      const distanceFn = (a: HexCoord, b: HexCoord) => mapDistance(nextState.map, a, b);
      const targetShip = (faction?.shipIds ?? [])
        .map(id => nextState.units[id])
        .filter((unit): unit is Unit => Boolean(unit))
        .sort((a, b) => distanceFn(a.position, city.position) - distanceFn(b.position, city.position)
          || a.id.localeCompare(b.id))[0];
      if (targetShip) {
        const attackerStrength = UNIT_DEFINITIONS[targetShip.type].strength * (targetShip.health / 100);
        // #982: one counter-fire roll per (city, targetShip) per siege tick.
        // Was `(turn*104729) ^ targetShip.id.charCodeAt(0)` -- no gameId, and
        // every unit id starts with 'unit-', so charCodeAt(0) was identical
        // for every ship in the game.
        const counterFireSeed = Math.floor(createSimulationRng(nextState, { domain: 'city-counter-fire', actorId: targetShip.id, targetId: city.id })() * 2147483647);
        const counterFireDamage = getCityCounterFireDamage(
          city, ownerCiv, 'naval', attackerStrength, false, counterFireSeed,
        );
        if (counterFireDamage > 0) {
          const healthAfter = targetShip.health - counterFireDamage;
          const attackerDied = healthAfter <= 0;
          if (attackerDied) {
            nextState = removeUnits(nextState, [targetShip.id], { reason: 'destroyed' }).state;
            nextState = recordPirateShipLoss(nextState, siege.factionId);
            // faction.shipIds is left with this now-dead id, same as any other
            // pirate-combat kill in this file (normalizeRoundState only prunes shipIds
            // in the deep-sea-flotilla flagship-replacement branch, not generally) --
            // every consumer of faction.shipIds already guards with
            // Boolean(state.units[id]) or an equivalent existence check, so a stale id
            // here is safe, not a new pattern this counter-fire path introduces.
          } else {
            nextState = withUnit(nextState, { ...targetShip, health: healthAfter });
          }
          bus.emit('city:counter-fire', {
            cityId: city.id,
            attackerUnitId: targetShip.id,
            source: 'pirate',
            damage: counterFireDamage,
            attackerDied,
          });
        }
      }
    }
  }
  const raidFactionIds = new Set(raids.map(raid => raid.factionId));
  const advanced = advanceBehavior(nextState, raidFactionIds);
  nextState = advanced.state;
  events.push(...advanced.events);
  nextState = advanceStageAndReinforce(nextState, bus);
  nextState = rebuildPirateFleets(nextState, raidFactionIds, bus);
  nextState = processPirateEcology(
    nextState,
    bus,
    state.gameId ?? 'pirates',
    { spawnPolicy },
  );
  if (!wasActivated && nextState.pirates?.activatedTurn !== null) events.push({ type: 'activated', factionId: '' });
  const previousIntel = state.pirates?.intelByCiv ?? {};
  for (const [viewerId, viewer] of Object.entries(nextState.civilizations)) {
    if (viewer.isEliminated) continue; // #1001: a dead civ gathers no pirate intel
    nextState = refreshPirateIntel(nextState, viewerId);
  }
  nextState = deliverPirateActivationWarnings(nextState);
  const notificationEvents: PirateNotificationEvent[] = [];
  const orderedIntelEntries = Object.entries(nextState.pirates?.intelByCiv ?? {})
    .sort(([leftId], [rightId]) => compareCanonicalKey(leftId, rightId));
  for (const [viewerId, viewerIntel] of orderedIntelEntries) {
    for (const factionId of Object.keys(viewerIntel).sort(compareCanonicalKey)) {
      if (!previousIntel[viewerId]?.[factionId]) {
        notificationEvents.push({ type: 'sighting', factionId, viewerId });
      }
    }
  }
  for (const event of events) {
    const viewers = event.civId && nextState.civilizations[event.civId]
      ? [event.civId]
      : orderedIntelEntries
          .filter(([, intel]) => Boolean(intel[event.factionId]))
          .map(([viewerId]) => viewerId);
    for (const viewerId of viewers) {
      if (event.type === 'raid') {
        notificationEvents.push({ type: 'raid', factionId: event.factionId, viewerId, amount: event.amount });
      } else if (event.type === 'blockade') {
        notificationEvents.push({ type: 'blockade', factionId: event.factionId, viewerId, cityId: event.cityId });
      } else if (event.type === 'siege') {
        notificationEvents.push({ type: 'siege', factionId: event.factionId, viewerId, cityId: event.cityId });
      } else if (event.type === 'city-razed') {
        notificationEvents.push({ type: 'city-razed', factionId: event.factionId, viewerId, cityId: event.cityId });
      } else if (event.type === 'relocated' || event.type === 'behavior-changed') {
        notificationEvents.push({ type: event.type, factionId: event.factionId, viewerId });
      }
    }
  }
  nextState = applyPirateNotifications(nextState, notificationEvents);
  for (const event of notificationEvents) {
    if (event.type === 'sighting' || event.type === 'raid' || event.type === 'blockade' || event.type === 'contract-exposed'
        || event.type === 'siege' || event.type === 'city-razed') {
      bus.emit('pirate:audio-cue', {
        cue: event.type,
        factionId: event.factionId,
        viewerIds: [event.viewerId],
      });
    }
  }
  for (const movement of facts.movements) {
    bus.emit('unit:move', {
      ...movement,
      path: [movement.from, ...movement.path],
      presentationByViewer: movement.presentationByViewer ?? {},
    });
  }
  for (const [index, result] of facts.attacks.entries()) {
    const presentation = facts.attackPresentations?.[index];
    if (!presentation) continue;
    bus.emit('combat:resolved', { result, ...presentation });
  }
  return { state: nextState, economyModifiers, events, facts, trace };
}
