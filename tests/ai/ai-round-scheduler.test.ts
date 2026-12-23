import { fixtureValue } from '../helpers/fixture-value';
import { type Draft } from '@/core/types/immutability';
import { describe, expect, it, vi } from 'vitest';
import { EventBus } from '@/core/event-bus';
import { captureAIUsage, usageFailures } from '../simulation/ai-action-usage';
import * as majorTurn from '@/ai/ai-major-turn';
import { createNewGame } from '@/core/game-state';
import {
  getLivingNonHumanMajorIds,
  processNonHumanMajorRound,
  rotateIdsForRound,
} from '@/ai/ai-round-scheduler';
import {
  prepareMajorCivStrategicPlan,
  type PreparedMajorCivPlan,
} from '@/ai/ai-prepared-turn';
import { buildMajorCivPerception } from '@/ai/ai-perception';
import { createEmptyMajorCivPortfolio } from '@/ai/ai-plan-portfolio';
import { foundCity } from '@/systems/city-system';
import type { AIStrategicPlan, Unit } from '@/core/types';
import type { GeneralAbilityMoment } from '@/core/types/general-presentation';
import { makeLivenessGame } from '../systems/helpers/civilization-liveness-fixture';
import { processPreparedAITurn } from '@/ai/basic-ai';
import { processTurn } from '@/core/turn-manager';
import { createEspionageCivState } from '@/systems/espionage-state';
import { createSpyFromUnit } from '@/systems/espionage-spy-lifecycle';
import { assertSimulationEquivalent } from '../helpers/deterministic-state';
import { simTimeout } from '../helpers/sim-timeout';
import { owned, ownedDiplomacy } from '../helpers/owned-state';

function prepared(
  state: ReturnType<typeof createNewGame>,
  civId: string,
  primaryPlan?: Draft<AIStrategicPlan>,
): Omit<PreparedMajorCivPlan, 'portfolio'> & { portfolio: Draft<PreparedMajorCivPlan['portfolio']> } {
  const portfolio = createEmptyMajorCivPortfolio();
  if (primaryPlan) portfolio.primaryPlan = primaryPlan;
  return {
    civId,
    perception: buildMajorCivPerception(state, civId),
    portfolio,
    assignments: {
      portfolio,
      assignmentsByPlanId: primaryPlan ? { [primaryPlan.id]: primaryPlan.assignedUnitIds } : {},
      recoveryUnitIds: [],
      forceDemands: [],
      rejectedByUnitId: {},
    },
    forceDemands: [],
    traces: [{
      actorId: civId,
      turn: state.turn,
      decision: 'objective',
      selectedId: null,
      candidates: [],
    }],
    nationalIntent: {
      current: 'develop', previous: null, selectedTurn: 0, reconsiderAfterTurn: 0,
      shockActive: false, shockFreeStreak: 0, reasonCodes: [],
    },
  };
}

