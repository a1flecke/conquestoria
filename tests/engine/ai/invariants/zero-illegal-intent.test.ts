/**
 * #2301: across generated midgame boards, what the major AI and the NPC actors ask for is accepted by the executor
 * that runs it. An order the executor refuses wastes the unit's turn and is asked for again next round.
 */
import { fc, test } from '@fast-check/vitest';
import { describe, expect } from 'vitest';
import { processMajorCivStrategicTurn } from '@/engine/ai/ai-major-turn';
import { prepareMajorCivStrategicPlan } from '@/engine/ai/ai-prepared-turn';
import type { WorkingState } from '@/core/working-state';
import { EventBus } from '@/kernel/event-bus';
import { hexKey, mapDistance } from '@/kernel/hex-utils';
import { processBeasts, isTerrainPassableForBeast } from '@/systems/beast-system';
import { createNpcWorldSenses } from '@/domain/combat/npc-world-senses.queries';
import { processPiratesForCompletedRound } from '@/systems/pirate-system';
import { fallbackCombatCommandPort } from '@/systems/combat-command-fallback';
import { getBlockingMapEntityKeysForOwner } from '@/domain/units/movement-legality.queries';
import { processPurposefulBarbarians } from '@/systems/barbarian-system';
import { planPurposefulMinorCivTurn } from '@/domain/minor-civs/minor-civ-tactics.commands';
import { resolveUnitVsUnitAttack } from '@/domain/combat/attack-targeting.queries';
import { resolveUnitMoveIntent } from '@/domain/units/movement-validation.queries';
import { executeValidatedUnitMove } from '@/domain/units/movement.commands';
import type { GameState, HexCoord } from '@/core/types';
import { assertGameStateInvariants } from '../../../helpers/game-state-invariants';
import {
  addBoar, boardSpec, buildBoard, buildSeaBoard, emptyLand, PROPERTY_SEED, seaSpec,
} from '../../../helpers/midgame-boards';
import { owned } from '../../../helpers/owned-state';

function seeEverything(state: WorkingState, civId: string): void {
  const visibility = owned(owned(state.civilizations, civId), 'visibility');
  for (const key of Object.keys(state.map.tiles)) visibility.tiles[key] = 'visible';
}

/** Every step of a march is accepted, until the executor says the march is over. */
function walkAll(state: GameState, unitId: string, route: readonly HexCoord[]): GameState {
  let marched = state;
  for (const step of route) {
    const move = resolveUnitMoveIntent(marched, unitId, step, { actor: 'world' });
    expect(move).toMatchObject({ ok: true });
    if (!move.ok) break;
    const result = executeValidatedUnitMove(marched, move.command);
    expect(result.ok).toBe(true);
    if (!result.ok) break;
    marched = result.state;
    if (result.stopReason) break;
  }
  return marched;
}

