import type { WorkingState } from '@/core/working-state';
import { describe, expect, it } from 'vitest';
import { EventBus } from '@/kernel/event-bus';
import type { GameState, GrandContestAward, GrandContestId, GrandContestMedal } from '@/core/types';
import { runCityProduction } from '@/engine/turn/round-phases/per-civ/city-production';
import { resolveCivDefinition } from '@/domain/civs/civ-registry.queries';
import { calculateProjectedCityYields } from '@/domain/cities/city-output.queries';
import { getNationalProjectCivYieldBonus } from '@/domain/cities/national-projects.queries';
import { calculateCivResearchOutput } from '@/domain/economy/research-output.queries';
import { resolveCivilizationEra } from '@/domain/research/civilization-era.queries';
import { GRAND_CONTEST_ROSTER } from '@/domain/cities/grand-contests.catalog';
import {
  getActiveGrandContestPrizes,
  getGrandContestCivBonus,
  getGrandContestPrizeStrength,
} from '@/domain/cities/grand-contest-prizes.queries';
import { createContestGame, giveCapital, majorIds, setActiveContest } from '../../helpers/grand-contest-fixture';

const AWARD_TURN = 20;

function award(
  civId: string,
  contestId: GrandContestId,
  medal: GrandContestMedal | null,
  champion = false,
  edition = 1,
): GrandContestAward {
  return { contestId, edition, civId, medal, champion, awardedTurn: AWARD_TURN, halfwayTurn: AWARD_TURN + 15 };
}

/** Records the awards and marks each edition as the latest one run, so every award is in force. */
function withAwards(state: WorkingState, awards: GrandContestAward[]): WorkingState {
  const history = { ...state.grandContests!.history };
  for (const a of awards) history[a.contestId] = { lastEdition: a.edition, lastClosedTurn: a.awardedTurn };
  state.grandContests = { ...state.grandContests!, history, awards: [...state.grandContests!.awards, ...awards] };
  state.turn = AWARD_TURN + 1;
  return state;
}

