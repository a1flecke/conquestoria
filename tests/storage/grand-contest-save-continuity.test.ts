import { published } from '@/kernel/event-bus';
import { workingStateOf } from '@/core/working-state';
import { describe, expect, it } from 'vitest';
import { EventBus } from '@/kernel/event-bus';
import { runCompletedRound } from '@/engine/turn/completed-round-orchestrator';
import { processTurn } from '@/engine/turn/turn-manager';
import type { GameState } from '@/core/types';
import { processNonHumanMajorRound } from '@/engine/ai/ai-round-scheduler';
import { parseSaveFile, serializeSaveFile } from '@/adapters/storage/save-file-transfer';
import { normalizeLoadedState } from '@/engine/persistence/save-state-normalization';
import { eliminateCivilization } from '@/systems/civilization-elimination-system';
import { processImprovementTurns } from '@/domain/units/improvements.turn';
import { applyStrategicWarningTransitions } from '@/systems/strategic-warning-system';
import { removeUnits } from '@/domain/units/unit-removal.commands';
import { assertSimulationEquivalent } from '../helpers/deterministic-state';
import { assertEliminatedCivHasNoLiveEntities } from '../helpers/eliminated-civ-areas';
import {
  ERA_8_TECHS, createContestGame, entrant, majorIds, setActiveContest, setGold, setTechs,
} from '../helpers/grand-contest-fixture';
import { assertGrandContestIntegrity, assertSaveStateInvariants } from '../helpers/save-state-invariants';
import { simTimeout } from '../helpers/sim-timeout';
import { ownedContest, ownedGrandContests } from '../helpers/owned-state';

/**
 * #1693 Grand Contests across save and reload. Every contest field is optional and additive (no migration): a save
 * from before contests loads and plays, a mid-window save keeps its entrants, standings and awards, and a campaign
 * that is saved and reloaded continues exactly as an uninterrupted one would (determinism contract 2), through the
 * real file path.
 */

const TIMEOUT_MS = simTimeout(8000);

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

function saveAndReload(state: GameState): GameState {
  const parsed = parseSaveFile(serializeSaveFile(state));
  if (parsed.status !== 'success') throw new Error(`save file did not round-trip: ${parsed.message}`);
  return normalizeLoadedState(parsed.state);
}

/** Two era-8 civilizations in an open Grand Exhibition, one past award on the books. */
function midWindowGame(): GameState {
  const state = createContestGame('grand-contest-save-continuity');
  const [a, b] = majorIds(state);
  setTechs(state, a!, ERA_8_TECHS);
  setTechs(state, b!, ERA_8_TECHS);
  setGold(state, a!, 400);
  setGold(state, b!, 900);
  setActiveContest(state, 'grand-exhibition', {
    edition: 2,
    closesAfterTurn: state.turn + 6,
    entrants: [entrant(a!, 1000, 150, state.turn), entrant(b!, 2000, 0, state.turn)],
  });
  const contest = ownedContest(state);
  contest.published = { [a!]: { share: 0.15, medal: 'bronze' }, [b!]: { share: 0, medal: null } };
  state.grandContests = {
    ...state.grandContests!,
    history: { 'grand-exhibition': { lastEdition: 2, lastClosedTurn: 0 } },
    awards: [{ contestId: 'harvest-fair', edition: 1, civId: b!, medal: 'gold', champion: true, awardedTurn: 0, halfwayTurn: 20 }],
  };
  return state;
}

describe('Grand Contests across save and reload (#1693)', () => {
  it('a save with no grandContests key loads and plays a turn with the flag on, creating the empty calendar', () => {
    const state = createContestGame('grand-contest-legacy-save');
    delete state.grandContests;

    const loaded = saveAndReload(state);
    expect(loaded.grandContests).toBeUndefined();

    const played = processTurn(loaded, new EventBus());
    expect(played.grandContests).toEqual({ active: {}, history: {}, awards: [], nextOpenAfterTurn: 0 });
    assertSaveStateInvariants(played, 'legacy save after one turn');
  });

  it('mid-window save → load preserves entrants, published and awards', () => {
    const state = midWindowGame();
    const loaded = saveAndReload(state);
    expect(loaded.grandContests).toEqual(state.grandContests);
    assertGrandContestIntegrity(loaded);
  });

  it('N rounds → save → load → M rounds equals N+M uninterrupted', () => {
    const start = advance(midWindowGame(), 2);
    const uninterrupted = advance(start, 6);
    const continued = advance(saveAndReload(start), 6);

    expect(Object.keys(uninterrupted.grandContests!.active)).toEqual([]);
    expect(uninterrupted.grandContests!.history['grand-exhibition']?.lastEdition).toBe(2);
    assertSimulationEquivalent(saveAndReload(continued), saveAndReload(uninterrupted), 'save mid-window, play through the close');
    assertSaveStateInvariants(continued, 'after reload and the close');
  }, TIMEOUT_MS);

  it('eliminating an entrant removes it from the active contest and keeps its past awards', () => {
    const state = midWindowGame();
    const [a, b] = majorIds(state);
    const doomed = b!;
    const stripped = removeUnits(state, Object.values(state.units).filter(u => u.owner === doomed).map(u => u.id), { reason: 'eliminated' }).state;
    const ownedCities = Object.values(stripped.cities).filter(c => c.owner === doomed).map(c => c.id);
    expect(ownedCities).toEqual([]);

    const result = eliminateCivilization(stripped, doomed, a!);
    expect(result.eliminated).toBe(true);

    const contest = Object.values(result.state.grandContests!.active)[0]!;
    expect(Object.keys(contest.entrants)).toEqual([a]);
    expect(Object.keys(contest.published)).toEqual([a]);
    expect(result.state.grandContests!.awards).toEqual(state.grandContests!.awards);
    assertEliminatedCivHasNoLiveEntities(result.state);
    assertGrandContestIntegrity(result.state);
  });

  it('grand-contest-integrity fails for two active contests and for a published row with no entrant', () => {
    const clean = midWindowGame();
    expect(() => assertGrandContestIntegrity(clean)).not.toThrow();

    const twoActive = workingStateOf(clean);
    const first = Object.values(twoActive.grandContests!.active)[0]!;
    ownedGrandContests(twoActive).active['harvest-fair#2'] = { ...first, id: 'harvest-fair#2', contestId: 'harvest-fair' };
    expect(() => assertGrandContestIntegrity(twoActive)).toThrow(/at most one active contest/);

    const orphanRow = workingStateOf(clean);
    const contest = ownedContest(orphanRow);
    const [a] = majorIds(orphanRow);
    delete contest.entrants[a!];
    expect(() => assertGrandContestIntegrity(orphanRow)).toThrow(/published row .* has no entrant/);

    const ghostAward = workingStateOf(clean);
    ownedGrandContests(ghostAward).awards.push({ ...ghostAward.grandContests!.awards[0]!, civId: 'nobody' });
    expect(() => assertGrandContestIntegrity(ghostAward)).toThrow(/names missing civilization "nobody"/);

    const badEntrant = workingStateOf(clean);
    const badContest = ownedContest(badEntrant);
    badContest.entrants[a!] = { ...badContest.entrants[a!]!, donated: -1, wealth: 0 };
    expect(() => assertGrandContestIntegrity(badEntrant)).toThrow(/donated -1.*\n.*wealth 0|wealth 0/);
  });
});
