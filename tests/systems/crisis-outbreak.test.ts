import { fixtureValue } from '../helpers/fixture-value';
import { describe, it, expect } from 'vitest';
import { EventBus } from '@/kernel/event-bus';
import type { ActiveCrisis, GameState } from '@/core/types';
import { applyCitySiegeOutcome, resolveCitySiegeDamage } from '@/systems/city-siege-system';
import {
  processCrisisTurn,
  applyQuarantine,
  applyRemedy,
  applyEmpireContainment,
  getCrisisYieldMultiplier,
  getOutbreakSeverityMultiplier,
  resolveCrisis,
  handleCityLeftCiv,
} from '@/systems/crisis-system';
import { makeCrisisFixture } from './helpers/crisis-fixture';

function withCrisis(overrides: Partial<ActiveCrisis> = {}) {
  const { state, civId } = makeCrisisFixture({ era: 3, turn: 40, challenge: 'standard' });
  const crisis: ActiveCrisis = {
    id: 'crisis-1', flavorId: 'plague', archetype: 'outbreak', targetCivId: civId,
    cityIds: ['c1'], tileKeys: [], startedTurn: 38, stage: 'active', turnsInStage: 2,
    ...overrides,
  };
  return {
    state: { ...state, activeCrises: { [crisis.id]: crisis } },
    civId,
    crisis,
  };
}