describe('Grand Contest prizes (#1693)', () => {
  it('a gold medallist gets the gold medal amount, not bronze + silver + gold', () => {
    const state = createContestGame();
    const [p1] = majorIds(state);
    withAwards(state, [award(p1!, 'grand-exhibition', 'gold')]);
    expect(getGrandContestCivBonus(state, p1!)).toEqual({ food: 0, production: 3, happiness: 0, 'unit-xp': 0 });
  });

  it('a champion gets the champion effect and its medal effect', () => {
    const state = createContestGame();
    const [p1] = majorIds(state);
    withAwards(state, [award(p1!, 'grand-exhibition', 'silver', true)]);
    expect(getGrandContestCivBonus(state, p1!)).toEqual({ food: 0, production: 2, happiness: 2, 'unit-xp': 0 });
    expect(getActiveGrandContestPrizes(state, p1!).map(p => p.effect)).toEqual([
      { kind: 'production', amount: 2 },
      { kind: 'happiness', amount: 2 },
    ]);
  });

  it('strength is 1 before halfwayTurn, 0.5 after, 0 once the next edition opens', () => {
    const state = createContestGame();
    const [p1] = majorIds(state);
    const prize = award(p1!, 'grand-exhibition', 'gold');
    withAwards(state, [prize]);
    state.turn = prize.halfwayTurn - 1;
    expect(getGrandContestPrizeStrength(state, prize)).toBe(1);
    state.turn = prize.halfwayTurn;
    expect(getGrandContestPrizeStrength(state, prize)).toBe(0.5);
    expect(getGrandContestCivBonus(state, p1!).production).toBe(1);

    setActiveContest(state, 'grand-exhibition', { edition: 2, closesAfterTurn: state.turn + 10 });
    expect(getGrandContestPrizeStrength(state, prize)).toBe(0);
    expect(getActiveGrandContestPrizes(state, p1!)).toEqual([]);

    state.grandContests = {
      ...state.grandContests!, active: {},
      history: { 'grand-exhibition': { lastEdition: 2, lastClosedTurn: state.turn } },
    };
    expect(getGrandContestPrizeStrength(state, prize)).toBe(0);
  });

  it('half strength floors (happiness 1 × 0.5 → 0)', () => {
    const state = createContestGame();
    const [p1] = majorIds(state);
    const prize = award(p1!, 'bazaar-gala', 'bronze');
    withAwards(state, [prize]);
    expect(getGrandContestCivBonus(state, p1!).happiness).toBe(1);
    state.turn = prize.halfwayTurn;
    expect(getGrandContestCivBonus(state, p1!).happiness).toBe(0);
  });

  it('summed prizes clamp at the stack caps (food 6, production 6, happiness 6, unit-xp 20)', () => {
    const state = createContestGame();
    const [p1] = majorIds(state);
    withAwards(state, GRAND_CONTEST_ROSTER.map(def => award(p1!, def.id, 'gold', true)));
    expect(getGrandContestCivBonus(state, p1!)).toEqual({ food: 6, production: 6, happiness: 6, 'unit-xp': 20 });
  });

  it('a captured landmark city does not move the effect: the winning civ keeps it, the captor gets none', () => {
    const state = createContestGame();
    const [p1, p2] = majorIds(state);
    const capitalId = giveCapital(state, p1!);
    withAwards(state, [{ ...award(p1!, 'grand-exhibition', 'gold', true), landmarkCityId: capitalId }]);
    state.cities = { ...state.cities, [capitalId]: { ...state.cities[capitalId]!, owner: p2! } };
    expect(getGrandContestCivBonus(state, p1!)).toEqual({ food: 0, production: 3, happiness: 2, 'unit-xp': 0 });
    expect(getGrandContestCivBonus(state, p2!)).toEqual({ food: 0, production: 0, happiness: 0, 'unit-xp': 0 });
  });

  it('flag off: zero bonus everywhere', () => {
    const state = createContestGame();
    const [p1] = majorIds(state);
    withAwards(state, [award(p1!, 'grand-exhibition', 'gold', true)]);
    state.settings = { ...state.settings, grandContests: 'off' };
    expect(getActiveGrandContestPrizes(state, p1!)).toEqual([]);
    expect(getGrandContestCivBonus(state, p1!)).toEqual({ food: 0, production: 0, happiness: 0, 'unit-xp': 0 });
  });

  it('an eliminated civ gets no bonus', () => {
    const state = createContestGame();
    const [p1] = majorIds(state);
    withAwards(state, [award(p1!, 'grand-exhibition', 'gold', true)]);
    state.civilizations[p1!] = { ...state.civilizations[p1!]!, isEliminated: true };
    expect(getActiveGrandContestPrizes(state, p1!)).toEqual([]);
    expect(getGrandContestCivBonus(state, p1!)).toEqual({ food: 0, production: 0, happiness: 0, 'unit-xp': 0 });
  });

  it('city yields include contest food and production per city', () => {
    const base = createContestGame('grand-contest-yields');
    const [p1] = majorIds(base);
    const cityA = giveCapital(base, p1!, { q: 2, r: 2 });
    const cityB = giveCapital(base, p1!, { q: 8, r: 6 });
    for (const id of [cityA, cityB]) {
      // A Workshop (12) is not finished by one turn of a new city's production, and the city cannot grow, so the
      // stored food and production differ by exactly the turn's yields.
      base.cities[id] = { ...base.cities[id]!, productionQueue: ['workshop'], productionProgress: 0, food: 0, foodNeeded: 1000 };
    }

    function stored(state: GameState): Record<string, { food: number; production: number }> {
      const civ = state.civilizations[p1!]!;
      const turn = { civId: p1!, civ, currentCivState: civ, civDef: resolveCivDefinition(state, civ.civType ?? ''), unitIdsAtTurnStart: [] };
      const after = runCityProduction(structuredClone(state), turn, new EventBus()).state;
      return Object.fromEntries([cityA, cityB].map(id => [id, { food: after.cities[id]!.food, production: after.cities[id]!.productionProgress }]));
    }

    const without = stored(base);
    // World Harvest Fair gold medal: +3 food. Grand Exhibition gold medal: +3 production. Both per city.
    const withPrizes = stored(withAwards(structuredClone(base), [
      award(p1!, 'harvest-fair', 'gold'),
      award(p1!, 'grand-exhibition', 'gold'),
    ]));
    for (const id of [cityA, cityB]) {
      expect(withPrizes[id]!.food - without[id]!.food, `${id} food`).toBe(3);
      expect(withPrizes[id]!.production - without[id]!.production, `${id} production`).toBe(3);
    }
  });

  it('the city projection shows the civ-wide food and production the turn applies: contest prizes and national projects (#2045)', () => {
    const base = createContestGame('grand-contest-projection');
    const [p1] = majorIds(base);
    const cityA = giveCapital(base, p1!, { q: 2, r: 2 });
    const cityB = giveCapital(base, p1!, { q: 8, r: 6 });
    for (const id of [cityA, cityB]) {
      base.cities[id] = { ...base.cities[id]!, productionQueue: ['workshop'], productionProgress: 0, food: 0, foodNeeded: 1000 };
    }

    function turnApplied(state: GameState): Record<string, { food: number; production: number }> {
      const civ = state.civilizations[p1!]!;
      const turn = { civId: p1!, civ, currentCivState: civ, civDef: resolveCivDefinition(state, civ.civType ?? ''), unitIdsAtTurnStart: [] };
      const after = runCityProduction(structuredClone(state), turn, new EventBus()).state;
      return Object.fromEntries([cityA, cityB].map(id => [id, { food: after.cities[id]!.food, production: after.cities[id]!.productionProgress }]));
    }
    function projected(state: GameState): Record<string, { food: number; production: number }> {
      return Object.fromEntries([cityA, cityB].map(id => {
        const yields = calculateProjectedCityYields(state, id);
        return [id, { food: yields.food, production: yields.production }];
      }));
    }

    const bonused = withAwards(structuredClone(base), [award(p1!, 'harvest-fair', 'gold'), award(p1!, 'grand-exhibition', 'silver')]);
    const era = resolveCivilizationEra(bonused.civilizations[p1!]!.techState.completed);
    bonused.builtNationalProjects = {
      ...bonused.builtNationalProjects,
      [`${p1}:sacred_grove`]: { civId: p1!, cityId: cityA, eraBuilt: era },
      [`${p1}:tribal_muster_ground`]: { civId: p1!, cityId: cityA, eraBuilt: era },
    };
    // Earned control: both bonuses are live, so a projection that ignores them cannot pass by accident.
    expect(getGrandContestCivBonus(bonused, p1!)).toMatchObject({ food: 3, production: 2 });
    expect(getNationalProjectCivYieldBonus(bonused, p1!)).toMatchObject({ food: 1, production: 1 });

    const plain = { turn: turnApplied(base), projected: projected(base) };
    const withBonus = { turn: turnApplied(bonused), projected: projected(bonused) };
    for (const id of [cityA, cityB]) {
      for (const kind of ['food', 'production'] as const) {
        const turnDelta = withBonus.turn[id]![kind] - plain.turn[id]![kind];
        expect(turnDelta, `${id} turn ${kind}`).toBeGreaterThan(0);
        expect(withBonus.projected[id]![kind] - plain.projected[id]![kind], `${id} projected ${kind}`).toBe(turnDelta);
      }
    }
  });

  it("a city turning production into science shows the contest production prize in the civ's research (#2045)", () => {
    const base = createContestGame('grand-contest-idle-science');
    const [p1] = majorIds(base);
    const city = giveCapital(base, p1!, { q: 2, r: 2 });
    base.cities[city] = { ...base.cities[city]!, productionQueue: [], idleProduction: 'science' };

    const before = calculateCivResearchOutput(base, p1!).finalScience;
    // Grand Exhibition gold medal: +3 production in every city, all of it turned into science here.
    const after = calculateCivResearchOutput(withAwards(structuredClone(base), [award(p1!, 'grand-exhibition', 'gold')]), p1!).finalScience;
    expect(after - before).toBe(3);
  });

  it('decays prizes with non-finite halfwayTurn and returns no prizes for unknown civs', async () => {
    const { getGrandContestPrizeStrength } = await import('@/domain/cities/grand-contest-prizes.queries');
    const state = createContestGame();
    const [p1] = majorIds(state);
    const infAward = { ...award(p1!, 'grand-exhibition', 'gold'), halfwayTurn: Number.POSITIVE_INFINITY };
    expect(getGrandContestPrizeStrength(state, infAward)).toBe(0.5);
    withAwards(state, [award('ghost-civ', 'grand-exhibition', 'gold')]);
    expect(getActiveGrandContestPrizes(state, 'ghost-civ')).toEqual([]);
  });

  it('returns 0 strength for awards with non-finite edition or non-finite state.turn', () => {
    const state = createContestGame();
    const [p1] = majorIds(state);
    const prize = award(p1!, 'grand-exhibition', 'gold');
    withAwards(state, [prize]);

    expect(getGrandContestPrizeStrength(state, { ...prize, edition: Number.NaN })).toBe(0);
    expect(getGrandContestPrizeStrength({ ...state, turn: Number.NaN }, prize)).toBe(0);
  });
});
