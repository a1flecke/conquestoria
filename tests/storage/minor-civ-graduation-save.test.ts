import { published } from '@/kernel/event-bus';
import { describe, expect, it } from 'vitest';
import { EventBus } from '@/kernel/event-bus';
import { runCompletedRound } from '@/engine/turn/completed-round-orchestrator';
import { processTurn } from '@/engine/turn/turn-manager';
import type { GameState } from '@/core/types';
import { processNonHumanMajorRound } from '@/engine/ai/ai-round-scheduler';
import { saveAndReload } from '../helpers/save-and-reload';
import { getGraduateCivId } from '@/domain/minor-civs/minor-civ-graduation-conversion.commands';
import { processImprovementTurns } from '@/domain/units/improvements.turn';
import { applyStrategicWarningTransitions } from '@/systems/strategic-warning-system';
import { assertSimulationEquivalent, firstSimulationDivergence } from '../helpers/deterministic-state';
import { minorCivGraduationPhase } from '@/engine/turn/round-phases/minor-civ-graduation';
import type { RoundPhaseContext } from '@/engine/turn/round-phases/types';
import {
  evaluateMinorCivGraduationEligibility,
  getGraduationProbability,
  planMinorCivGraduations,
  scoreGraduationSignals,
} from '@/domain/minor-civs/minor-civ-graduation.queries';
import { createSimulationRng } from '@/kernel/simulation-rng';
import { GRADUATION_CADENCE_TURNS } from '@/domain/minor-civs/minor-civ-graduation-rules.catalog';
import { collectGameStateViolations, formatGameStateViolations } from '@/engine/state-invariants';
import { exploreScripts, firstMismatch, formatCounterexample, minimalCounterexample, type Decide } from '../helpers/model-check';
import { ripeAndSelectedGraduationState } from '../helpers/graduation-fixture';
import { assertSaveStateInvariants } from '../helpers/save-state-invariants';
import { simTimeout } from '../helpers/sim-timeout';
import { owned, ownedAll } from '../helpers/owned-state';

/**
 * #497 PR 5 -- a campaign that graduates a city-state survives save and reload on either side of the graduation turn.
 *
 * Contract 2 of the determinism rules (run N, save, load, continue M equals an uninterrupted N+M run) is checked here
 * across the one transition that adds a civilization mid-game. The save goes through the real file path
 * (serialize, parse, migrate, normalize), not `structuredClone`.
 */

// Solo: ~1-2 s per case (a handful of full rounds each); simTimeout applies the shared loaded-host factor.
const TIMEOUT_MS = simTimeout(6000);

function advanceRound(state: GameState): GameState {
  const result = runCompletedRound(state, new EventBus(), {
    improvements: (s, b) => published(b, processImprovementTurns(s)),
    majors: (s, b) => processNonHumanMajorRound(s, b).state,
    world: (s, b) => processTurn(s, b),
    postprocess: (before, s, b) => published(b, applyStrategicWarningTransitions(before, s)),
  });
  if (!result.ok) throw result.error;
  return result.state;
}

function advance(state: GameState, rounds: number): GameState {
  let current = state;
  for (let index = 0; index < rounds; index += 1) current = advanceRound(current);
  return current;
}

function graduateIds(state: GameState): string[] {
  return Object.keys(state.civilizations).filter(id => state.civilizations[id]!.graduatedFrom !== undefined);
}