describe('outbreak resolver', () => {
  it('ticks turnsInStage each turn for every active crisis', () => {
    const { state } = withCrisis();
    const next = processCrisisTurn(state, new EventBus());
    expect(fixtureValue(next.activeCrises!['crisis-1']).turnsInStage).toBe(3);
  });

  it('applies yield multiplier to all four yields uniformly: afflicted, quarantined, unaffected', () => {
    const { state } = withCrisis();
    const afflicted = getCrisisYieldMultiplier(state, 'c1');
    expect(afflicted.food).toBeCloseTo(0.75); // standard yieldPenalty 0.25
    expect(afflicted.production).toBeCloseTo(0.75);
    expect(afflicted.gold).toBeCloseTo(0.75);
    expect(afflicted.science).toBeCloseTo(0.75);
    expect(getCrisisYieldMultiplier(state, 'c2').food).toBe(1);

    const { state: quarantined } = withCrisis({ quarantinedCityIds: ['c1'] });
    expect(getCrisisYieldMultiplier(quarantined, 'c1').food).toBeCloseTo(0.5); // 1 - 2*0.25
  });

  it('floors the quarantined multiplier at 0.25 for high-severity flavors, matching the shared helper city-panel.ts also uses', () => {
    // A hypothetical future flavor with yieldPenalty > 0.375 would otherwise let
    // 1 - 2*penalty go below the intended floor; both the resolver and the
    // city-panel display must agree on the same floored value.
    const highSeverity = { yieldPenalty: 0.45 };
    expect(getOutbreakSeverityMultiplier(highSeverity, true)).toBe(0.25);
    expect(getOutbreakSeverityMultiplier(highSeverity, false)).toBeCloseTo(0.55);
  });

  it('composes multiplicatively across multiple crises on the same city', () => {
    const { state, civId } = withCrisis();
    const secondCrisis: ActiveCrisis = {
      id: 'crisis-2', flavorId: 'plague', archetype: 'outbreak', targetCivId: civId,
      cityIds: ['c1'], tileKeys: [], startedTurn: 39, stage: 'active', turnsInStage: 1,
    };
    const withBoth = { ...state, activeCrises: { ...state.activeCrises, [secondCrisis.id]: secondCrisis } };
    expect(getCrisisYieldMultiplier(withBoth, 'c1').food).toBeCloseTo(0.75 * 0.75);
  });

  it('spreads to nearest same-owner non-afflicted city, never to another civ', () => {
    // deterministic spread requires many turns to guarantee; run several turns and check it never targets an enemy
    let { state } = withCrisis();
    const enemyState = {
      ...state,
      cities: {
        ...state.cities,
        enemy: { ...fixtureValue(state.cities.c2), id: 'enemy', owner: 'other-civ' },
      },
    };
    let s: GameState = enemyState;
    for (let i = 0; i < 9; i++) {
      s = processCrisisTurn({ ...s, turn: s.turn + 1 }, new EventBus());
      const crisis = s.activeCrises?.['crisis-1'];
      if (!crisis) break;
      expect(crisis.cityIds).not.toContain('enemy');
    }
  });

  it('remedy completion clears the city and resolves contained when empty', () => {
    const { state } = withCrisis({ remedyCompletionByCity: { c1: 41 } });
    const next = processCrisisTurn({ ...state, turn: 41 }, new EventBus());
    expect(next.activeCrises?.['crisis-1']).toBeUndefined();
  });

  // #526 MR7 Task 7.2: sabotage_relief pauses remedy completions.
  it('an unexpired sabotage pauses remedy completion even though the completion turn has passed', () => {
    const { state } = withCrisis({
      remedyCompletionByCity: { c1: 41 },
      sabotage: { byCivId: 'saboteur', untilTurn: 45, discovered: false },
    });
    const next = processCrisisTurn({ ...state, turn: 41 }, new EventBus());
    expect(fixtureValue(next.activeCrises!['crisis-1']).remedyCompletionByCity).toEqual({ c1: 41 });
    expect(fixtureValue(next.activeCrises!['crisis-1']).sabotage?.untilTurn).toBe(45);
  });

  it('sabotage clears once its window passes, and remedy resumes normally on the next tick', () => {
    const { state } = withCrisis({
      remedyCompletionByCity: { c1: 41 },
      sabotage: { byCivId: 'saboteur', untilTurn: 41, discovered: false },
    });
    const next = processCrisisTurn({ ...state, turn: 41 }, new EventBus());
    expect(next.activeCrises?.['crisis-1']).toBeUndefined(); // remedy completed -> crisis resolved
  });

  it('spread still proceeds while remedy is paused by sabotage', () => {
    let { state } = withCrisis({
      turnsInStage: 0,
      sabotage: { byCivId: 'saboteur', untilTurn: 100, discovered: false },
    });
    let s: GameState = state;
    let spreadObserved = false;
    for (let i = 0; i < 11; i++) {
      s = processCrisisTurn({ ...s, turn: s.turn + 1 }, new EventBus());
      const crisis = s.activeCrises?.['crisis-1'];
      if (!crisis) break;
      if (crisis.cityIds.length > 1) spreadObserved = true;
    }
    expect(spreadObserved).toBe(true);
  });

  // #919 MR1: a city with a remedy underway must stop contributing to spread
  // (previously only quarantine did).
  it('a city with a remedy underway does not spread the outbreak', () => {
    // Control: with no remedy, the single infected city spreads to c2 within its active window.
    {
      let s: GameState = withCrisis({ cityIds: ['c1'], turnsInStage: 0 }).state;
      let spreadObserved = false;
      for (let i = 0; i < 11; i++) {
        s = processCrisisTurn({ ...s, turn: s.turn + 1 }, new EventBus());
        const crisis = s.activeCrises?.['crisis-1'];
        if (!crisis) break;
        if (crisis.cityIds.length > 1) spreadObserved = true;
      }
      expect(spreadObserved).toBe(true);
    }
    // With a remedy pending forever, the infected city never spreads.
    {
      let s: GameState = withCrisis({ cityIds: ['c1'], remedyCompletionByCity: { c1: 999 } }).state;
      for (let i = 0; i < 30; i++) {
        s = processCrisisTurn({ ...s, turn: s.turn + 1 }, new EventBus());
        const crisis = s.activeCrises?.['crisis-1'];
        if (!crisis) break;
        expect(crisis.cityIds).toEqual(['c1']);
      }
    }
  });

  // #919 MR1: a city cured by a remedy cannot be re-infected by the same crisis for a
  // short window, so a wide empire stops playing whack-a-mole.
  it('records curedUntilTurn when a remedy completes, widened by epidemic-control', () => {
    const { state } = withCrisis({ cityIds: ['c1', 'c2'], remedyCompletionByCity: { c1: 41 } });
    const base = processCrisisTurn({ ...state, turn: 41 }, new EventBus());
    expect(fixtureValue(base.activeCrises?.['crisis-1']).curedUntilTurn).toEqual({ c1: 51 }); // 41 + 10

    const civId = state.currentPlayer;
    const withEc: GameState = {
      ...state,
      civilizations: {
        ...state.civilizations,
        [civId]: {
          ...fixtureValue(state.civilizations[civId]),
          techState: {
            ...fixtureValue(state.civilizations[civId]).techState,
            completed: [...fixtureValue(state.civilizations[civId]).techState.completed, 'epidemic-control'],
          },
        },
      },
    };
    const ec = processCrisisTurn({ ...withEc, turn: 41 }, new EventBus());
    expect(fixtureValue(ec.activeCrises?.['crisis-1']).curedUntilTurn).toEqual({ c1: 57 }); // 41 + 16
  });

  it('does not re-infect a city while it is inside the post-cure immunity window', () => {
    const { state } = withCrisis({ cityIds: ['c1', 'c2'], remedyCompletionByCity: { c1: 41 } });
    let next: GameState = { ...state, turn: 41 };
    const c1ReinfectedTurns: number[] = [];
    for (let t = 41; t <= 90; t++) {
      next = processCrisisTurn({ ...next, turn: t }, new EventBus());
      const crisis = next.activeCrises?.['crisis-1'];
      if (!crisis) break;
      if (crisis.cityIds.includes('c1')) c1ReinfectedTurns.push(t);
    }
    // Cured turn 41, window 3 => curedUntilTurn 44 => earliest possible re-infection turn 45.
    expect(c1ReinfectedTurns.every(t => t >= 45)).toBe(true);
  });

  it('explorer auto-expiry resolves the crisis as expired', () => {
    const { state } = makeCrisisFixture({ era: 3, turn: 40, challenge: 'explorer' });
    const crisis: ActiveCrisis = {
      id: 'crisis-1', flavorId: 'plague', archetype: 'outbreak', targetCivId: 'p1',
      cityIds: ['c1'], tileKeys: [], startedTurn: 35, stage: 'active', turnsInStage: 5,
    };
    const withCrisisState = { ...state, activeCrises: { [crisis.id]: crisis } };
    const bus = new EventBus();
    const events: unknown[] = [];
    bus.on('crisis:resolved', e => events.push(e));
    const next = processCrisisTurn(withCrisisState, bus);
    expect(next.activeCrises?.['crisis-1']).toBeUndefined();
    expect(events).toEqual([{ crisisId: 'crisis-1', flavorId: 'plague', civId: 'p1', outcome: 'expired' }]);
  });

  it('veteran pop loss every N ignored turns when not quarantined/remedied', () => {
    const { state } = makeCrisisFixture({ era: 3, turn: 40, challenge: 'veteran' });
    const crisis: ActiveCrisis = {
      id: 'crisis-1', flavorId: 'plague', archetype: 'outbreak', targetCivId: 'p1',
      cityIds: ['c1'], tileKeys: [], startedTurn: 37, stage: 'active', turnsInStage: 2,
    };
    const withCrisisState = { ...state, activeCrises: { [crisis.id]: crisis } };
    const popBefore = fixtureValue(withCrisisState.cities.c1).population;
    const next = processCrisisTurn(withCrisisState, new EventBus());
    expect(fixtureValue(next.cities.c1).population).toBe(popBefore - 1);
  });

  it('applyQuarantine is free and idempotent', () => {
    const { state } = withCrisis();
    const result = applyQuarantine(state, 'crisis-1', 'c1');
    expect(result.ok).toBe(true);
    expect(fixtureValue(result.state.activeCrises!['crisis-1']).quarantinedCityIds).toEqual(['c1']);
    expect(fixtureValue(result.state.civilizations.p1).gold).toBe(fixtureValue(state.civilizations.p1).gold);

    const second = applyQuarantine(result.state, 'crisis-1', 'c1');
    expect(second.ok).toBe(false);
    expect(second.message).toBe('Already quarantined.');
  });

  it('applyRemedy costs gold, fails when unaffordable, sets completion turn', () => {
    const { state } = withCrisis();
    const poor = { ...state, civilizations: { ...state.civilizations, p1: { ...fixtureValue(state.civilizations.p1), gold: 0 } } };
    const failed = applyRemedy(poor, 'crisis-1', 'c1');
    expect(failed.ok).toBe(false);

    const result = applyRemedy(state, 'crisis-1', 'c1');
    expect(result.ok).toBe(true);
    expect(fixtureValue(result.state.activeCrises!['crisis-1']).remedyCompletionByCity?.c1).toBe(state.turn + 2);
    expect(fixtureValue(result.state.civilizations.p1).gold).toBeLessThan(fixtureValue(state.civilizations.p1).gold);

    // Repeating applyRemedy while one is already underway refuses without charging gold or resetting the timer.
    const goldAfterFirst = fixtureValue(result.state.civilizations.p1).gold;
    const duplicate = applyRemedy({ ...result.state, turn: state.turn + 1 }, 'crisis-1', 'c1');
    expect(duplicate.ok).toBe(false);
    expect(fixtureValue(duplicate.state.civilizations.p1).gold).toBe(goldAfterFirst);
    expect(fixtureValue(duplicate.state.activeCrises!['crisis-1']).remedyCompletionByCity?.c1).toBe(state.turn + 2);

    // Unaffected cities cannot be quarantined or remedied.
    expect(applyQuarantine(state, 'crisis-1', 'c2').ok).toBe(false);
    expect(applyRemedy(state, 'crisis-1', 'c2').ok).toBe(false);

    // Active sabotage blocks single-city remedy just as it blocks empire containment.
    const sabotaged = withCrisis({ sabotage: { byCivId: 'p2', untilTurn: state.turn + 3, discovered: false } }).state;
    const sabotagedResult = applyRemedy(sabotaged, 'crisis-1', 'c1');
    expect(sabotagedResult.ok).toBe(false);
    expect(sabotagedResult.state).toBe(sabotaged);
  });

  it('handleCityLeftCiv removes the city and resolves abandoned if crisis empties', () => {
    const { state } = withCrisis();
    const next = handleCityLeftCiv(state, 'c1', new EventBus());
    expect(next.activeCrises?.['crisis-1']).toBeUndefined();
  });

  it('removes crisis targets immediately on siege destruction and announces abandonment once', () => {
    const { state, civId } = makeCrisisFixture({ era: 13, unrestCityCount: 2 });
    state.cities.c1 = { ...fixtureValue(state.cities.c1), hp: 1 };
    state.cities.c2 = { ...fixtureValue(state.cities.c2), hp: 1 };
    const crisis: ActiveCrisis = {
      id: 'crisis-1', flavorId: 'plague', archetype: 'outbreak', targetCivId: civId,
      cityIds: ['c1', 'c2'], tileKeys: [], startedTurn: 38, stage: 'active', turnsInStage: 2,
      quarantinedCityIds: ['c1', 'c2'],
      remedyCompletionByCity: { c1: 42, c2: 43 },
      famineSurplusStreakByCity: { c1: 2, c2: 1 },
      curedUntilTurn: { c1: 50, c2: 52 },
    };
    const before = { ...state, activeCrises: { [crisis.id]: crisis } };
    const bus = new EventBus();
    const resolutions: unknown[] = [];
    bus.on('crisis:resolved', event => resolutions.push(event));
    const siege = resolveCitySiegeDamage({
      city: fixtureValue(before.cities.c1), ownerCiv: fixtureValue(before.civilizations[civId]),
      rawDamage: 100, attackerDomain: 'land', hasGarrison: false, isOwnersLastCity: false,
      era: 13, challenge: 'standard',
    });
    expect(siege.outcome).toBe('destroyed');

    const partial = applyCitySiegeOutcome(before, 'c1', siege, bus);

    expect(partial.cities.c1).toBeUndefined();
    expect(partial.activeCrises?.[crisis.id]).toEqual({
      ...crisis,
      cityIds: ['c2'],
      quarantinedCityIds: ['c2'],
      remedyCompletionByCity: { c2: 43 },
      famineSurplusStreakByCity: { c2: 1 },
      curedUntilTurn: { c2: 52 },
    });
    expect(resolutions).toEqual([]);

    const last = applyCitySiegeOutcome(partial, 'c2', siege, bus);
    expect(last.cities.c3).toBe(before.cities.c3);
    expect(last.activeCrises?.[crisis.id]).toBeUndefined();
    expect(applyCitySiegeOutcome(last, 'c2', siege, bus)).toBe(last);
    expect(resolutions).toEqual([{ crisisId: crisis.id, flavorId: 'plague', civId, outcome: 'abandoned' }]);
  });

  it('resolveCrisis deletes the crisis and emits crisis:resolved', () => {
    const { state } = withCrisis();
    const bus = new EventBus();
    const events: unknown[] = [];
    bus.on('crisis:resolved', e => events.push(e));
    const next = resolveCrisis(state, 'crisis-1', 'contained', bus);
    expect(next.activeCrises?.['crisis-1']).toBeUndefined();
    expect(events).toEqual([{ crisisId: 'crisis-1', flavorId: 'plague', civId: 'p1', outcome: 'contained' }]);
  });
});

