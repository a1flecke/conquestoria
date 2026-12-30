import { vi } from 'vitest';
import * as aiProduction from '@/engine/ai/ai-production';
import { orderCauseKeys, type AIEnqueuedProductionAttribution } from '@/engine/ai/ai-decision-trace';
import * as tacticsPrediction from '@/engine/ai/ai-tactics-prediction';
import * as mobility from '@/domain/units/movement.commands';
import * as pillage from '@/domain/logistics/pillage.commands';
import * as planning from '@/domain/cities/production-queue.commands';
import * as transport from '@/domain/units/transport.commands';
import * as air from '@/systems/air-operations-system';
import * as rush from '@/systems/rush-buy-system';
import { BEAST_DEFINITIONS } from '@/domain/roster/beast-definitions.catalog';
import { isTerrainPassableForBeast } from '@/systems/beast-system';
import { BEAST_OWNER, classifyOwner } from '@/kernel/owner-kind';
import { hexKey, mapDistance, mapNeighbors } from '@/kernel/hex-utils';
import { UNIT_DEFINITIONS } from '@/domain/roster/unit-definitions.catalog';
import { getSeenForeignOccupiedKeys } from '@/domain/units/movement-validation.queries';
import { buildUnitOccupancy, getUnitIdsAtCoord } from '@/domain/units/occupancy.queries';
import type { GameState, HexCoord, Unit } from '@/core/types';

export type ComputerActorKind = 'major-ai' | 'minor-civ' | 'barbarian' | 'pirate' | 'beast' | 'world-other';

export interface AttributedProductionChoice extends AIEnqueuedProductionAttribution {
  readonly civId: string;
  readonly turn: number;
}

export interface AttributedRushPurchase {
  readonly civId: string;
  readonly cityId: string;
  readonly itemId: string;
  readonly goldSpent: number;
  readonly turn: number;
  readonly demandSourceIds: readonly string[];
}

export interface ComputerExecutorRefusal {
  readonly turn: number;
  readonly actorKind: ComputerActorKind;
  readonly ownerId: string;
  readonly entityId: string;
  readonly action: 'move' | 'pillage' | 'queue' | 'load' | 'unload' | 'air-strike' | 'air-rebase' | 'air-intercept' | 'air-recon' | 'air-patrol';
  readonly reason: string;
  readonly foreseeable: boolean;
}

export type ComputerStallReason =
  | 'executor-refused'
  | 'greedy-step-blocked-by-obstacle'
  | 'no-passable-neighbor'
  | 'route-or-target-blocked';

export interface ComputerActorStall {
  readonly turn: number;
  readonly actorKind: ComputerActorKind;
  readonly ownerId: string;
  readonly unitId: string;
  readonly unitType: string;
  readonly position: HexCoord;
  readonly goal?: HexCoord;
  readonly stallReason: ComputerStallReason;
  readonly detail: string;
}

export interface ComputerPlayerAttributionReport {
  readonly enqueued: readonly AttributedProductionChoice[];
  readonly unitCountsByDemandSource: Readonly<Record<string, number>>;
  readonly purchased: readonly AttributedRushPurchase[];
  readonly executorRefusals: readonly ComputerExecutorRefusal[];
  readonly stalls: readonly ComputerActorStall[];
}

function classifyComputerActorOwner(state: GameState, ownerId: string): ComputerActorKind | null {
  const kind = classifyOwner(ownerId);
  if (kind === 'major') {
    return state.civilizations[ownerId]?.isHuman ? null : 'major-ai';
  }
  if (kind === 'minor') return 'minor-civ';
  if (kind === 'barbarian') return 'barbarian';
  if (kind === 'pirate') return 'pirate';
  if (kind === 'beast') return 'beast';
  return 'world-other';
}

function hiddenBlockerOnTiles(state: GameState, moverOwner: string, tiles: readonly HexCoord[]): boolean {
  if (!state.civilizations[moverOwner]) return false;
  const seen = getSeenForeignOccupiedKeys(state, moverOwner, moverOwner);
  const occupancy = buildUnitOccupancy(state.units);
  return tiles.some(tile =>
    !seen.has(hexKey(tile))
    && getUnitIdsAtCoord(occupancy, tile).some(id => state.units[id]?.owner !== moverOwner),
  );
}