describe('zero illegal intent (#2301)', () => {
  let majorActions = 0;
  let worldOrders = 0;

  test.prop([boardSpec()], { seed: PROPERTY_SEED, numRuns: 24 })('the major AI takes every action it chooses', spec => {
    const state = buildBoard(spec);
    seeEverything(state, 'ai-1');
    const result = processMajorCivStrategicTurn(state, prepareMajorCivStrategicPlan(state, 'ai-1'), new EventBus());

    // One trace per action tried, and only an accepted action is recorded, so a unit with more traces than actions
    // had one refused. A trace id is `kind:unit:...`.
    const tried = result.traces.filter(trace => trace.decision === 'tactical').map(trace => trace.selectedId!.split(':')[1]);
    const accepted = result.actions.map(action => action.unitId);
    for (const unitId of new Set(tried)) {
      expect(accepted.filter(id => id === unitId).length, `an action of ${unitId} was refused`)
        .toBeGreaterThanOrEqual(tried.filter(id => id === unitId).length);
    }
    majorActions += accepted.length;
  });

  test.prop([boardSpec()], { seed: PROPERTY_SEED, numRuns: 150 })('barbarian moves and attacks are legal', spec => {
    const state = buildBoard(spec);
    const planned = processPurposefulBarbarians(state);
    // A march is walked a tile at a time (#2312), after the marches ordered before it.
    let marched: GameState = state;
    for (const order of planned.moveOrders) {
      marched = walkAll(marched, order.unitId, planned.marchRoutes[order.unitId]!);
      worldOrders += 1;
    }
    for (const order of planned.attackOrders) {
      const attacker = state.units[order.attackerUnitId]!;
      const defender = state.units[order.defenderUnitId]!;
      expect(resolveUnitVsUnitAttack(state, attacker, defender, { requireVisibility: false })).toMatchObject({ ok: true });
      worldOrders += 1;
    }
  });

  test.prop([boardSpec(), fc.nat(195)], { seed: PROPERTY_SEED, numRuns: 70 })('city-state moves and attacks are legal', (spec, at) => {
    const land = emptyLand(buildBoard(spec));
    const state = buildBoard(spec, 'standard', { minorCivs: [{ definitionId: 'sparta', at: land[at % land.length]! }] });
    const planned = planPurposefulMinorCivTurn(state, 'mc-sparta');
    let marched: GameState = state;
    for (const order of planned.moveOrders) {
      marched = walkAll(marched, order.unitId, order.route);
      worldOrders += 1;
    }
    for (const order of planned.attackOrders) {
      const attacker = state.units[order.attackerUnitId]!;
      const defender = state.units[order.defenderUnitId]!;
      expect(resolveUnitVsUnitAttack(state, attacker, defender, { requireVisibility: false })).toMatchObject({ ok: true });
      worldOrders += 1;
    }
  });

  test.prop([boardSpec(), fc.nat(195)], { seed: PROPERTY_SEED, numRuns: 40 })('beast moves and attacks are legal', (spec, at) => {
    const state = buildBoard(spec);
    const land = emptyLand(state);
    addBoar(state, land[at % land.length]!);
    const units = Object.values(state.units);
    const blocked = getBlockingMapEntityKeysForOwner(state, 'beasts');
    const planned = processBeasts(
      Object.values(state.beasts!.lairs), state.map,
      units.filter(unit => unit.owner === 'player' || unit.owner === 'ai-1'),
      units.filter(unit => unit.owner === 'beasts'),
      () => 2, state.beasts!.mode, PROPERTY_SEED, createNpcWorldSenses(state, 'beasts'), blocked, units,
    );
    for (const order of planned.moveOrders) {
      const key = hexKey(order.toCoord);
      // A boar walks up to its two movement points (one extra only as the forced first step).
      expect(mapDistance(state.map, state.units[order.unitId]!.position, order.toCoord)).toBeGreaterThan(0);
      expect(order.movementCost).toBeLessThanOrEqual(state.units[order.unitId]!.movementPointsLeft);
      expect(isTerrainPassableForBeast(state.units[order.unitId]!.type, state.map.tiles[key]!.terrain)).toBe(true);
      expect(blocked.has(key) || units.some(unit => hexKey(unit.position) === key)).toBe(false);
      worldOrders += 1;
    }
    for (const order of planned.attackOrders) {
      const attacker = state.units[order.attackerUnitId]!;
      const defender = state.units[order.defenderUnitId]!;
      expect(resolveUnitVsUnitAttack(state, attacker, defender, { requireVisibility: false })).toMatchObject({ ok: true });
      worldOrders += 1;
    }
  });

  test.prop([seaSpec], { seed: PROPERTY_SEED, numRuns: 16 })('a pirate round leaves a legal game', spec => {
    const next = processPiratesForCompletedRound(buildSeaBoard(spec), new EventBus(), { combatPort: fallbackCombatCommandPort }).state;

    assertGameStateInvariants(next, 'after a pirate round');
    for (const unit of Object.values(next.units).filter(candidate => candidate.owner === 'pirate-1')) {
      expect(['ocean', 'coast']).toContain(next.map.tiles[hexKey(unit.position)]!.terrain);
      worldOrders += 1;
    }
  });

  test('the generated boards do make the actors act', () => {
    expect(majorActions).toBeGreaterThan(30);
    expect(worldOrders).toBeGreaterThan(100);
  });
});