describe('AI round scheduler', () => {
  it('schedules a real settler omitted from its civilization roster', () => {
    const state = makeLivenessGame();
    fixtureValue(state.civilizations['ai-1']).units = [];

    expect(getLivingNonHumanMajorIds(state)).toContain('ai-1');
  });

  it('#1522 emits an observed AI General activation through the round bus', () => {
    const state = createNewGame({
      civType: 'egypt',
      mapSize: 'small',
      opponentCount: 1,
      gameTitle: 'Scheduler general presentation',
      seed: 'scheduler-general-presentation',
    });
    const aiId = 'ai-1';
    state.units['gen-1'] = {
      id: 'gen-1', type: 'great_general', owner: aiId, position: { q: 2, r: 2 },
      movementPointsLeft: 3, health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false,
      generalDefinitionId: 'gen_hannibal',
    } as Unit;
    state.units['hurt-1'] = {
      id: 'hurt-1', type: 'warrior', owner: aiId, position: { q: 3, r: 2 },
      movementPointsLeft: 1, health: 40, experience: 0, hasMoved: false, hasActed: false, isResting: false,
      landSupply: { state: 'severe', hostileUnsupportedTurns: 5, suppliedTurnsSinceRecovery: 0 },
    } as Unit;
    state.civilizations[aiId]!.units = ['gen-1', 'hurt-1'];
    const bus = new EventBus();
    const moments: GeneralAbilityMoment[] = [];
    bus.on('general:ai-command-used', ({ moment }) => moments.push(moment));

    const result = processNonHumanMajorRound(state, bus, {
      prepare: (snapshot, civId) => prepared(snapshot as typeof state, civId),
      executePrepared: current => ({ state: current }),
    });

    expect(moments).toHaveLength(1);
    expect(moments[0]).toMatchObject({ kind: 'rally', civId: aiId, generalUnitId: 'gen-1' });
    expect(result.state.units['hurt-1']!.health).toBeGreaterThan(40);
  });

  it('spends a Seize the Moment grant on the extra attack after the tactical pass', () => {
    const state = createNewGame({
      civType: 'egypt',
      mapSize: 'small',
      opponentCount: 1,
      gameTitle: 'Scheduler seize execution',
      seed: 'scheduler-seize-execution',
    });
    const aiId = 'ai-1';
    state.turn = 5;
    state.units['gen-1'] = {
      id: 'gen-1', type: 'great_general', owner: aiId, position: { q: 2, r: 2 },
      movementPointsLeft: 3, health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false,
      generalDefinitionId: 'gen_hannibal',
    } as Unit;
    // The tactical pass already spent this unit's action; Seize is the only way it can
    // attack again, and only the post-tactical grant can make that attack legal.
    state.units['attacker-1'] = {
      id: 'attacker-1', type: 'swordsman', owner: aiId, position: { q: 3, r: 2 },
      movementPointsLeft: 0, health: 100, experience: 0, hasMoved: true, hasActed: true, isResting: false,
    } as Unit;
    state.units['target-1'] = {
      id: 'target-1', type: 'warrior', owner: 'player', position: { q: 4, r: 2 },
      movementPointsLeft: 2, health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false,
    } as Unit;
    state.civilizations[aiId]!.units = ['gen-1', 'attacker-1'];
    fixtureValue(state.civilizations.player).units = [...fixtureValue(state.civilizations.player).units, 'target-1'];
    ownedDiplomacy(state.civilizations[aiId]).atWarWith = ['player'];
    ownedDiplomacy(fixtureValue(state.civilizations.player)).atWarWith = [aiId];
    owned(state.civilizations[aiId], 'visibility').tiles['4,2'] = 'visible';
    const plan: Draft<AIStrategicPlan> = {
      id: 'plan-1', actorId: aiId, objective: 'capture',
      target: { kind: 'unit', id: 'target-1', lastKnownPosition: { q: 4, r: 2 } },
      theaterId: 'theater-1', phase: 'attacking', reasonCodes: ['nearby-opportunity'], commitment: 1,
      createdTurn: 0, reconsiderAfterTurn: 99, expiresAfterTurn: 99, lastProgressTurn: 0,
      requiredRoles: {}, assignedUnitIds: ['attacker-1'],
    };

    const run = () => captureAIUsage(() => processNonHumanMajorRound(state, new EventBus(), {
      prepare: (snapshot, civId) => prepared(snapshot as typeof state, civId, plan),
      executePrepared: current => ({ state: current }),
    }));

    // Replay the missing post-tactical pass from before 81cb60314. Issuing
    // the charge alone must not satisfy the action usage floor.
    const skipped = vi.spyOn(majorTurn, 'processSeizedUnitActions').mockImplementation(current => current);
    try {
      const wasted = run().usage;
      expect(wasted.seize).toEqual({ attempts: 1, successes: 0, denials: 0 });
      expect(usageFailures(wasted, ['seize'])).toEqual(['seize: zero uses in 1 attempts']);
    } finally {
      skipped.mockRestore();
    }
    const { result, usage } = run();
    expect(usage.seize).toEqual({ attempts: 1, successes: 1, denials: 0 });
    expect(usageFailures(usage, ['seize'])).toEqual([]);
    const after = result.state;
    // The charge was spent and the grant consumed by the one attack it promised.
    expect(after.units['attacker-1']!.hasActed).toBe(true);
    const target = after.units['target-1'];
    expect(target === undefined || target.health < 100).toBe(true);
  });

  it('processes every living non-human civilization once in rotating order', () => {
    const state = createNewGame({
      civType: 'egypt',
      mapSize: 'medium',
      opponentCount: 3,
      gameTitle: 'Scheduler',
      seed: 'scheduler-order',
    });
    state.turn = 1;
    const seen: string[] = [];

    const result = processNonHumanMajorRound(state, new EventBus(), {
      prepare: (snapshot, civId) => prepared(snapshot as typeof state, civId),
      executePrepared: (current, value) => {
        seen.push(value.civId);
        return { state: current };
      },
    });

    expect(seen).toEqual(['ai-2', 'ai-3', 'ai-1']);
    expect(result.state.opponentAI?.lastProcessedRound).toBe(1);
    processNonHumanMajorRound(result.state, new EventBus(), {
      prepare: (snapshot, civId) => prepared(snapshot as typeof state, civId),
      executePrepared: (current, value) => {
        seen.push(value.civId);
        return { state: current };
      },
    });
    expect(seen).toHaveLength(3);
  });

  /**
   * #1934: the round clones once and runs every civilization's turn in place on that copy. The result must be the
   * one a clone per turn gives, and the caller's state must come back untouched.
   */
  // 3.1 s in a loaded full-suite profile; budget from scripts/test-budget.mjs (#2085).
  it('runs every turn on one copy per round with the result of a copy per turn, leaving its input alone', () => {
    let state = createNewGame({
      civType: 'egypt',
      mapSize: 'small',
      opponentCount: 3,
      gameTitle: 'Scheduler in place',
      seed: 'scheduler-in-place',
    });
    // Two idle spies and Spy Networks once ai-1 has a capital: its turn stations one there, a write into the
    // espionage record of the state it runs on, which reaches the caller's state unless the round works on its own
    // copy. (Removing the round's copy fails the "input untouched" check from round 1.)
    const addIdleSpies = () => {
      const civ = state.civilizations['ai-1'];
      expect(fixtureValue(civ).cities.length).toBeGreaterThan(0);
      owned(fixtureValue(civ), 'techState').completed = [...fixtureValue(civ).techState.completed, 'spy-networks'];
      let espionage = state.espionage?.['ai-1'] ?? createEspionageCivState();
      ({ state: espionage } = createSpyFromUnit(espionage, 'scheduler-spy-1', 'ai-1', 'spy_scout', 'scheduler-spy-1'));
      ({ state: espionage } = createSpyFromUnit(espionage, 'scheduler-spy-2', 'ai-1', 'spy_scout', 'scheduler-spy-2'));
      state.espionage = { ...state.espionage, 'ai-1': espionage };
    };
    for (let round = 0; round < 6; round += 1) {
      if (round === 1) addIdleSpies();
      const before = structuredClone(state);
      const inPlace = processNonHumanMajorRound(state, new EventBus());
      assertSimulationEquivalent(state, before, `round ${round}: input untouched`);
      const cloning = processNonHumanMajorRound(state, new EventBus(), { executePrepared: processPreparedAITurn });
      assertSimulationEquivalent(inPlace.state, cloning.state, `round ${round}: same result`);
      expect(inPlace.traces).toEqual(cloning.traces);
      state = processTurn(inPlace.state, new EventBus());
    }
    expect(Object.values(fixtureValue(state.espionage!['ai-1']).spies).map(spy => spy.status)).toContain('embedded');
    expect(state.turn).toBeGreaterThan(5);
  }, simTimeout(1_560));

  // 2.6 s in a loaded full-suite profile; budget from scripts/test-budget.mjs (#2085).
  it('with an owned input, skips the execution copy and plays the same round (#1934)', () => {
    let state = createNewGame({
      civType: 'egypt',
      mapSize: 'small',
      opponentCount: 3,
      gameTitle: 'Scheduler owned input',
      seed: 'scheduler-owned-input',
    });
    const isWholeState = (value: unknown) => Boolean(value && typeof value === 'object'
      && 'civilizations' in value && 'map' in value && 'units' in value);
    const run = (input: typeof state, ownsInput: boolean) => {
      const clone = vi.spyOn(globalThis, 'structuredClone');
      const result = processNonHumanMajorRound(input, new EventBus(), { ownsInput });
      const wholeStateCopies = clone.mock.calls.filter(([value]) => isWholeState(value)).length;
      clone.mockRestore();
      return { result, wholeStateCopies };
    };
    for (let round = 0; round < 6; round += 1) {
      const copying = run(structuredClone(state), false);
      const owned = run(structuredClone(state), true);
      expect(copying.wholeStateCopies - owned.wholeStateCopies, `round ${round}`).toBe(1);
      assertSimulationEquivalent(owned.result.state, copying.result.state, `round ${round}: same result`);
      expect(owned.result.traces).toEqual(copying.result.traces);
      state = processTurn(owned.result.state, new EventBus());
    }
  }, simTimeout(1_285));

  it('excludes humans, eliminated AI, and inert empty records but includes cityless settlers', () => {
    const state = createNewGame({
      civType: 'egypt',
      mapSize: 'medium',
      opponentCount: 3,
      gameTitle: 'Eligibility',
      seed: 'scheduler-eligibility',
    });
    fixtureValue(state.civilizations['ai-1']).isEliminated = true;
    fixtureValue(state.civilizations['ai-2']).cities = [];
    expect(fixtureValue(state.civilizations['ai-2']).units.some(id => state.units[id]?.owner === 'ai-2')).toBe(true);
    fixtureValue(state.civilizations['ai-3']).cities = [];
    fixtureValue(state.civilizations['ai-3']).units = [];
    for (const [unitId, unit] of Object.entries(state.units)) {
      if (unit.owner === 'ai-3') delete state.units[unitId];
    }

    expect(getLivingNonHumanMajorIds(state)).toEqual(['ai-2']);
  });

  it('freezes the actor list so AI records added during execution wait until next round', () => {
    const state = createNewGame(undefined, 'scheduler-frozen', 'small');
    const executePrepared = vi.fn((current, value: PreparedMajorCivPlan) => {
      if (value.civId === 'ai-1') {
        current.civilizations['ai-new'] = {
          ...structuredClone(current.civilizations['ai-1']),
          id: 'ai-new',
          name: 'Late Arrival',
        };
      }
      return { state: current };
    });

    processNonHumanMajorRound(state, new EventBus(), {
      prepare: (snapshot, civId) => prepared(snapshot as typeof state, civId),
      executePrepared,
    });

    expect(executePrepared).toHaveBeenCalledTimes(1);
    expect(executePrepared.mock.calls.every(([, value]) => value.civId !== 'ai-new')).toBe(true);
  });

  it('handles zero actors and negative or large rotation rounds deterministically', () => {
    expect(rotateIdsForRound([], 4)).toEqual([]);
    expect(rotateIdsForRound(['a', 'b', 'c'], -1)).toEqual(['c', 'a', 'b']);
    expect(rotateIdsForRound(['a', 'b', 'c'], 7)).toEqual(['b', 'c', 'a']);
  });

  it('plans every actor from the same immutable pre-AI snapshot', () => {
    const state = createNewGame({
      civType: 'egypt',
      mapSize: 'medium',
      opponentCount: 2,
      gameTitle: 'Shared snapshot',
      seed: 'scheduler-snapshot',
    });
    const snapshots: Readonly<typeof state>[] = [];

    const result = processNonHumanMajorRound(state, new EventBus(), {
      prepare: (snapshot, civId) => {
        snapshots.push(snapshot);
        return prepared(snapshot as typeof state, civId);
      },
      executePrepared: current => ({ state: current }),
    });

    expect(snapshots).toHaveLength(2);
    expect(snapshots[0]).toBe(snapshots[1]);
    expect(snapshots[0]).not.toBe(result.state);
    expect(result.traces).toHaveLength(2);
    expect((result.state as typeof result.state & { traces?: unknown }).traces).toBeUndefined();
  });

  it('passes each actor its own prepared perception, assignments, and demand', () => {
    const state = createNewGame({
      civType: 'egypt',
      mapSize: 'medium',
      opponentCount: 2,
      gameTitle: 'Prepared identity',
      seed: 'scheduler-prepared-identity',
    });
    const seen: PreparedMajorCivPlan[] = [];

    processNonHumanMajorRound(state, new EventBus(), {
      prepare: (snapshot, civId) => {
        const value = prepared(snapshot as typeof state, civId);
        value.portfolio.primaryPlan = {
          id: `plan-${civId}`,
          actorId: civId,
          objective: 'expand',
          target: {
            kind: 'region',
            id: `region-${civId}`,
            anchor: { q: 0, r: 0 },
          },
          theaterId: 'home',
          phase: 'mobilizing',
          reasonCodes: ['nearby-opportunity'],
          commitment: 0.5,
          createdTurn: state.turn,
          reconsiderAfterTurn: state.turn + 2,
          expiresAfterTurn: state.turn + 8,
          lastProgressTurn: state.turn,
          requiredRoles: { settlement: 1 },
          assignedUnitIds: [],
        };
        value.forceDemands = [{
          role: 'frontline',
          desired: 1,
          assigned: 0,
          missing: 1,
          priority: 100,
          sourcePlanIds: [`plan-${civId}`],
        }];
        return value;
      },
      executePrepared: (current, value) => {
        seen.push(value);
        return { state: current };
      },
    });

    expect(seen.map(value => value.civId).sort()).toEqual(['ai-1', 'ai-2']);
    for (const value of seen) {
      expect(value.perception.actorId).toBe(value.civId);
      expect(value.assignments.portfolio).toBe(value.portfolio);
      expect(fixtureValue(value.forceDemands[0]).sourcePlanIds).toEqual([`plan-${value.civId}`]);
    }
  });

  it('executes the prepared strategic path by default when planning is enabled', () => {
    const state = createNewGame(undefined, 'scheduler-live-strategy', 'small');
    const settlerId = fixtureValue(state.civilizations['ai-1']).units
      .find(unitId => state.units[unitId]?.type === 'settler');
    if (!settlerId) throw new Error('missing AI settler');
    const founded = vi.fn();
    const bus = new EventBus();
    bus.on('city:founded', founded);

    const result = processNonHumanMajorRound(state, bus, {
      prepare: (snapshot, civId) => {
        const value = prepared(snapshot as typeof state, civId);
        const settler = state.units[settlerId];
        value.portfolio.primaryPlan = {
          id: 'settle-home',
          actorId: civId,
          objective: 'expand',
          target: {
            kind: 'region',
            id: 'home',
            anchor: { ...fixtureValue(settler).position },
          },
          theaterId: 'home',
          phase: 'attacking',
          reasonCodes: ['nearby-opportunity'],
          commitment: 0.5,
          createdTurn: state.turn,
          reconsiderAfterTurn: state.turn + 2,
          expiresAfterTurn: state.turn + 8,
          lastProgressTurn: state.turn,
          requiredRoles: { settlement: 1 },
          assignedUnitIds: [settlerId],
        };
        value.assignments.assignmentsByPlanId = {
          'settle-home': [settlerId],
        };
        return value;
      },
    });

    expect(result.state.units[settlerId]).toBeUndefined();
    expect(fixtureValue(result.state.civilizations['ai-1']).cities).toHaveLength(1);
    expect(founded).toHaveBeenCalledOnce();
  });

  it('drops a stale primary action while preserving valid defense work', () => {
    const state = createNewGame({
      civType: 'egypt',
      mapSize: 'medium',
      opponentCount: 2,
      gameTitle: 'Stale target',
      seed: 'scheduler-stale-target',
    });
    state.turn = 0;
    const playerSettler = fixtureValue(state.civilizations.player).units
      .map(id => state.units[id])
      .find(unit => unit?.type === 'settler')!;
    const targetCity = foundCity('player', playerSettler.position, state.map, state.idCounters);
    state.cities[targetCity.id] = targetCity;
    fixtureValue(state.civilizations.player).cities.push(targetCity.id);
    const aiTwoSettler = fixtureValue(state.civilizations['ai-2']).units
      .map(id => state.units[id])
      .find(unit => unit?.type === 'settler')!;
    const defendedCity = foundCity('ai-2', aiTwoSettler.position, state.map, state.idCounters);
    state.cities[defendedCity.id] = defendedCity;
    fixtureValue(state.civilizations['ai-2']).cities.push(defendedCity.id);
    const executed: PreparedMajorCivPlan[] = [];

    const result = processNonHumanMajorRound(state, new EventBus(), {
      prepare: (snapshot, civId) => {
        const value = prepared(snapshot as typeof state, civId);
        if (civId === 'ai-2') {
          value.portfolio.primaryPlan = {
            id: 'capture-target',
            actorId: civId,
            objective: 'capture',
            target: { kind: 'city', id: targetCity.id, lastKnownPosition: targetCity.position },
            theaterId: 'test',
            phase: 'attacking',
            reasonCodes: ['nearby-opportunity'],
            commitment: 0.5,
            createdTurn: 0,
            reconsiderAfterTurn: 1,
            expiresAfterTurn: 5,
            lastProgressTurn: 0,
            requiredRoles: { capture: 1 },
            assignedUnitIds: [],
          };
          value.portfolio.defensePlansByCityId[defendedCity.id] = {
            id: 'defend-home',
            actorId: civId,
            objective: 'defend',
            target: {
              kind: 'city',
              id: defendedCity.id,
              lastKnownPosition: defendedCity.position,
            },
            theaterId: 'home',
            phase: 'mobilizing',
            reasonCodes: ['urgent-defense'],
            commitment: 1,
            createdTurn: 0,
            reconsiderAfterTurn: 1,
            expiresAfterTurn: 5,
            lastProgressTurn: 0,
            requiredRoles: { frontline: 1 },
            assignedUnitIds: [],
          };
        }
        return value;
      },
      executePrepared: (current, value) => {
        executed.push(value);
        if (value.civId === 'ai-1') {
          const next = structuredClone(current);
          delete next.cities[targetCity.id];
          return { state: next };
        }
        return { state: current };
      },
    });

    expect(executed.map(value => value.civId)).toEqual(['ai-1', 'ai-2']);
    expect(fixtureValue(executed[1]).portfolio.primaryPlan).toBeNull();
    expect(fixtureValue(executed[1]).portfolio.defensePlansByCityId[defendedCity.id]).toBeDefined();
    expect(result.state.opponentAI?.majorCivs['ai-2']?.primaryPlan).toBeNull();
  });

  it('#1088: does not wipe a consolidating capture plan just because the target is now owned', () => {
    // Mirror of `selectPrimaryPlan`'s own consolidating exemption (ai-plan-portfolio.ts)
    // at this second revalidation site -- pre-fix, `planTargetIsStale` treated "capture
    // objective, city now owned by us" as ALWAYS stale, which is exactly the state a
    // freshly-captured city is in the instant its plan enters `consolidating`. Without
    // this fix here too, the plan survives `selectPrimaryPlan` during prepare() only to
    // be wiped again right before execution, every single round -- confirmed via a real
    // campaign trace during implementation (the first fix alone caused the domination
    // campaign integration test to never win within its round cap).
    const state = createNewGame({
      civType: 'egypt',
      mapSize: 'medium',
      opponentCount: 2,
      gameTitle: 'Consolidating capture',
      seed: 'scheduler-consolidating-capture',
    });
    state.turn = 0;
    const aiTwoSettler = fixtureValue(state.civilizations['ai-2']).units
      .map(id => state.units[id])
      .find(unit => unit?.type === 'settler')!;
    const capturedCity = foundCity('ai-2', aiTwoSettler.position, state.map, state.idCounters);
    state.cities[capturedCity.id] = capturedCity;
    fixtureValue(state.civilizations['ai-2']).cities.push(capturedCity.id);

    const consolidatingPlan: Draft<AIStrategicPlan> = {
      id: 'capture-consolidating',
      actorId: 'ai-2',
      objective: 'capture',
      target: { kind: 'city', id: capturedCity.id, lastKnownPosition: capturedCity.position },
      theaterId: 'test',
      phase: 'consolidating',
      reasonCodes: ['continue-active-war'],
      commitment: 0.25,
      createdTurn: 0,
      reconsiderAfterTurn: 3,
      expiresAfterTurn: 12,
      lastProgressTurn: 0,
      requiredRoles: { frontline: 1, capture: 1 },
      assignedUnitIds: [],
    };

    const executed: PreparedMajorCivPlan[] = [];
    const result = processNonHumanMajorRound(state, new EventBus(), {
      prepare: (snapshot, civId) => {
        const value = prepared(snapshot as typeof state, civId);
        if (civId === 'ai-2') value.portfolio.primaryPlan = consolidatingPlan;
        return value;
      },
      executePrepared: (current, value) => {
        executed.push(value);
        return { state: current };
      },
    });

    const aiTwoExecuted = executed.find(value => value.civId === 'ai-2');
    expect(aiTwoExecuted?.portfolio.primaryPlan?.id).toBe('capture-consolidating');
    expect(aiTwoExecuted?.portfolio.primaryPlan?.phase).toBe('consolidating');
    expect(result.state.opponentAI?.majorCivs['ai-2']?.primaryPlan?.id).toBe('capture-consolidating');
  });

  it('#1088: still treats an owned capture target as stale when the plan is not consolidating', () => {
    // Regression guard for the pre-existing, still-correct behavior: a plan that is
    // NOT consolidating (e.g. still 'advancing', a stale fixture shape) against a city
    // it already owns is not a real in-progress consolidation and must still be wiped.
    const state = createNewGame({
      civType: 'egypt',
      mapSize: 'medium',
      opponentCount: 2,
      gameTitle: 'Owned but not consolidating',
      seed: 'scheduler-owned-not-consolidating',
    });
    state.turn = 0;
    const aiTwoSettler = fixtureValue(state.civilizations['ai-2']).units
      .map(id => state.units[id])
      .find(unit => unit?.type === 'settler')!;
    const ownedCity = foundCity('ai-2', aiTwoSettler.position, state.map, state.idCounters);
    state.cities[ownedCity.id] = ownedCity;
    fixtureValue(state.civilizations['ai-2']).cities.push(ownedCity.id);

    const advancingPlan: Draft<AIStrategicPlan> = {
      id: 'capture-advancing-but-owned',
      actorId: 'ai-2',
      objective: 'capture',
      target: { kind: 'city', id: ownedCity.id, lastKnownPosition: ownedCity.position },
      theaterId: 'test',
      phase: 'advancing',
      reasonCodes: ['nearby-opportunity'],
      commitment: 0.25,
      createdTurn: 0,
      reconsiderAfterTurn: 3,
      expiresAfterTurn: 12,
      lastProgressTurn: 0,
      requiredRoles: { frontline: 1, capture: 1 },
      assignedUnitIds: [],
    };

    const executed: PreparedMajorCivPlan[] = [];
    processNonHumanMajorRound(state, new EventBus(), {
      prepare: (snapshot, civId) => {
        const value = prepared(snapshot as typeof state, civId);
        if (civId === 'ai-2') value.portfolio.primaryPlan = advancingPlan;
        return value;
      },
      executePrepared: (current, value) => {
        executed.push(value);
        return { state: current };
      },
    });

    const aiTwoExecuted = executed.find(value => value.civId === 'ai-2');
    expect(aiTwoExecuted?.portfolio.primaryPlan).toBeNull();
  });

  it('removes stale defense plans before prepared execution', () => {
    const state = createNewGame({
      civType: 'egypt',
      mapSize: 'medium',
      opponentCount: 2,
      gameTitle: 'Stale defense',
      seed: 'scheduler-stale-defense',
    });
    state.turn = 0;
    const aiTwoSettler = fixtureValue(state.civilizations['ai-2']).units
      .map(id => state.units[id])
      .find(unit => unit?.type === 'settler')!;
    const defendedCity = foundCity('ai-2', aiTwoSettler.position, state.map, state.idCounters);
    state.cities[defendedCity.id] = defendedCity;
    fixtureValue(state.civilizations['ai-2']).cities.push(defendedCity.id);
    let executedAiTwo: PreparedMajorCivPlan | null = null;

    const result = processNonHumanMajorRound(state, new EventBus(), {
      prepare: (snapshot, civId) => {
        const value = prepared(snapshot as typeof state, civId);
        if (civId === 'ai-2') {
          value.portfolio.primaryPlan = {
            id: 'expand-valid',
            actorId: civId,
            objective: 'expand',
            target: {
              kind: 'region',
              id: 'safe-region',
              anchor: aiTwoSettler.position,
            },
            theaterId: 'home',
            phase: 'mobilizing',
            reasonCodes: ['nearby-opportunity'],
            commitment: 0.5,
            createdTurn: 0,
            reconsiderAfterTurn: 2,
            expiresAfterTurn: 8,
            lastProgressTurn: 0,
            requiredRoles: { settlement: 1 },
            assignedUnitIds: [],
          };
          value.portfolio.defensePlansByCityId[defendedCity.id] = {
            id: 'defend-stale',
            actorId: civId,
            objective: 'defend',
            target: {
              kind: 'city',
              id: defendedCity.id,
              lastKnownPosition: defendedCity.position,
            },
            theaterId: 'home',
            phase: 'mobilizing',
            reasonCodes: ['urgent-defense'],
            commitment: 1,
            createdTurn: 0,
            reconsiderAfterTurn: 1,
            expiresAfterTurn: 6,
            lastProgressTurn: 0,
            requiredRoles: { frontline: 1 },
            assignedUnitIds: [],
          };
          value.forceDemands = [{
            role: 'frontline',
            desired: 2,
            assigned: 0,
            missing: 2,
            priority: 600,
            sourcePlanIds: ['defend-stale', 'expand-valid'],
          }, {
            role: 'recon',
            desired: 1,
            assigned: 0,
            missing: 1,
            priority: 600,
            sourcePlanIds: ['defend-stale'],
          }];
          value.assignments.forceDemands = value.forceDemands;
        }
        return value;
      },
      executePrepared: (current, value) => {
        if (value.civId === 'ai-1') {
          const next = structuredClone(current);
          delete next.cities[defendedCity.id];
          return { state: next };
        }
        executedAiTwo = value;
        return { state: current };
      },
    });

    expect(executedAiTwo).not.toBeNull();
    expect(executedAiTwo!.portfolio.defensePlansByCityId).toEqual({});
    expect(executedAiTwo!.forceDemands).toEqual([
      expect.objectContaining({
        role: 'frontline',
        sourcePlanIds: ['expand-valid'],
      }),
    ]);
    expect(result.state.opponentAI?.majorCivs['ai-2']?.defensePlansByCityId).toEqual({});
  });

  it('preserves plan-agnostic standing demands through revalidation (#1116, #1874)', () => {
    // #1116: worker-infrastructure (and observed-armor/-air, remembered-armor/-air,
    // domination-threat:*) are recomputed fresh every round from world observation --
    // none of them name a real AIStrategicPlan, so none of them should ever be checked
    // against validPlanIds. Before the fix, every one of these was silently dropped
    // here because only 'objective-readiness' and 'defense-overflow:' were allowlisted.
    const state = createNewGame({
      civType: 'egypt',
      mapSize: 'medium',
      opponentCount: 2,
      gameTitle: 'Plan-agnostic demands',
      seed: 'scheduler-plan-agnostic-demands',
    });
    let executedAiOne: PreparedMajorCivPlan | null = null;

    processNonHumanMajorRound(state, new EventBus(), {
      prepare: (snapshot, civId) => {
        const value = prepared(snapshot as typeof state, civId);
        if (civId === 'ai-1') {
          value.forceDemands = [
            {
              role: 'worker',
              desired: 1,
              assigned: 0,
              missing: 1,
              priority: 40,
              sourcePlanIds: ['worker-infrastructure'],
            },
            {
              role: 'anti-armor',
              desired: 1,
              assigned: 0,
              missing: 1,
              priority: 180,
              sourcePlanIds: ['observed-armor'],
            },
            {
              role: 'air-defense',
              desired: 1,
              assigned: 0,
              missing: 1,
              priority: 80,
              sourcePlanIds: ['remembered-air'],
            },
            {
              role: 'frontline',
              desired: 1,
              assigned: 0,
              missing: 1,
              priority: 220,
              sourcePlanIds: ['domination-threat:ai-2'],
            },
            // #1874: the standing home guard and a crisis response nobody could carry out
            // were both dropped here, so neither ever reached production in a real round.
            {
              role: 'mobile',
              desired: 1,
              assigned: 0,
              missing: 1,
              priority: 60,
              sourcePlanIds: ['home-guard'],
            },
            {
              role: 'naval-combat',
              desired: 1,
              assigned: 0,
              missing: 1,
              priority: 90,
              sourcePlanIds: ['crisis-response-readiness'],
            },
            // A genuinely unknown, non-plan source id must still be dropped -- the
            // fix allowlists a specific known taxonomy, not "anything not a plan".
            {
              role: 'recon',
              desired: 1,
              assigned: 0,
              missing: 1,
              priority: 50,
              sourcePlanIds: ['not-a-real-source'],
            },
          ];
        }
        return value;
      },
      executePrepared: (current, value) => {
        if (value.civId === 'ai-1') executedAiOne = value;
        return { state: current };
      },
    });

    expect(executedAiOne).not.toBeNull();
    expect(executedAiOne!.forceDemands.map(demand => demand.role).sort()).toEqual([
      'air-defense',
      'anti-armor',
      'frontline',
      'mobile',
      'naval-combat',
      'worker',
    ]);
    expect(executedAiOne!.forceDemands.find(demand => demand.role === 'recon')).toBeUndefined();
  });

  it('switches a defended city to production focus, and back once the threat clears (#1116 follow-up)', () => {
    const state = createNewGame({
      civType: 'egypt',
      mapSize: 'medium',
      opponentCount: 2,
      gameTitle: 'City focus follow-up',
      seed: 'scheduler-city-focus',
    });
    state.turn = 0;
    const aiTwoSettler = fixtureValue(state.civilizations['ai-2']).units
      .map(id => state.units[id])
      .find(unit => unit?.type === 'settler')!;
    const defendedCity = foundCity('ai-2', aiTwoSettler.position, state.map, state.idCounters);
    state.cities[defendedCity.id] = defendedCity;
    fixtureValue(state.civilizations['ai-2']).cities.push(defendedCity.id);
    expect(defendedCity.focus).toBe('balanced');

    const defensePlan: Draft<AIStrategicPlan> = {
      id: 'defend-home',
      actorId: 'ai-2',
      objective: 'defend' as const,
      target: {
        kind: 'city' as const,
        id: defendedCity.id,
        lastKnownPosition: defendedCity.position,
      },
      theaterId: 'home',
      phase: 'mobilizing' as const,
      reasonCodes: ['urgent-defense'],
      commitment: 1,
      createdTurn: 0,
      reconsiderAfterTurn: 1,
      expiresAfterTurn: 5,
      lastProgressTurn: 0,
      requiredRoles: { frontline: 1 },
      assignedUnitIds: [],
    };

    const underThreat = processNonHumanMajorRound(state, new EventBus(), {
      prepare: (snapshot, civId) => {
        const value = prepared(snapshot as typeof state, civId);
        if (civId === 'ai-2') value.portfolio.defensePlansByCityId[defendedCity.id] = defensePlan;
        return value;
      },
    });
    expect(underThreat.state.cities[defendedCity.id]?.focus).toBe('production');

    const nextRoundState = { ...underThreat.state, turn: underThreat.state.turn + 1 };
    const threatCleared = processNonHumanMajorRound(nextRoundState, new EventBus(), {
      prepare: (snapshot, civId) => prepared(snapshot as typeof state, civId),
    });
    expect(threatCleared.state.cities[defendedCity.id]?.focus).toBe('balanced');

    // #1693: a defense plan that already has its defender does not need production focus.
    const defenderId = fixtureValue(state.civilizations['ai-2']).units.find(id => state.units[id]?.type !== 'settler')!;
    const staffed = processNonHumanMajorRound(state, new EventBus(), {
      prepare: (snapshot, civId) => {
        const value = prepared(snapshot as typeof state, civId);
        if (civId === 'ai-2') {
          value.portfolio.defensePlansByCityId[defendedCity.id] = { ...defensePlan, assignedUnitIds: [defenderId] };
          value.assignments.assignmentsByPlanId[defensePlan.id] = [defenderId];
        }
        return value;
      },
    });
    expect(staffed.state.cities[defendedCity.id]?.focus).toBe('balanced');
  });

  it('skips a resource objective claimed peacefully after preparation', () => {
    const state = createNewGame({
      civType: 'egypt',
      mapSize: 'small',
      opponentCount: 2,
      gameTitle: 'Stale resource',
      seed: 'scheduler-stale-resource',
    });
    state.turn = 0;
    const targetTile = fixtureValue(Object.values(owned(state, 'map').tiles)[0]);
    targetTile.resource = 'iron';
    targetTile.owner = null;
    const executed: Array<{
      civId: string;
      hasPrimaryPlan: boolean;
    }> = [];

    const result = processNonHumanMajorRound(state, new EventBus(), {
      prepare: (snapshot, civId) => {
        const value = prepared(snapshot as typeof state, civId);
        if (civId === 'ai-2') {
          value.portfolio.primaryPlan = {
            id: 'secure-iron',
            actorId: civId,
            objective: 'secure-resource',
            target: {
              kind: 'resource',
              resource: 'iron',
              position: targetTile.coord,
            },
            theaterId: 'resource',
            phase: 'mobilizing',
            reasonCodes: ['nearby-opportunity'],
            commitment: 0.5,
            createdTurn: 0,
            reconsiderAfterTurn: 2,
            expiresAfterTurn: 8,
            lastProgressTurn: 0,
            requiredRoles: { 'resource-expedition': 1 },
            assignedUnitIds: [],
          };
        }
        return value;
      },
      executePrepared: (current, value) => {
        executed.push({
          civId: value.civId,
          hasPrimaryPlan: value.portfolio.primaryPlan !== null,
        });
        if (value.civId === 'ai-1') {
          const next = structuredClone(current);
          fixtureValue(owned(next, 'map').tiles[`${targetTile.coord.q},${targetTile.coord.r}`]).owner = 'player';
          return { state: next };
        }
        return { state: current };
      },
    });

    expect(executed).toEqual([
      { civId: 'ai-1', hasPrimaryPlan: false },
      { civId: 'ai-2', hasPrimaryPlan: false },
    ]);
    expect(result.state.opponentAI?.majorCivs['ai-2']?.primaryPlan).toBeNull();
  });

  it('isolates a failed actor preparation and reports it without blocking peers', () => {
    const state = createNewGame({
      civType: 'egypt',
      mapSize: 'small',
      opponentCount: 2,
      gameTitle: 'Planner isolation',
      seed: 'scheduler-wrong-actor',
    });
    const executed: string[] = [];

    const result = processNonHumanMajorRound(state, new EventBus(), {
      prepare: (snapshot, civId) => civId === 'ai-1'
        ? {
            ...prepared(snapshot as typeof state, civId),
            civId: 'player',
          }
        : prepared(snapshot as typeof state, civId),
      executePrepared: (current, value) => {
        executed.push(value.civId);
        return { state: current };
      },
    });

    expect(executed).toEqual(['ai-2']);
    expect(result.planningErrors).toEqual([expect.objectContaining({
      actorId: 'ai-1',
      phase: 'prepare',
      message: expect.stringMatching(/prepared actor/i),
    })]);
  });

  it('never plans or executes additional hot-seat humans', () => {
    const state = createNewGame({
      civType: 'egypt',
      mapSize: 'medium',
      opponentCount: 2,
      gameTitle: 'Hot seat scheduler',
      seed: 'scheduler-hot-seat',
    });
    fixtureValue(state.civilizations['ai-2']).isHuman = true;
    const preparedIds: string[] = [];
    const executedIds: string[] = [];

    processNonHumanMajorRound(state, new EventBus(), {
      prepare: (snapshot, civId) => {
        preparedIds.push(civId);
        return prepared(snapshot as typeof state, civId);
      },
      executePrepared: (current, value) => {
        executedIds.push(value.civId);
        return { state: current };
      },
    });

    expect(preparedIds).toEqual(['ai-1']);
    expect(executedIds).toEqual(['ai-1']);
  });
});