/**
 * Pure before/after round stall classifier across computer-controlled actors (Beasts, Barbarians, Pirates, Major AI).
 * Identifies active goal-directed units that ended a round on the same tile without attacking or spending movement,
 * distinguishing greedy crow-flies local minima from blocked surroundings or executor refusals.
 */
export function diagnoseComputerPlayerRoundStalls(
  before: GameState,
  after: GameState,
  refusalsThisRound: readonly ComputerExecutorRefusal[] = [],
): ComputerActorStall[] {
  const stalls: ComputerActorStall[] = [];
  const refusedByUnitId = new Map<string, ComputerExecutorRefusal>();
  for (const refusal of refusalsThisRound) {
    if (!refusedByUnitId.has(refusal.entityId)) refusedByUnitId.set(refusal.entityId, refusal);
  }

  const afterOccupied = new Set(
    Object.values(after.units)
      .filter(u => UNIT_DEFINITIONS[u.type]?.domain !== 'air' && !u.transportId)
      .map(u => hexKey(u.position)),
  );

  const unchangedAndUnspent = (beforeUnit: Unit, afterUnit: Unit | undefined): afterUnit is Unit =>
    Boolean(
      afterUnit
      && afterUnit.owner === beforeUnit.owner
      && hexKey(afterUnit.position) === hexKey(beforeUnit.position)
      && !afterUnit.transportId
      && !afterUnit.isResting
      && !afterUnit.isFortified
      && !afterUnit.workerTask
      && !afterUnit.committedToRouteId,
    );

  // 1. Awakened Beasts with an intruder inside leash (or off-lair returning home)
  for (const lair of Object.values(before.beasts?.lairs ?? {})) {
    if (lair.status !== 'awake') continue;
    const def = BEAST_DEFINITIONS[lair.beastId];
    const inLeash = (coord: HexCoord) => mapDistance(before.map, coord, lair.position) <= def.leashRadius;
    const intruders = Object.values(before.units)
      .filter(u => u.owner !== BEAST_OWNER && UNIT_DEFINITIONS[u.type]?.domain !== 'air' && inLeash(u.position));
    for (const unitId of lair.unitIds) {
      const beforeBeast = before.units[unitId];
      const afterBeast = after.units[unitId];
      if (!beforeBeast || beforeBeast.movementPointsLeft <= 0 || !unchangedAndUnspent(beforeBeast, afterBeast)) continue;
      // Did it attack instead of moving? Beast attacks don't decrement movementPointsLeft directly, so check if an intruder was in attack range.
      const nearestIntruder = [...intruders].sort(
        (a, b) => mapDistance(before.map, a.position, beforeBeast.position) - mapDistance(before.map, b.position, beforeBeast.position),
      )[0];
      const attackRange = UNIT_DEFINITIONS[beforeBeast.type]?.attackProfile?.kind === 'ranged'
        ? UNIT_DEFINITIONS[beforeBeast.type].attackProfile?.range ?? 1
        : 1;
      if (nearestIntruder && mapDistance(before.map, nearestIntruder.position, beforeBeast.position) <= attackRange) {
        continue;
      }
      const goal = nearestIntruder ? nearestIntruder.position : lair.position;
      if (hexKey(goal) === hexKey(beforeBeast.position)) continue;
      const openNeighbors = mapNeighbors(before.map, beforeBeast.position).filter(n => {
        const tile = before.map.tiles[hexKey(n)];
        return Boolean(
          tile
          && isTerrainPassableForBeast(def.unitType, tile.terrain)
          && !afterOccupied.has(hexKey(n))
          && inLeash(n),
        );
      });
      const currentDist = mapDistance(before.map, beforeBeast.position, goal);
      const hasCloserNeighbor = openNeighbors.some(n => mapDistance(before.map, n, goal) < currentDist);
      const stallReason: ComputerStallReason = openNeighbors.length === 0
        ? 'no-passable-neighbor'
        : !hasCloserNeighbor
          ? 'greedy-step-blocked-by-obstacle'
          : 'route-or-target-blocked';
      stalls.push({
        turn: before.turn,
        actorKind: 'beast',
        ownerId: BEAST_OWNER,
        unitId,
        unitType: beforeBeast.type,
        position: beforeBeast.position,
        goal,
        stallReason,
        detail: `${lair.id} beast stalled at (${beforeBeast.position.q},${beforeBeast.position.r}) toward (${goal.q},${goal.r}) [dist=${currentDist}, openNeighbors=${openNeighbors.length}]`,
      });
    }
  }

  // 2. Barbarian raiders assigned to an active camp plan
  for (const [campId, plan] of Object.entries(before.opponentAI?.barbarianCamps ?? {})) {
    const goal = plan.target.kind === 'city'
      ? before.cities[plan.target.id]?.position
      : plan.target.kind === 'unit'
        ? before.units[plan.target.id]?.position
        : plan.target.kind === 'resource'
          ? plan.target.position
          : plan.target.kind === 'camp'
            ? before.barbarianCamps[plan.target.id]?.position
            : plan.target.anchor;
    const effectiveGoal = plan.phase === 'withdrawing'
      ? before.barbarianCamps[campId]?.position
      : goal;
    if (!effectiveGoal) continue;
    for (const unitId of plan.assignedUnitIds) {
      const beforeUnit = before.units[unitId];
      const afterUnit = after.units[unitId];
      if (!beforeUnit || !unchangedAndUnspent(beforeUnit, afterUnit)) continue;
      // If movementPointsLeft dropped to 0 (e.g. pillaged or attacked), it acted this round.
      if (afterUnit.movementPointsLeft === 0 || afterUnit.hasActed) continue;
      const dist = mapDistance(before.map, beforeUnit.position, effectiveGoal);
      if (dist <= 1) continue;
      const refusal = refusedByUnitId.get(unitId);
      stalls.push({
        turn: before.turn,
        actorKind: 'barbarian',
        ownerId: 'barbarian',
        unitId,
        unitType: beforeUnit.type,
        position: beforeUnit.position,
        goal: effectiveGoal,
        stallReason: refusal ? 'executor-refused' : 'route-or-target-blocked',
        detail: refusal
          ? `camp ${campId} (${plan.phase}) order ${refusal.action} refused: ${refusal.reason}`
          : `camp ${campId} (${plan.phase}) raider unmoved at dist=${dist} from (${effectiveGoal.q},${effectiveGoal.r})`,
      });
    }
  }

  // 3. Pirate ships with an active raid/blockade intent
  for (const [factionId, faction] of Object.entries(before.pirates?.factions ?? {})) {
    const intent = faction.intent;
    if (!intent) continue;
    const goal = intent.targetUnitId
      ? before.units[intent.targetUnitId]?.position
      : intent.targetCityId
        ? before.cities[intent.targetCityId]?.position
        : undefined;
    if (!goal) continue;
    for (const unitId of faction.shipIds) {
      const beforeShip = before.units[unitId];
      const afterShip = after.units[unitId];
      if (!beforeShip || !unchangedAndUnspent(beforeShip, afterShip)) continue;
      if (afterShip.hasActed || afterShip.movementPointsLeft < beforeShip.movementPointsLeft) continue;
      const dist = mapDistance(before.map, beforeShip.position, goal);
      if (dist <= 1) continue;
      const refusal = refusedByUnitId.get(unitId);
      stalls.push({
        turn: before.turn,
        actorKind: 'pirate',
        ownerId: factionId,
        unitId,
        unitType: beforeShip.type,
        position: beforeShip.position,
        goal,
        stallReason: refusal ? 'executor-refused' : 'route-or-target-blocked',
        detail: refusal
          ? `pirate ${factionId} (${intent.kind}) ${refusal.action} refused: ${refusal.reason}`
          : `pirate ${factionId} (${intent.kind}) ship unmoved at dist=${dist} from (${goal.q},${goal.r})`,
      });
    }
  }

  // 4. Major AI units assigned to an active advancing/attacking primary plan
  for (const [civId, portfolio] of Object.entries(before.opponentAI?.majorCivs ?? {})) {
    if (before.civilizations[civId]?.isHuman) continue;
    const plan = portfolio.primaryPlan;
    if (!plan || (plan.phase !== 'advancing' && plan.phase !== 'attacking')) continue;
    const goal = plan.target.kind === 'resource'
      ? plan.target.position
      : plan.target.kind === 'region'
        ? plan.target.anchor
        : plan.target.lastKnownPosition;
    for (const unitId of plan.assignedUnitIds) {
      const beforeUnit = before.units[unitId];
      const afterUnit = after.units[unitId];
      if (!beforeUnit || UNIT_DEFINITIONS[beforeUnit.type]?.domain === 'air') continue;
      if (!unchangedAndUnspent(beforeUnit, afterUnit)) continue;
      if (afterUnit.hasActed || afterUnit.hasMoved || afterUnit.movementPointsLeft < beforeUnit.movementPointsLeft) continue;
      const dist = mapDistance(before.map, beforeUnit.position, goal);
      if (dist <= 1) continue;
      const refusal = refusedByUnitId.get(unitId);
      const openNeighbors = mapNeighbors(before.map, beforeUnit.position).filter(n => {
        const tile = before.map.tiles[hexKey(n)];
        if (!tile || afterOccupied.has(hexKey(n))) return false;
        const domain = UNIT_DEFINITIONS[beforeUnit.type]?.domain ?? 'land';
        return domain === 'naval'
          ? tile.terrain === 'coast' || tile.terrain === 'ocean'
          : tile.terrain !== 'coast' && tile.terrain !== 'ocean' && tile.terrain !== 'mountain';
      });
      const hasCloser = openNeighbors.some(n => mapDistance(before.map, n, goal) < dist);
      const stallReason: ComputerStallReason = refusal
        ? 'executor-refused'
        : openNeighbors.length === 0
          ? 'no-passable-neighbor'
          : !hasCloser
            ? 'greedy-step-blocked-by-obstacle'
            : 'route-or-target-blocked';
      stalls.push({
        turn: before.turn,
        actorKind: 'major-ai',
        ownerId: civId,
        unitId,
        unitType: beforeUnit.type,
        position: beforeUnit.position,
        goal,
        stallReason,
        detail: refusal
          ? `${plan.id} order ${refusal.action} refused: ${refusal.reason}`
          : `${plan.id} (${plan.phase}) unit unmoved at dist=${dist} from (${goal.q},${goal.r})`,
      });
    }
  }

  return stalls;
}

