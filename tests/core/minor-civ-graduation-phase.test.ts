import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventBus, published } from '@/kernel/event-bus';
import { runCompletedRound } from '@/engine/turn/completed-round-orchestrator';
import { processTurn } from '@/engine/turn/turn-manager';
import type { GameState } from '@/core/types';
import { processNonHumanMajorRound } from '@/engine/ai/ai-round-scheduler';
import * as diplomacyState from '@/domain/diplomacy/diplomacy-state.commands';
import { processImprovementTurns } from '@/domain/units/improvements.turn';
import { GRADUATION_MAX_PER_GAME } from '@/domain/minor-civs/minor-civ-graduation-rules.catalog';
import { getGraduateCivId } from '@/domain/minor-civs/minor-civ-graduation-conversion.commands';
import { GRADUATION_TURN, ripeAndSelectedGraduationState } from '../helpers/graduation-fixture';
import { assertSaveStateInvariants } from '../helpers/save-state-invariants';
import { owned } from '../helpers/owned-state';

/**
 * #497 PR 3 -- the `minor-civ-graduation` round phase and the graduated civilization's first AI turns.
 *
 * The city-state is made ripe by hand (the way the conversion tests do), and the campaign id is searched for one
 * whose seeded draw succeeds, so the run is deterministic without leaning on a lucky default seed.
 */

const ripeAndSelected = ripeAndSelectedGraduationState;

function graduateIds(state: GameState): string[] {
  return Object.keys(state.civilizations).filter(id => state.civilizations[id]!.graduatedFrom !== undefined);
}

afterEach(() => vi.restoreAllMocks());

describe('minor-civ-graduation phase (#497)', () => {
  it('does nothing when the campaign has not opted in, even for a city-state the planner would pick', () => {
    const { state } = ripeAndSelected(false);
    const bus = new EventBus();
    const graduated = vi.fn();
    bus.on('minor-civ:graduated', graduated);
    const next = processTurn(state, bus);
    expect(graduateIds(next)).toEqual([]);
    expect(graduated).not.toHaveBeenCalled();
  });

  it('treats a save that predates the setting as off', () => {
    const { state } = ripeAndSelected(true);
    delete owned(state, 'settings').cityStateGraduation;
    const next = processTurn(state, new EventBus());
    expect(graduateIds(next)).toEqual([]);
  });

  it('graduates exactly the selected city-state once, announces it once, and keeps every invariant', () => {
    const { state, minorCivId } = ripeAndSelected(true);
    const definitionId = state.minorCivs[minorCivId]!.definitionId;
    const bus = new EventBus();
    const graduated = vi.fn();
    bus.on('minor-civ:graduated', graduated);

    const next = processTurn(state, bus);
    const civId = getGraduateCivId(definitionId);
    expect(graduateIds(next)).toEqual([civId]);
    expect(graduated).toHaveBeenCalledTimes(1);
    expect(graduated).toHaveBeenCalledWith({ minorCivId, civId, definitionId, turn: GRADUATION_TURN, discovererCivIds: expect.any(Array) });
    expect(next.minorCivs[minorCivId]).toMatchObject({ isDestroyed: true, graduation: { civId } });
    assertSaveStateInvariants(next, 'after the graduation round');
  });

  it('does not graduate off the 50-turn cadence', () => {
    const { state } = ripeAndSelected(true);
    state.turn = GRADUATION_TURN + 1;
    expect(graduateIds(processTurn(state, new EventBus()))).toEqual([]);
  });

  it('visits the new civilization exactly once per round: not in its graduation round, once in each later one', () => {
    const { state } = ripeAndSelected(true);
    const drift = vi.spyOn(diplomacyState, 'processRelationshipDrift');
    const civCountBefore = Object.keys(state.civilizations).length;

    const bus = new EventBus();
    const afterGraduation = processTurn(state, bus);
    expect(drift).toHaveBeenCalledTimes(civCountBefore);

    drift.mockClear();
    processTurn(afterGraduation, bus);
    expect(drift).toHaveBeenCalledTimes(civCountBefore + 1);
  });

  it('is capped per campaign', () => {
    const { state } = ripeAndSelected(true);
    for (let index = 0; index < GRADUATION_MAX_PER_GAME; index += 1) {
      state.civilizations[`grad-earlier-${index}`] = {
        ...structuredClone(state.civilizations['ai-1']!),
        id: `grad-earlier-${index}`,
        graduatedFrom: { minorCivId: `mc-earlier-${index}`, definitionId: `earlier-${index}`, turn: 100 },
      };
    }
    expect(graduateIds(processTurn(state, new EventBus())).filter(id => !id.startsWith('grad-earlier-'))).toEqual([]);
  });
});

describe('a graduated civilization plays its first rounds as an AI (#497)', () => {
  it('is enrolled by the scheduler, plans and acts every round for 50 rounds, and never throws or breaks an invariant', () => {
    const { state, minorCivId } = ripeAndSelected(true);
    const civId = getGraduateCivId(state.minorCivs[minorCivId]!.definitionId);
    const bus = new EventBus();
    const drift = vi.spyOn(diplomacyState, 'processRelationshipDrift');
    let current: GameState = state;
    let plannedRounds = 0;
    let visitedRounds = 0;

    for (let round = 0; round < 50; round += 1) {
      const civsAtStart = Object.keys(current.civilizations).length;
      drift.mockClear();
      const result = runCompletedRound(current, bus, {
        improvements: (s, b) => published(b, processImprovementTurns(s)),
        majors: (s, b) => {
          const processed = processNonHumanMajorRound(s, b);
          expect(processed.planningErrors, `round ${round}`).toEqual([]);
          if (processed.traces.some(trace => trace.actorId === civId)) plannedRounds += 1;
          return processed.state;
        },
        world: (s, b) => processTurn(s, b),
        postprocess: (_before, s) => s,
      });
      if (!result.ok) throw result.error;
      current = result.state;
      expect(drift).toHaveBeenCalledTimes(civsAtStart);
      if (current.civilizations[civId]) visitedRounds += 1;
      assertSaveStateInvariants(current, `round ${round}`);
    }

    expect(current.civilizations[civId]).toBeDefined();
    expect(current.opponentAI?.majorCivs?.[civId]).toBeDefined();
    expect(visitedRounds).toBeGreaterThan(40);
    // The civilization is planned for in every round after its graduation round.
    expect(plannedRounds).toBeGreaterThanOrEqual(visitedRounds - 2);
  }, 120_000);
});