describe('#544 MR5 — General command runs during the AI round', () => {
  it('an AI General with a low-health, out-of-supply ally nearby has Rallied it by the end of the round', () => {
    const state = createNewGame({
      civType: 'egypt',
      mapSize: 'medium',
      opponentCount: 1,
      gameTitle: 'General command',
      seed: 'scheduler-general-1',
    });
    state.units['gen-1'] = {
      id: 'gen-1', type: 'great_general', owner: 'ai-1', position: { q: 0, r: 0 },
      movementPointsLeft: 3, health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false,
      generalDefinitionId: 'gen_ramesses',
    } as Unit;
    state.units['ally-1'] = {
      id: 'ally-1', type: 'warrior', owner: 'ai-1', position: { q: 1, r: 0 },
      movementPointsLeft: 1, health: 40, experience: 0, hasMoved: false, hasActed: false, isResting: false,
      landSupply: { state: 'severe', hostileUnsupportedTurns: 5, suppliedTurnsSinceRecovery: 0 },
    } as Unit;
    state.civilizations['ai-1']!.units = [...state.civilizations['ai-1']!.units, 'gen-1', 'ally-1'];

    const result = processNonHumanMajorRound(state, new EventBus(), {
      prepare: (snapshot, civId) => prepared(snapshot as typeof state, civId),
      executePrepared: (current) => ({ state: current }),
    });

    expect(result.state.units['ally-1']!.health).toBeGreaterThan(40);
    expect(result.state.units['ally-1']!.landSupply?.state).not.toBe('severe');
  });

  it('post-tactical Seize respects mobilizing allowOffensiveActions=false instead of bypassing processSeizedUnitActions (#1903)', () => {
    const state = createNewGame({
      civType: 'rome',
      mapSize: 'small',
      opponentCount: 1,
      gameTitle: 'Scheduler seize mobilization gate',
      seed: 'scheduler-seize-mobilizing',
    });
    const aiId = 'ai-1';
    state.turn = 5;
    state.units['gen-1'] = {
      id: 'gen-1', type: 'great_general', owner: aiId, position: { q: 2, r: 2 },
      movementPointsLeft: 3, health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false,
      generalDefinitionId: 'gen_hannibal',
    } as Unit;
    state.units['attacker-1'] = {
      id: 'attacker-1', type: 'swordsman', owner: aiId, position: { q: 3, r: 2 },
      movementPointsLeft: 0, health: 100, experience: 0, hasMoved: true, hasActed: true, isResting: false,
    } as Unit;
    state.units['target-1'] = {
      id: 'target-1', type: 'warrior', owner: 'player', position: { q: 4, r: 2 },
      movementPointsLeft: 2, health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false,
    } as Unit;
    state.civilizations[aiId]!.units = ['gen-1', 'attacker-1'];
    fixtureValue(state.civilizations.player).units = [...fixtureValue(state.civilizations.player).units, 'target-1'];
    ownedDiplomacy(state.civilizations[aiId]).atWarWith = ['player'];
    ownedDiplomacy(fixtureValue(state.civilizations.player)).atWarWith = [aiId];
    owned(state.civilizations[aiId], 'visibility').tiles['4,2'] = 'visible';
    const mobilizingPlan: Draft<AIStrategicPlan> = {
      id: 'plan-mob', actorId: aiId, objective: 'capture',
      target: { kind: 'unit', id: 'target-1', lastKnownPosition: { q: 4, r: 2 } },
      theaterId: 'theater-1', phase: 'mobilizing', reasonCodes: ['nearby-opportunity'], commitment: 1,
      createdTurn: 0, reconsiderAfterTurn: 99, expiresAfterTurn: 99, lastProgressTurn: 0,
      requiredRoles: {}, assignedUnitIds: ['attacker-1'],
    };

    const result = processNonHumanMajorRound(state, new EventBus(), {
      prepare: (snapshot, civId) => prepared(snapshot as typeof state, civId, mobilizingPlan),
      executePrepared: current => ({ state: current }),
    });

    // Target must remain untouched because the mobilizing plan withholds offensive actions.
    expect(result.state.units['target-1']?.health).toBe(100);
    expect(result.state.units['attacker-1']?.seizeGrantedBy).toBeUndefined();
  });

  it('built-in prepareMajorCivStrategicPlan is read-only on a deeply frozen state (#1956)', () => {
    const freezeAll = <T>(value: T, seen = new WeakSet<object>()): T => {
      if (!value || typeof value !== 'object' || seen.has(value as object)) return value;
      seen.add(value as object);
      for (const child of Object.values(value as Record<string, unknown>)) freezeAll(child, seen);
      return Object.freeze(value);
    };
    const state = freezeAll(createNewGame({
      civType: 'rome',
      mapSize: 'small',
      opponentCount: 2,
      gameTitle: 'Read-only built-in planner',
      seed: 'scheduler-readonly-planner',
    }));

    const plan = prepareMajorCivStrategicPlan(state, 'ai-1');
    expect(plan.civId).toBe('ai-1');
    expect(plan.traces.length).toBeGreaterThanOrEqual(0);
  });

  it('produces byte-identical round state and decision traces across repeated multi-era execution (#2252)', () => {
    for (const era of [1, 4, 8] as const) {
      const base = createNewGame({
        civType: 'rome',
        mapSize: 'small',
        opponentCount: 3,
        gameTitle: `Wave 2A equivalence era ${era}`,
        seed: `wave2a-equiv-era-${era}`,
      });
      base.era = era;
      base.turn = era * 12;

      const first = processNonHumanMajorRound(structuredClone(base), new EventBus());
      const second = processNonHumanMajorRound(structuredClone(base), new EventBus());

      expect(first.planningErrors).toEqual([]);
      expect(second.state).toEqual(first.state);
      expect(second.traces).toEqual(first.traces);
    }
  });
});