// #919 MR1: Medicine-gated one-action nationwide remedy for a wide outbreak.
describe('applyEmpireContainment', () => {
  function wideOutbreak(crisisOverrides: Partial<ActiveCrisis> = {}, extraTech: string[] = ['medicine']) {
    const { state, civId } = makeCrisisFixture({ era: 3, turn: 40, unrestCityCount: 2 }); // c1,c2,c3 all owned by p1
    const civ = state.civilizations[civId];
    const crisis: ActiveCrisis = {
      id: 'crisis-1', flavorId: 'plague', archetype: 'outbreak', targetCivId: civId,
      cityIds: ['c1', 'c2', 'c3'], tileKeys: [], startedTurn: 38, stage: 'active', turnsInStage: 2,
      ...crisisOverrides,
    };
    return {
      civId, crisis,
      state: {
        ...state,
        activeCrises: { 'crisis-1': crisis },
        civilizations: {
          ...state.civilizations,
          [civId]: {
            ...civ,
            gold: 10_000,
            techState: { ...fixtureValue(civ).techState, completed: [...fixtureValue(civ).techState.completed, ...extraTech] },
          },
        },
      } as GameState,
    };
  }

  it('refuses without the Medicine tech and does not touch state', () => {
    const { state } = wideOutbreak({}, []); // no medicine
    const res = applyEmpireContainment(state, 'crisis-1', new EventBus());
    expect(res.ok).toBe(false);
    expect(res.state).toBe(state);
  });

  it('refuses while the crisis is sabotaged', () => {
    const { state } = wideOutbreak({ sabotage: { byCivId: 'x', untilTurn: 999, discovered: false } });
    const res = applyEmpireContainment(state, 'crisis-1', new EventBus());
    expect(res.ok).toBe(false);
    expect(res.state).toBe(state);
  });

  it('refuses when every affected city already has a remedy underway', () => {
    const { state } = wideOutbreak({ cityIds: ['c1'], remedyCompletionByCity: { c1: 999 } });
    const res = applyEmpireContainment(state, 'crisis-1', new EventBus());
    expect(res.ok).toBe(false);
  });

  it('refuses on insufficient gold and leaves state untouched', () => {
    const { state, civId } = wideOutbreak();
    const broke = {
      ...state,
      civilizations: { ...state.civilizations, [civId]: { ...fixtureValue(state.civilizations[civId]), gold: 1 } },
    };
    const res = applyEmpireContainment(broke, 'crisis-1', new EventBus());
    expect(res.ok).toBe(false);
    expect(res.state).toBe(broke);
  });

  it('starts a 2-turn remedy in every un-remedied city, charges the summed appease cost, and emits once', () => {
    const { state, civId } = wideOutbreak({ remedyCompletionByCity: { c2: 999 } });
    const bus = new EventBus();
    const events: Array<{ cityCount: number; goldCost: number }> = [];
    bus.on('crisis:contained', e => events.push({ cityCount: e.cityCount, goldCost: e.goldCost }));
    const before = fixtureValue(state.civilizations[civId]).gold;

    const res = applyEmpireContainment(state, 'crisis-1', bus);

    expect(res.ok).toBe(true);
    const crisis = res.state.activeCrises!['crisis-1'];
    expect(fixtureValue(crisis).remedyCompletionByCity).toEqual({ c1: 42, c2: 999, c3: 42 });
    const spent = before - fixtureValue(res.state.civilizations[civId]).gold;
    expect(spent).toBe(75 + 30); // c1 pop5*15 + c3 pop2*15
    expect(events).toEqual([{ cityCount: 2, goldCost: 105 }]);
  });

  it('does not set curedUntilTurn itself — immunity is applied by the tick when the remedy lands', () => {
    const { state } = wideOutbreak({ cityIds: ['c1', 'c2', 'c3'] }, ['medicine', 'epidemic-control']);
    const res = applyEmpireContainment(state, 'crisis-1', new EventBus());
    expect(res.ok).toBe(true);
    // The function only schedules remedies; the shared tick path handles immunity
    // (covered by "records curedUntilTurn when a remedy completes, widened by epidemic-control").
    expect(fixtureValue(res.state.activeCrises!['crisis-1']).curedUntilTurn).toBeUndefined();
  });

  it('refuses a non-outbreak crisis', () => {
    const { state } = wideOutbreak({ archetype: 'famine', flavorId: 'crop-blight' });
    const res = applyEmpireContainment(state, 'crisis-1', new EventBus());
    expect(res.ok).toBe(false);
  });

  it('skips affected cities no longer owned by the crisis target civilization', () => {
    const { state, civId } = wideOutbreak();
    const withForeignCity = {
      ...state,
      cities: {
        ...state.cities,
        c3: { ...fixtureValue(state.cities.c3), owner: 'rival' },
      },
    };
    const beforeGold = fixtureValue(withForeignCity.civilizations[civId]).gold;
    const res = applyEmpireContainment(withForeignCity, 'crisis-1', new EventBus());
    expect(res.ok).toBe(true);
    expect(fixtureValue(res.state.activeCrises!['crisis-1']).remedyCompletionByCity).toEqual({ c1: 42, c2: 42 });
    // c1 (pop 5 -> 75) + c2 (pop 3 -> 45) = 120; c3 (foreign) is not charged or remedied.
    expect(beforeGold - fixtureValue(res.state.civilizations[civId]).gold).toBe(120);
  });
});