describe('graduation across save and reload (#497)', () => {
  it('a save taken just before the graduation round graduates the same city-state when continued', () => {
    const { state, minorCivId } = ripeAndSelectedGraduationState(true);
    const civId = getGraduateCivId(state.minorCivs[minorCivId]!.definitionId);

    const uninterrupted = advance(state, 4);
    const continued = advance(saveAndReload(state), 4);

    expect(graduateIds(uninterrupted)).toEqual([civId]);
    expect(graduateIds(continued)).toEqual([civId]);
    assertSimulationEquivalent(saveAndReload(continued), saveAndReload(uninterrupted), 'save before the graduation round');
  }, TIMEOUT_MS);

  it('a save taken just after the graduation round continues to the same state as an uninterrupted run', () => {
    const { state, minorCivId } = ripeAndSelectedGraduationState(true);
    const civId = getGraduateCivId(state.minorCivs[minorCivId]!.definitionId);

    const justAfter = advance(state, 1);
    expect(graduateIds(justAfter)).toEqual([civId]);
    const restored = saveAndReload(justAfter);
    const fields = Object.keys({ ...justAfter, ...restored }) as (keyof GameState)[];
    expect(fields.flatMap(key => {
      const path = firstSimulationDivergence({ [key]: justAfter[key] }, { [key]: restored[key] });
      return path ? [path] : [];
    })).toEqual([]);

    const uninterrupted = advance(justAfter, 5);
    const continued = advance(restored, 5);
    assertSimulationEquivalent(saveAndReload(continued), saveAndReload(uninterrupted), 'save after the graduation round');
    assertSaveStateInvariants(continued, 'after reload and five rounds');
  }, TIMEOUT_MS);

  it('the load path is a fixed point on a graduated game, and keeps the record and the civilization', () => {
    const { state, minorCivId } = ripeAndSelectedGraduationState(true);
    const civId = getGraduateCivId(state.minorCivs[minorCivId]!.definitionId);
    const reloaded = saveAndReload(advance(state, 2));

    assertSimulationEquivalent(saveAndReload(reloaded), reloaded, 'normalizeLoadedState idempotence after a graduation');
    expect(reloaded.civilizations[civId]!.graduatedFrom).toMatchObject({ minorCivId, definitionId: state.minorCivs[minorCivId]!.definitionId });
    expect(reloaded.minorCivs[minorCivId]).toMatchObject({ isDestroyed: true, graduation: { civId } });
    // The record is history: loading must not rebuild the economy of a city-state that is no longer one.
    expect(reloaded.minorCivs[minorCivId]!.economy).toBeUndefined();
    assertSaveStateInvariants(reloaded, 'graduated game after reload');
  }, TIMEOUT_MS);

  it('a save that predates graduation (none of its fields) loads and plays on unchanged, with nothing graduating', () => {
    const { state } = ripeAndSelectedGraduationState(false);
    delete owned(state, 'settings').cityStateGraduation;
    for (const id of Object.keys(state.minorCivs)) delete owned(state.minorCivs, id).graduation;
    for (const civ of ownedAll(state.civilizations)) delete civ.graduatedFrom;

    const reloaded = saveAndReload(state);
    expect(reloaded.settings.cityStateGraduation).toBeUndefined();
    const continued = advance(reloaded, 3);
    expect(graduateIds(continued)).toEqual([]);
    assertSimulationEquivalent(saveAndReload(continued), saveAndReload(advance(state, 3)), 'a pre-graduation save plays on unchanged');
  }, TIMEOUT_MS);
});

/**
 * #1992 — graduation across save and reload, model-checked.
 *
 * The campaign is created with graduation on or off (a new-game choice), then every sequence of: the graduation round
 * phase, a save and reload through the real file path, a jump to the next cadence turn, and a jump to the next turn
 * OFF the cadence whose seeded draw would pick the city-state (so a planner that forgot the cadence graduates there). The real
 * `minorCivGraduationPhase`, `serializeSaveFile`/`parseSaveFile`/`normalizeLoadedState` run each step; equal prefixes
 * share one execution. Full rounds (1-2 s each, above) are what make the two hand-picked save points the most that
 * suite can afford; the phase alone is cheap enough to enumerate.
 *
 * The model, written from the contract:
 *   - nothing graduates with the flag off, or on a turn off the cadence;
 *   - a city-state graduates on a cadence turn exactly when that turn's seeded draw picks it, and the draw is a fact of
 *     the campaign and the turn: the oracle is read once from the never-saved fixture, so a reload that rerolled, or a
 *     load path that changed eligibility, disagrees with it;
 *   - it graduates at most once, however often the phase runs on a turn or the game is reloaded;
 *   - its old record holds nothing afterwards (no economy, units or quests), across any number of loads;
 *   - every state keeps every `GAME_STATE_INVARIANTS` entry.
 */
