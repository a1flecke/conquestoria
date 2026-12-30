import { describe, expect, it } from 'vitest';
import { processNonHumanMajorRound } from '@/engine/ai/ai-round-scheduler';
import { runCompletedRound } from '@/engine/turn/completed-round-orchestrator';
import { processTurn } from '@/engine/turn/turn-manager';
import type { GameState } from '@/core/types';
import { workingStateOf, type WorkingState } from '@/core/working-state';
import { EventBus, published } from '@/kernel/event-bus';
import { processCrisisScheduler } from '@/systems/crisis-system';
import { processImprovementTurns } from '@/domain/units/improvements.turn';
import { processStampedeScheduling } from '@/systems/stampede-system';
import { getEraAdvancementTechs, resolveCivilizationEra } from '@/domain/research/civilization-era.queries';
import { createMicroBoard } from '../helpers/micro-board';

// #529 MR3: with `aiPressure: 'full'` an AI civilization is pressed as hard as the human. #2300 (ai-10x) proves it
// on the two schedulers directly: one human and one AI with mirror-image empires on a uniform board, so nothing but
// the scheduling rules can tell them apart. No map, barbarian camp or play style enters the comparison.
const TRIALS = 1000;
const HUMAN = 'player';
const AI = 'ai-1';

function techsThrough(era: number): string[] {
  return Array.from({ length: era - 1 }, (_, index) => index + 2).flatMap(next => {
    const techs = getEraAdvancementTechs(next);
    return techs.slice(0, Math.ceil(techs.length * 0.5)).map(tech => tech.id);
  });
}

function mirrorBoard(aiPressure: 'full' | 'pirates' = 'full'): WorkingState {
  const board = createMicroBoard({
    seed: 'world-pressure-fairness',
    width: 20,
    height: 10,
    turn: 40,
    civs: {
      [HUMAN]: { civType: 'generic', units: [], cities: [{ q: 4, r: 2 }, { q: 4, r: 7 }], techs: techsThrough(3) },
      [AI]: { civType: 'generic', units: [], cities: [{ q: 14, r: 2 }, { q: 14, r: 7 }], techs: techsThrough(3) },
    },
  });
  board.settings = { ...board.settings, aiPressure };
  return board;
}

const hasCrisis = (state: GameState, civId: string): boolean =>
  Object.values(state.activeCrises ?? {}).some(crisis => crisis.targetCivId === civId);
const hasStampede = (state: GameState, civId: string): boolean => state.stampedes?.[civId]?.phase !== undefined;

describe('world pressure fairness (#529 MR3)', () => {
  it('starts a crisis for the AI exactly when it starts one for the human, over 1,000 gate combinations', () => {
    const board = mirrorBoard();
    const techsByEra = [[], techsThrough(2), techsThrough(3)];
    let started = 0;
    const disagreements: number[] = [];

    for (let trial = 0; trial < TRIALS; trial++) {
      // Every onset gate moves: era, the grace turns and the cooldown since the last crisis.
      const turn = 20 + (trial * 7) % 100;
      const completed = techsByEra[trial % techsByEra.length]!;
      const lastCrisisOnsetTurn = trial % 4 === 0 ? turn - (trial % 30) : undefined;
      const civilizations = Object.fromEntries(Object.entries(board.civilizations).map(([id, civ]) => [id, {
        ...civ,
        techState: { ...civ.techState, completed },
        ...(lastCrisisOnsetTurn === undefined ? {} : { lastCrisisOnsetTurn }),
      }]));
      const after = processCrisisScheduler({ ...board, gameId: `fairness-${trial}`, turn, civilizations }).state;

      if (hasCrisis(after, HUMAN) !== hasCrisis(after, AI)) disagreements.push(trial);
      if (hasCrisis(after, HUMAN)) started += 1;
    }

    expect(disagreements).toEqual([]);
    // Both outcomes occur, so agreement is not the agreement of a scheduler that never or always fires.
    expect(started).toBeGreaterThan(TRIALS / 10);
    expect(started).toBeLessThan(TRIALS * 9 / 10);
  });

  it('warns the AI of a stampede after as many turns as the human, within 10%, over 1,000 trials', () => {
    const board = mirrorBoard();
    expect(resolveCivilizationEra(board.civilizations[AI]!.techState.completed)).toBe(3);
    const turnsToWarning = { [HUMAN]: 0, [AI]: 0 };
    const MOST_TURNS = 100;

    for (let trial = 0; trial < TRIALS; trial++) {
      let state: GameState = { ...board, gameId: `fairness-${trial}` };
      const waiting = new Set([HUMAN, AI]);
      for (let waited = 1; waited <= MOST_TURNS && waiting.size > 0; waited++) {
        state = processStampedeScheduling({ ...state, turn: board.turn + waited });
        for (const civId of [...waiting] as Array<keyof typeof turnsToWarning>) {
          if (!hasStampede(state, civId)) continue;
          turnsToWarning[civId] += waited;
          waiting.delete(civId);
        }
      }
      expect(waiting.size, `trial ${trial} never warned ${[...waiting].join()}`).toBe(0);
    }

    const ratio = turnsToWarning[AI] / turnsToWarning[HUMAN];
    expect(ratio).toBeGreaterThan(0.9);
    expect(ratio).toBeLessThan(1.1);
  });

  // The two proofs above call the schedulers. This one shows that whole rounds reach them, and that `aiPressure` is
  // what opens the crisis scheduler to the AI.
  it.each([
    ['full', true],
    ['pirates', false],
  ] as const)('over 15 full rounds with aiPressure %s, gives the AI a crisis: %s', (aiPressure, expected) => {
    const board = mirrorBoard(aiPressure);
    // A resurgent barbarian camp beside one empire blocks that empire's crisis (the old test's confound), so both
    // start with their resurgence on cooldown.
    const landmass = board.map.tiles['4,2']!.regionKey!;
    board.resurgentCampCooldownByCivLandmass = { [`${HUMAN}:${landmass}`]: 1000, [`${AI}:${landmass}`]: 1000 };
    let state: GameState = board;
    const bus = new EventBus();
    const crisisTargets = new Set<string>();
    bus.on('crisis:started', event => crisisTargets.add(event.civId));

    for (let round = 0; round < 15; round++) {
      const completed = runCompletedRound(state, bus, {
        improvements: (current, eventBus) => published(eventBus, processImprovementTurns(current)),
        majors: (current, eventBus) => processNonHumanMajorRound(current, eventBus).state,
        world: (current, eventBus) => processTurn(current, eventBus),
      });
      if (!completed.ok) throw new Error(`round ${round + 1} failed`, { cause: completed.error });
      expect(completed.events.commitTo(bus)).toEqual([]);
      state = workingStateOf(completed.state);
    }

    expect(crisisTargets.has(HUMAN)).toBe(true);
    expect(crisisTargets.has(AI)).toBe(expected);
  });
});
