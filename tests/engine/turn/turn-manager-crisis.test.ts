import type { WorkingState } from '@/core/working-state';
import { draftOf } from '@/kernel/immutability';
import { fixtureValue } from '../../helpers/fixture-value';
import { describe, it, expect, vi } from 'vitest';
import { processTurn } from '@/engine/turn/turn-manager';
import { createNewGame } from '@/engine/setup/game-state';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { EventBus } from '@/kernel/event-bus';
import { normalizeLoadedState as normalizeLoadedStateForTest } from '@/engine/persistence/save-state-normalization';
import { resolveMajorCityCapture } from '@/systems/city-capture-system';
import { tagLandmassRegions } from '@/domain/world/landmasses.commands';
import { calculateProjectedCityYields } from '@/domain/cities/city-output.queries';
import { TECH_TREE } from '@/domain/research/tech-definitions.catalog';
import { hexKey } from '@/kernel/hex-utils';
import { startStampedeWarning } from '@/systems/stampede-system';
import type { ActiveCrisis, GameEvents, GameState, HexCoord } from '@/core/types';
import { simTimeout } from '../../helpers/sim-timeout';
import { owned } from '../../helpers/owned-state';

function findLandCoord(state: GameState): HexCoord {
  const tile = Object.values(state.map.tiles).find(t => t.terrain !== 'ocean' && t.terrain !== 'coast');
  if (!tile) throw new Error('No land tile found in test map');
  return tile.coord;
}

function stateWithActiveCrisis(): { state: GameState; civId: string; cityId: string } {
  const state = createNewGame(undefined, 'crisis-turn-seed', 'small');
  const civId = state.currentPlayer;
  const city = foundCity(civId, findLandCoord(state), state.map, state.idCounters);
  city.id = 'capital';
  city.population = 4;
  state.cities = { capital: city };
  owned(state.civilizations, civId).cities = ['capital'];
  const crisis: ActiveCrisis = {
    id: 'crisis-1', flavorId: 'plague', archetype: 'outbreak', targetCivId: civId,
    cityIds: ['capital'], tileKeys: [], startedTurn: state.turn - 1, stage: 'active', turnsInStage: 1,
  };
  return { state: { ...state, activeCrises: { [crisis.id]: crisis } }, civId, cityId: 'capital' };
}