/**
 * Self-diagnosing attribution wrapper (#2250): observes AI production demand sources, rush-buys, and
 * executor refusals across ALL computer players (Major AI, City-States, Barbarians, Pirates, Beasts)
 * without altering simulation behavior or requiring temporary console.log instrumentation.
 */
export function captureComputerPlayerAttribution<T>(
  run: () => T,
): { result: T; attribution: ComputerPlayerAttributionReport } {
  const enqueued: AttributedProductionChoice[] = [];
  const unitCountsByDemandSource: Record<string, number> = {};
  const purchased: AttributedRushPurchase[] = [];
  const executorRefusals: ComputerExecutorRefusal[] = [];
  const latestSourcesByCityKey = new Map<string, readonly string[]>();
  const spies: Array<{ mockClear(): void; mockRestore(): void }> = [];
  let inPredictedLookahead = false;

  const bumpDemandSources = (entry: AIEnqueuedProductionAttribution) => {
    if (entry.kind !== 'unit') return;
    const keys = orderCauseKeys(entry.cause);
    const sources = keys.length > 0 ? keys : ['unattributed-unit'];
    for (const sourceId of sources) {
      unitCountsByDemandSource[sourceId] = (unitCountsByDemandSource[sourceId] ?? 0) + 1;
    }
  };

  const recordEnqueued = (civId: string, turn: number, items: readonly AIEnqueuedProductionAttribution[]) => {
    for (const item of items) {
      enqueued.push({ ...item, civId, turn });
      latestSourcesByCityKey.set(`${civId}:${item.cityId}:${item.itemId}`, orderCauseKeys(item.cause));
      bumpDemandSources(item);
    }
  };

  const recordRefusal = (
    state: GameState,
    ownerId: string | undefined,
    entityId: string,
    action: ComputerExecutorRefusal['action'],
    reason: string,
    foreseeable = true,
  ) => {
    if (inPredictedLookahead || !ownerId) return;
    const actorKind = classifyComputerActorOwner(state, ownerId);
    if (!actorKind) return;
    executorRefusals.push({
      turn: state.turn,
      actorKind,
      ownerId,
      entityId,
      action,
      reason,
      foreseeable,
    });
  };

  try {
    const predOrig = tacticsPrediction.applyPredictedAction;
    const predSpy = vi.spyOn(tacticsPrediction, 'applyPredictedAction').mockImplementation((...args) => {
      const prior = inPredictedLookahead;
      inPredictedLookahead = true;
      try {
        return predOrig(...args);
      } finally {
        inPredictedLookahead = prior;
      }
    });
    spies.push(predSpy);

    const produce = aiProduction.applyAIProductionWithReport;
    const prodSpy = vi.spyOn(aiProduction, 'applyAIProductionWithReport').mockImplementation((state, civId, demands, personality) => {
      const result = produce(state, civId, demands, personality);
      if (!inPredictedLookahead && state.civilizations[civId]?.isHuman === false) {
        recordEnqueued(civId, state.turn, result.report.enqueued);
      }
      return result;
    });
    spies.push(prodSpy);

    const refill = aiProduction.refillAIQueuesEmptiedByPurchaseWithReport;
    const refillSpy = vi.spyOn(aiProduction, 'refillAIQueuesEmptiedByPurchaseWithReport').mockImplementation(
      (state, civId, emptied, demands, personality) => {
        const result = refill(state, civId, emptied, demands, personality);
        if (!inPredictedLookahead && state.civilizations[civId]?.isHuman === false) {
          recordEnqueued(civId, state.turn, result.enqueued);
        }
        return result;
      },
    );
    spies.push(refillSpy);

    const rushOrig = rush.rushBuyActiveProduction;
    const rushSpy = vi.spyOn(rush, 'rushBuyActiveProduction').mockImplementation((state, civId, cityId, bus) => {
      const headBefore = state.cities[cityId]?.productionQueue[0];
      const res = rushOrig(state, civId, cityId, bus);
      if (!inPredictedLookahead && res.ok && headBefore && state.civilizations[civId]?.isHuman === false) {
        purchased.push({
          civId,
          cityId,
          itemId: headBefore,
          goldSpent: res.cost,
          turn: state.turn,
          demandSourceIds: latestSourcesByCityKey.get(`${civId}:${cityId}:${headBefore}`) ?? [],
        });
      }
      return res;
    });
    spies.push(rushSpy);

    const moveOrig = mobility.executeUnitMove;
    const moveSpy = vi.spyOn(mobility, 'executeUnitMove').mockImplementation((state, unitId, to, options) => {
      const res = moveOrig(state, unitId, to, options);
      if (!res.ok) {
        const ownerId = state.units[unitId]?.owner;
        const hidden = res.reason === 'occupied' && ownerId !== undefined && hiddenBlockerOnTiles(state, ownerId, res.path.slice(1));
        recordRefusal(state, ownerId, unitId, 'move', res.reason, !hidden);
      }
      return res;
    });
    spies.push(moveSpy);

    const validMoveOrig = mobility.executeValidatedUnitMove;
    const validMoveSpy = vi.spyOn(mobility, 'executeValidatedUnitMove').mockImplementation((state, validated) => {
      const res = validMoveOrig(state, validated);
      if (!res.ok) {
        const ownerId = state.units[validated.unitId]?.owner;
        recordRefusal(state, ownerId, validated.unitId, 'move', res.reason, true);
      }
      return res;
    });
    spies.push(validMoveSpy);

    const pillageOrig = pillage.applyPillageToState;
    const pillageSpy = vi.spyOn(pillage, 'applyPillageToState').mockImplementation((state, unitId) => {
      const res = pillageOrig(state, unitId);
      if (!res.ok) {
        recordRefusal(state, state.units[unitId]?.owner, unitId, 'pillage', res.reason ?? 'pillage-denied', true);
      }
      return res;
    });
    spies.push(pillageSpy);

    const queueOrig = planning.enqueueCityProduction;
    const queueSpy = vi.spyOn(planning, 'enqueueCityProduction').mockImplementation((state, cityId, itemId) => {
      const res = queueOrig(state, cityId, itemId);
      if (!res.ok) {
        recordRefusal(state, state.cities[cityId]?.owner, cityId, 'queue', res.reason, true);
      }
      return res;
    });
    spies.push(queueSpy);

    const loadOrig = transport.loadUnitOntoTransport;
    const loadSpy = vi.spyOn(transport, 'loadUnitOntoTransport').mockImplementation((state, cargoId, transportId) => {
      const res = loadOrig(state, cargoId, transportId);
      if (!res.ok) {
        recordRefusal(state, state.units[cargoId]?.owner, cargoId, 'load', res.reason, true);
      }
      return res;
    });
    spies.push(loadSpy);

    const unloadOrig = transport.unloadUnitFromTransport;
    const unloadSpy = vi.spyOn(transport, 'unloadUnitFromTransport').mockImplementation((state, transportId, cargoId, dest) => {
      const res = unloadOrig(state, transportId, cargoId, dest);
      if (!res.ok) {
        const ownerId = state.units[cargoId]?.owner;
        const hidden = res.reason === 'destination-occupied' && ownerId !== undefined && hiddenBlockerOnTiles(state, ownerId, [dest]);
        recordRefusal(state, ownerId, cargoId, 'unload', res.reason, !hidden);
      }
      return res;
    });
    spies.push(unloadSpy);

    const strikeOrig = air.resolveAirStrike;
    const strikeSpy = vi.spyOn(air, 'resolveAirStrike').mockImplementation((...args) => {
      const res = strikeOrig(...args);
      if (!res.ok) {
        recordRefusal(args[0], args[0].units[args[1]]?.owner, args[1], 'air-strike', res.reason, true);
      }
      return res;
    });
    spies.push(strikeSpy);

    const result = run();
    return {
      result,
      attribution: {
        enqueued,
        unitCountsByDemandSource,
        purchased,
        executorRefusals,
        stalls: [],
      },
    };
  } finally {
    for (const spy of spies) {
      spy.mockClear();
      spy.mockRestore();
    }
  }
}

export function formatComputerPlayerAttribution(report: ComputerPlayerAttributionReport): string {
  const topSources = Object.entries(report.unitCountsByDemandSource)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([source, count]) => `${source}=${count}`)
    .join(', ');
  const refusalSummary = report.executorRefusals
    .map(r => `[T${r.turn} ${r.actorKind} ${r.ownerId} ${r.entityId}] ${r.action} denied: ${r.reason}${r.foreseeable ? ' (foreseeable)' : ' (hidden)'}`)
    .join('\n  ');
  const stallSummary = report.stalls
    .map(s => `[T${s.turn} ${s.actorKind} ${s.ownerId} ${s.unitId} (${s.unitType})] ${s.stallReason}: ${s.detail}`)
    .join('\n  ');
  return [
    `Unit demand sources: ${topSources || '(none)'}`,
    `Foreseeable/total refusals: ${report.executorRefusals.filter(r => r.foreseeable).length}/${report.executorRefusals.length}${refusalSummary ? `\n  ${refusalSummary}` : ''}`,
    `Stalls: ${report.stalls.length}${stallSummary ? `\n  ${stallSummary}` : ''}`,
  ].join('\n');
}