describe('#1992 — graduation across save and reload, model-checked', () => {
  type Op = 'flag-on' | 'flag-off' | 'phase' | 'save' | 'off-cadence-pick' | 'cadence';
  const STEPS = 5;
  interface Observation { turn: number; graduates: string[]; graduationTurn: number | null; recordHolds: string[] }

  const fixture = ripeAndSelectedGraduationState(true);
  const minorCivId = fixture.minorCivId;
  const civId = getGraduateCivId(fixture.state.minorCivs[minorCivId]!.definitionId);
  const otherIds = Object.keys(fixture.state.minorCivs).filter(id => id !== minorCivId);
  const startTurn = fixture.state.turn;
  const lastTurn = startTurn + 20 * GRADUATION_CADENCE_TURNS;
  /** The seeded draw's verdict per cadence turn, read once from the fixture before any save. */
  const drawPicks = new Map<number, boolean>();
  for (let turn = startTurn; turn <= lastTurn; turn += GRADUATION_CADENCE_TURNS) {
    const plan = planMinorCivGraduations({ ...fixture.state, turn });
    drawPicks.set(turn, plan.status === 'evaluated' && plan.selectedMinorCivId === minorCivId);
  }

  const nextCadence = (turn: number): number => (Math.floor(turn / GRADUATION_CADENCE_TURNS) + 1) * GRADUATION_CADENCE_TURNS;
  /**
   * Off-cadence turns whose draw would pick the city-state: the planner's own key and probability, evaluated here
   * because the planner itself never draws off the cadence.
   */
  const offCadencePicks: number[] = [];
  for (let turn = startTurn + 1; offCadencePicks.length < STEPS && turn < startTurn + 20 * GRADUATION_CADENCE_TURNS; turn++) {
    if (turn % GRADUATION_CADENCE_TURNS === 0) continue;
    const at = { ...fixture.state, turn };
    const evaluation = evaluateMinorCivGraduationEligibility(at, minorCivId);
    if (!evaluation.eligible) continue;
    const draw = createSimulationRng(at, { domain: 'minor-civ-graduation', actorId: minorCivId })();
    if (draw < getGraduationProbability(at, scoreGraduationSignals(evaluation.signals))) offCadencePicks.push(turn);
  }
  const nextOffCadencePick = (turn: number): number => offCadencePicks.find(candidate => candidate > turn) ?? turn + 1;

  function runModel(decide: Decide<Op>): { ops: Op[]; expected: Observation[] } {
    const ops: Op[] = [decide(['flag-on', 'flag-off'])];
    const enabled = ops[0] === 'flag-on';
    let turn = startTurn;
    let graduationTurn: number | null = null;
    const expected: Observation[] = [{ turn, graduates: [], graduationTurn, recordHolds: [] }];
    for (let i = 0; i < STEPS; i++) {
      const op = decide(['phase', 'save', 'off-cadence-pick', 'cadence']);
      ops.push(op);
      if (op === 'off-cadence-pick') turn = nextOffCadencePick(turn);
      else if (op === 'cadence') turn = nextCadence(turn);
      else if (op === 'phase' && enabled && graduationTurn === null && turn % GRADUATION_CADENCE_TURNS === 0 && drawPicks.get(turn)) {
        graduationTurn = turn;
      }
      expected.push({ turn, graduates: graduationTurn === null ? [] : [civId], graduationTurn, recordHolds: [] });
    }
    return { ops, expected };
  }

  const context = (): RoundPhaseContext => ({
    bus: new EventBus(), previousEraByCiv: {}, previousEconomyStatusByCiv: {}, grossGoldByCiv: {},
    pirateEconomyModifiers: undefined,
  });

  /**
   * A turn jump changes only the turn, and the phase returns the state it was given when nothing graduates, so many
   * sequences save the very same content on the same turn. Each such save runs once: the load path is the whole cost here.
   */
  const contentOf = new WeakMap<GameState, GameState>();
  const reloads = new WeakMap<GameState, Map<number, GameState>>();
  const content = (state: GameState): GameState => contentOf.get(state) ?? state;
  function jumpTo(state: GameState, turn: number): GameState {
    const jumped = { ...state, turn };
    contentOf.set(jumped, content(state));
    return jumped;
  }
  function reloadOnce(state: GameState): GameState {
    const byTurn = reloads.get(content(state)) ?? new Map<number, GameState>();
    reloads.set(content(state), byTurn);
    const reloaded = byTurn.get(state.turn) ?? saveAndReload(state);
    byTurn.set(state.turn, reloaded);
    return reloaded;
  }

  function step(state: GameState, op: Op): GameState {
    if (op === 'flag-on' || op === 'flag-off') {
      const world = structuredClone(fixture.state);
      owned(world, 'settings').cityStateGraduation = op === 'flag-on' ? 'on' : 'off';
      return world;
    }
    if (op === 'phase') return minorCivGraduationPhase.run(state, context());
    if (op === 'save') return reloadOnce(state);
    return jumpTo(state, op === 'off-cadence-pick' ? nextOffCadencePick(state.turn) : nextCadence(state.turn));
  }

  const observe = (state: GameState): Observation => ({
    turn: state.turn,
    graduates: graduateIds(state),
    graduationTurn: state.minorCivs[minorCivId]?.graduation?.turn ?? null,
    recordHolds: (() => {
      const record = state.minorCivs[minorCivId];
      if (!record?.graduation) return [];
      return [
        ...(record.economy !== undefined ? ['economy'] : []),
        ...(record.units.length > 0 ? ['units'] : []),
        ...(Object.keys(record.activeQuests).length > 0 ? ['quests'] : []),
      ];
    })(),
  });

  interface Node { state: GameState; observation: Observation; violations: string | null }
  /** Executions of the current script's prefixes, keyed by the joined prefix; scripts arrive depth-first. */
  const executed = new Map<string, Node>();
  function runReal(ops: readonly Op[]): Node[] {
    const keys = ops.map((_, index) => ops.slice(0, index + 1).join(' '));
    for (const key of executed.keys()) if (!keys.includes(key)) executed.delete(key);
    const nodes: Node[] = [];
    for (const [index, op] of ops.entries()) {
      let node = executed.get(keys[index]!);
      if (!node) {
        const state = step(index === 0 ? fixture.state : nodes[index - 1]!.state, op);
        const changed = op !== 'off-cadence-pick' && op !== 'cadence';
        const violations = changed ? collectGameStateViolations(state) : [];
        node = {
          state,
          observation: observe(state),
          violations: violations.length > 0 ? formatGameStateViolations(violations) : (changed ? null : nodes[index - 1]!.violations),
        };
        executed.set(keys[index]!, node);
      }
      nodes.push(node);
    }
    return nodes;
  }

  const scripts = exploreScripts<Op, ReturnType<typeof runModel>>(runModel, { maxScripts: 5_000 });

  it('the fixture is a single-candidate world: every other city-state stays ineligible on every reachable turn', () => {
    expect([...drawPicks.values()]).toContain(true);
    expect([...drawPicks.values()]).toContain(false);
    expect(offCadencePicks).toHaveLength(STEPS);
    for (let turn = startTurn; turn <= lastTurn; turn += 1) {
      for (const otherId of otherIds) {
        expect(evaluateMinorCivGraduationEligibility({ ...fixture.state, turn }, otherId).eligible).toBe(false);
      }
    }
  });

  it(`the real phase and load path agree with the model for all ${scripts.length} sequences of ${STEPS} operations`, async () => {
    expect(scripts.length).toBeGreaterThan(1_000);
    const counterexample = await minimalCounterexample(scripts, ({ result: { ops, expected } }) => {
      const actual = runReal(ops);
      for (const [index, want] of expected.entries()) {
        const got = actual[index]!;
        const mismatch = firstMismatch({
          turn: { actual: got.observation.turn, expected: want.turn },
          graduates: { actual: got.observation.graduates, expected: want.graduates },
          graduationTurn: { actual: got.observation.graduationTurn, expected: want.graduationTurn },
          recordHolds: { actual: got.observation.recordHolds, expected: want.recordHolds },
          invariants: { actual: got.violations, expected: null },
        });
        if (mismatch) return { step: index + 1, consumed: index + 1, message: `after ${ops[index]}: ${mismatch}` };
      }
      return null;
    });
    expect(counterexample && formatCounterexample(counterexample, op => op)).toBeNull();
  }, simTimeout(20_000));
});