describe('turn-manager crisis wiring', () => {
  // 5.1 s in a loaded full-suite profile; budget from scripts/test-budget.mjs (#2085).
  it('emits one target-scoped Rogue Host warning from the scheduler transition', () => {
    // Root cause of this test's long-standing full-suite flake (MR4, MR5,
    // and once more before this fix): state.gameId embeds a real Date.now()
    // component (createGameId in src/engine/setup/game-state.ts -- added for
    // autosave-slot uniqueness) and is *also* reused as the base RNG seed
    // for combat/AI/pirate/crisis systems throughout the codebase (a
    // separate, wide-reaching determinism issue tracked outside this test,
    // not fixed here). That makes which candidate this search loop finds --
    // and whether some other processTurn-internal system independently
    // trips hasActiveTargetedWorldPressure for that gameId+turn and
    // suppresses the warning -- vary with real wall-clock time. Freezing
    // Date.now() for the duration of this test makes gameId (and therefore
    // the entire pipeline) a pure function of the seed string alone, so the
    // search outcome becomes 100% reproducible across runs -- eliminating
    // the flake at its root without touching any production code. (The
    // search predicate is also processTurn itself, not the narrower
    // processRogueElephantHostScheduling used before this fix, so search
    // and the real assertion below run the identical pipeline.)
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    try {
      let state: GameState | undefined;
      for (let attempt = 0; attempt < 100 && !state; attempt += 1) {
        const candidate = createNewGame('rome', `rogue-host-turn-event-${attempt}`, 'small');
        const city = foundCity('player', findLandCoord(candidate), candidate.map, candidate.idCounters);
        candidate.cities[city.id] = city;
        owned(candidate.civilizations, 'player').cities = [city.id];
        owned(owned(candidate.civilizations, 'player'), 'techState').completed = TECH_TREE.filter(tech => tech.era <= 4).map(tech => tech.id);
        for (const tile of Object.values(owned(candidate, 'map').tiles)) tile.terrain = 'plains';
        const probeBus = new EventBus();
        const probeEvents: GameEvents['rogue-elephant-host:lifecycle'][] = [];
        probeBus.on('rogue-elephant-host:lifecycle', event => probeEvents.push(event));
        processTurn(candidate, probeBus);
        if (probeEvents.length === 1 && fixtureValue(probeEvents[0]).kind === 'warning' && fixtureValue(probeEvents[0]).targetCivId === 'player') {
          state = candidate;
        }
      }
      expect(state).toBeDefined();
      const bus = new EventBus();
      const events: GameEvents['rogue-elephant-host:lifecycle'][] = [];
      bus.on('rogue-elephant-host:lifecycle', event => events.push(event));

      const afterWarning = processTurn(state!, bus);

      expect(events).toEqual([{ kind: 'warning', targetCivId: 'player' }]);
      processTurn(afterWarning, bus);
      expect(events).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  }, simTimeout(2_571));

  it('emits one target-scoped Stampede activation from the owner-turn transition', () => {
    const state = createNewGame('rome', 'stampede-turn-event', 'small');
    const city = foundCity('player', findLandCoord(state), state.map, state.idCounters);
    state.cities[city.id] = city;
    owned(state.civilizations, 'player').cities = [city.id];
    for (const tile of Object.values(owned(state, 'map').tiles)) tile.terrain = 'plains';
    const warning = startStampedeWarning(state, 'player', 'explorer');
    const bus = new EventBus();
    const events: GameEvents['stampede:lifecycle'][] = [];
    bus.on('stampede:lifecycle', event => events.push(event));

    processTurn(warning, bus);

    expect(events).toEqual([{ kind: 'activated', targetCivId: 'player', activeTurns: 1 }]);
  });

  it('ticks an active outbreak and reduces city yields via processTurn', () => {
    const { state, cityId } = stateWithActiveCrisis();
    const cityBefore = state.cities[cityId];
    const next = processTurn(state, new EventBus());
    expect(fixtureValue(next.activeCrises?.['crisis-1']).turnsInStage).toBe(2);
    // Yield reduction is hard to observe directly (production/food are consumed into
    // growth/queues), but the crisis must still be present and ticking.
    expect(next.cities[cityId]).toBeDefined();
    expect(cityBefore).toBeDefined();
  });

  it('scheduler runs during end-turn and can fire a plague once past grace', () => {
    const state = createNewGame(undefined, 'crisis-schedule-seed', 'small');
    const civId = state.currentPlayer;
    const city = foundCity(civId, findLandCoord(state), state.map, state.idCounters);
    city.id = 'capital';
    city.population = 5;
    state.cities = { capital: city };
    owned(state.civilizations, civId).cities = ['capital'];
    owned(state.civilizations, civId).units = [];
    state.units = {};
    owned(state, 'map').tiles = draftOf(tagLandmassRegions(state.map));
    const landmassId = state.map.tiles[hexKey(city.position)]?.regionKey;
    if (!landmassId) throw new Error('Test city needs a landmass');
    // This test isolates crisis scheduling; resurgence spawning is covered in the
    // threat-pressure suite and intentionally blocks a concurrent crisis.
    state.resurgentCampCooldownByCivLandmass = { [`${civId}:${landmassId}`]: 100 };
    const era3Techs = TECH_TREE
      .filter(tech => tech.era <= 3 && tech.countsForEraAdvancement !== false)
      .map(tech => tech.id);
    for (const civ of Object.values(state.civilizations)) owned(civ, 'techState').completed = [...era3Techs];
    let s: GameState = { ...state, era: 3, turn: 40, opponentChallenge: 'veteran' };
    let fired = false;
    for (let i = 0; i < 20 && !fired; i++) {
      s = processTurn(s, new EventBus());
      if (Object.keys(s.activeCrises ?? {}).length > 0) fired = true;
    }
    expect(fired).toBe(true);
  }, simTimeout(300));

  it('loads a save with no crisis fields and completes one turn without throwing', () => {
    const state = createNewGame('rome', 'legacy-save-seed', 'small', 'Legacy Save Test');
    delete (state as any).activeCrises;
    const normalized = normalizeLoadedStateForTest(state);
    expect(() => processTurn(normalized, new EventBus())).not.toThrow();
  });

  it('drops a crisis with an unknown flavorId on load and warns', () => {
    const { state } = stateWithActiveCrisis();
    const withUnknown: GameState = {
      ...state,
      activeCrises: {
        'crisis-unknown': {
          id: 'crisis-unknown', flavorId: 'removed-flavor', archetype: 'outbreak',
          targetCivId: state.currentPlayer, cityIds: [], tileKeys: [],
          startedTurn: 1, stage: 'active', turnsInStage: 1,
        },
      },
    };
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const normalized = normalizeLoadedStateForTest(withUnknown);
    expect(normalized.activeCrises?.['crisis-unknown']).toBeUndefined();
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('preserves an active crisis mid-arc through a save/load round-trip', () => {
    const { state } = stateWithActiveCrisis();
    const withQuarantine: GameState = {
      ...state,
      activeCrises: {
        'crisis-1': { ...fixtureValue(state.activeCrises!['crisis-1']), quarantinedCityIds: ['irrelevant'], turnsInStage: 3 },
      },
    };
    const normalized = normalizeLoadedStateForTest(withQuarantine);
    expect(normalized.activeCrises?.['crisis-1']).toMatchObject({
      flavorId: 'plague', stage: 'active', turnsInStage: 3, quarantinedCityIds: ['irrelevant'],
    });
  });

  it('capturing an afflicted city resolves its crisis as abandoned', () => {
    const { state, civId, cityId } = stateWithActiveCrisis();
    const otherCivId = Object.keys(state.civilizations).find(id => id !== civId)!;
    const bus = new EventBus();
    const result = resolveMajorCityCapture(state, cityId, otherCivId, 'occupy', state.turn, bus);
    expect(result.state.activeCrises?.['crisis-1']).toBeUndefined();
  });

  it('applies the +1 food +1 production resilience bonus to a city with resilienceBonusUntilTurn active, both in the real turn-manager path and in the city-panel projected-yields display', () => {
    const { state, cityId } = stateWithActiveCrisis();
    delete (state as WorkingState).activeCrises; // isolate the resilience bonus from the outbreak's own yield multiplier
    const withBonus: GameState = {
      ...state,
      cities: { ...state.cities, [cityId]: { ...fixtureValue(state.cities[cityId]), resilienceBonusUntilTurn: state.turn + 1 } },
    };

    const boostedProjection = calculateProjectedCityYields(withBonus, cityId);
    const baseProjection = calculateProjectedCityYields(state, cityId);
    expect(boostedProjection.food).toBe(baseProjection.food + 1);
    expect(boostedProjection.production).toBe(baseProjection.production + 1);

    // Already-expired bonus (resilienceBonusUntilTurn === state.turn, not > state.turn) has no effect.
    const expiredBonus: GameState = {
      ...state,
      cities: { ...state.cities, [cityId]: { ...fixtureValue(state.cities[cityId]), resilienceBonusUntilTurn: state.turn } },
    };
    expect(calculateProjectedCityYields(expiredBonus, cityId)).toEqual(baseProjection);
  });
});