describe('#1940 — outbreak resolvability and bounded spread', () => {
  it('standard plague naturally expires after its burnout ceiling instead of running forever', () => {
    const { state } = withCrisis({ turnsInStage: 11 });
    const bus = new EventBus();
    const events: unknown[] = [];
    bus.on('crisis:resolved', e => events.push(e));
    const next = processCrisisTurn(state, bus);
    expect(next.activeCrises?.['crisis-1']).toBeUndefined();
    expect(events).toEqual([{ crisisId: 'crisis-1', flavorId: 'plague', civId: 'p1', outcome: 'expired' }]);
  });

  it('quarantining every afflicted city accelerates outbreak burnout by 2 turns per tick', () => {
    const { state } = withCrisis({ quarantinedCityIds: ['c1'], turnsInStage: 2 });
    const next = processCrisisTurn(state, new EventBus());
    expect(fixtureValue(next.activeCrises!['crisis-1']).turnsInStage).toBe(4);
  });

  it('does not spread an outbreak to a city beyond the maximum spread distance', () => {
    const { state } = withCrisis({ cityIds: ['c1'] });
    const farState: GameState = {
      ...state,
      cities: {
        ...state.cities,
        c2: { ...fixtureValue(state.cities.c2), position: { q: 15, r: 0 } },
      },
    };
    let s: GameState = farState;
    for (let i = 0; i < 10; i++) {
      s = processCrisisTurn({ ...s, turn: s.turn + 1 }, new EventBus());
      const crisis = s.activeCrises?.['crisis-1'];
      if (!crisis) break;
      expect(crisis.cityIds).toEqual(['c1']);
    }
  });

  it('scrubs per-city remedy, streak, and cure immunity maps when a city leaves during a multi-city crisis', () => {
    const { state } = withCrisis({
      cityIds: ['c1', 'c2'],
      quarantinedCityIds: ['c1', 'c2'],
      remedyCompletionByCity: { c1: 42, c2: 43 },
      famineSurplusStreakByCity: { c1: 2, c2: 1 },
      curedUntilTurn: { c1: 50, c2: 52 },
    });
    const next = handleCityLeftCiv(state, 'c1', new EventBus());
    const crisis = fixtureValue(next.activeCrises?.['crisis-1']);
    expect(crisis.cityIds).toEqual(['c2']);
    expect(crisis.quarantinedCityIds).toEqual(['c2']);
    expect(crisis.remedyCompletionByCity).toEqual({ c2: 43 });
    expect(crisis.famineSurplusStreakByCity).toEqual({ c2: 1 });
    expect(crisis.curedUntilTurn).toEqual({ c2: 52 });
  });

  it('rejects quarantine, remedy, and empire containment for an eliminated civilization', async () => {
    const { applyQuarantine, applyRemedy, applyEmpireContainment } = await import('@/systems/crisis-interventions');
    const { state } = withCrisis({ cityIds: ['c1'] });
    const eliminated: GameState = {
      ...state,
      civilizations: {
        ...state.civilizations,
        p1: {
          ...fixtureValue(state.civilizations.p1),
          isEliminated: true,
          gold: 5000,
          techState: { ...fixtureValue(state.civilizations.p1).techState, completed: ['medicine'] },
        },
      },
    };
    expect(applyQuarantine(eliminated, 'crisis-1', 'c1').ok).toBe(false);
    expect(applyRemedy(eliminated, 'crisis-1', 'c1').ok).toBe(false);
    expect(applyEmpireContainment(eliminated, 'crisis-1', new EventBus()).ok).toBe(false);

    const nanGold: GameState = {
      ...state,
      civilizations: {
        ...state.civilizations,
        p1: {
          ...fixtureValue(state.civilizations.p1),
          gold: Number.NaN,
          techState: { ...fixtureValue(state.civilizations.p1).techState, completed: ['medicine'] },
        },
      },
    };
    expect(applyRemedy(nanGold, 'crisis-1', 'c1').ok).toBe(false);
    expect(applyEmpireContainment(nanGold, 'crisis-1', new EventBus()).ok).toBe(false);
  });

  it('treats non-finite sabotage.untilTurn as expired in interventions and progression, and guards non-finite pop in fragility', async () => {
    const { applyRemedy } = await import('@/systems/crisis-interventions');
    const { getFamineFragility } = await import('@/systems/crisis-scheduling');
    const { state } = withCrisis({
      cityIds: ['c1'],
      sabotage: { untilTurn: Number.POSITIVE_INFINITY, spyOwnerId: 'ai-1' } as never,
    });
    const funded: GameState = {
      ...state,
      civilizations: { ...state.civilizations, p1: { ...fixtureValue(state.civilizations.p1), gold: 500 } },
    };
    expect(applyRemedy(funded, 'crisis-1', 'c1').ok).toBe(true);
    const ticked = processCrisisTurn(funded, new EventBus());
    expect(ticked.activeCrises?.['crisis-1']?.sabotage).toBeUndefined();

    const nanPopState: GameState = {
      ...state,
      cities: {
        ...state.cities,
        c1: { ...fixtureValue(state.cities.c1), population: Number.NaN },
      },
    };
    expect(Number.isFinite(getFamineFragility(nanPopState, 'p1'))).toBe(true);
  });
});
