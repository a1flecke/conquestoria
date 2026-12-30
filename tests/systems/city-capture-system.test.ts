import { resolveCityInteraction } from '@/systems/city-interaction';
import { calculateCityAssaultStrengths, getCityCounterFireDamage, getCityOwnerBonus } from '@/domain/combat/city-siege.queries';
import { createSimulationRng } from '@/kernel/simulation-rng';
import type { WorkingState } from '@/core/working-state';
import { draftOf } from '@/kernel/immutability';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, it, expect, vi } from 'vitest';
import { EventBus, publish } from '@/kernel/event-bus';
import { createNewGame } from '@/engine/setup/game-state';
import type { CombatResult, GameEvents, GameState, GeneralCareerEvent } from '@/core/types';
import { hexKey } from '@/kernel/hex-utils';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { resolveCombat } from '@/domain/combat/combat.queries';
import { applyCombatOutcomeToState } from '@/systems/combat-reward-system';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { makeBreakawayFixture } from './helpers/breakaway-fixture';
import { getCivilizationLiveness } from '@/domain/civs/civilization-liveness.queries';
import { reconcileCivilizationLiveness } from '@/systems/civilization-elimination-system';
import { assertSaveStateInvariants } from '../helpers/save-state-invariants';
import { assertSimulationEquivalent } from '../helpers/deterministic-state';
import {
  beginMajorCityAssault,
  majorCityCaptureEvents,
  recordCityCaptureCareerEvents,
  resolveMajorCityCapture,
  transferCapturedCityOwnership,
} from '@/systems/city-capture-system';
import { transferLegendaryWondersForCity } from '@/domain/wonders/wonder-handover.commands';
import { getLegendaryWonderCityYieldBonus, getLegendaryWonderCivYieldBonus } from '@/domain/wonders/wonder-yields.queries';
import { createSpyFromUnit } from '@/systems/espionage-spy-lifecycle';
import { assertEspionageSpyIntegrity } from '@/engine/state-invariants/content-invariants';
import { owned, ownedDiplomacy } from '../helpers/owned-state';

const mkC = () => ({ nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 });

describe('city-capture-system', () => {
  it('removes a former owner national project when its host city is occupied', () => {
    const state = makeExposedCityCaptureState({ population: 2, buildings: [] });
    const cityId = 'athens';
    state.cities[cityId] = { ...state.cities[cityId]!, buildings: ['regional_capital'] };
    state.builtNationalProjects = {
      'ai-1:regional_capital': { civId: 'ai-1', cityId, eraBuilt: 4 },
    };

    const next = resolveMajorCityCapture(state, cityId, 'player', 'occupy', state.turn).state;
    expect(next.builtNationalProjects?.['ai-1:regional_capital']).toBeUndefined();
    expect(next.builtNationalProjects?.['player:regional_capital']).toBeUndefined();
    expect(next.cities[cityId]?.buildings).not.toContain('regional_capital');
  });

  function makeExposedCityCaptureState({
    population,
    buildings,
  }: {
    population: number;
    buildings: string[];
  }): WorkingState {
    const state = createNewGame(undefined, 'capture-empty-city', 'small');
    owned(state.civilizations, 'player').cities = [];
    owned(state.civilizations, 'ai-1').cities = [];
    ownedDiplomacy(owned(state.civilizations, 'player')).relationships['ai-1'] = 0;
    ownedDiplomacy(owned(state.civilizations, 'ai-1')).relationships.player = 0;
    state.cities = {};

    state.cities.athens = {
      ...foundCity('ai-1', { q: 1, r: 0 }, state.map, mkC()),
      id: 'athens',
      name: 'Athens',
      owner: 'ai-1',
      position: { q: 1, r: 0 },
      population,
      buildings,
      ownedTiles: [{ q: 1, r: 0 }, { q: 1, r: 1 }],
    };
    owned(state.civilizations, 'ai-1').cities = ['athens'];
    fixtureValue(owned(state, 'map').tiles[hexKey({ q: 1, r: 0 })]).owner = 'ai-1';
    fixtureValue(owned(state, 'map').tiles[hexKey({ q: 1, r: 1 })]).owner = 'ai-1';

    return state;
  }

  function addLegendaryProject(state: WorkingState, ownerId: string, cityId: string, wonderId = 'oracle-of-delphi'): void {
    state.legendaryWonderProjects = {
      ...(state.legendaryWonderProjects ?? {}),
      [`${wonderId}:${ownerId}:${cityId}`]: {
        wonderId,
        ownerId,
        cityId,
        phase: 'questing',
        investedProduction: 12,
        transferableProduction: 0,
        questSteps: [],
      },
    };
  }

  function makeMajorAssaultState(): WorkingState {
    // population 1 (not 4): with the new intrinsic-strength mechanic (#522), a
    // swordsman (strength 25) needs a comfortable margin over intrinsic strength
    // (CITY_BASE_STRENGTH + population*CITY_STRENGTH_PER_POPULATION, city-siege-system.ts)
    // so this fixture's existing unconditional-success assertions stay reliable
    // regardless of the ±20% RNG factor. Tests that specifically exercise low-odds
    // outcomes construct their own city stats instead of using this shared fixture --
    // see the new describe block below.
    const state = makeExposedCityCaptureState({
      population: 1,
      buildings: [],
    });
    const attacker = createUnit(
      'swordsman',
      'player',
      { q: 0, r: 0 },
      state.idCounters,
    );
    attacker.id = 'attacker';
    attacker.movementPointsLeft = 2;
    state.units = { ...state.units, [attacker.id]: attacker };
    owned(state.civilizations, 'player').units = [...fixtureValue(state.civilizations.player).units, attacker.id];
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['ai-1'];
    ownedDiplomacy(owned(state.civilizations, 'ai-1')).atWarWith = ['player'];
    fixtureValue(owned(state, 'map').tiles['0,0']).terrain = 'grassland';
    fixtureValue(owned(state, 'map').tiles['1,0']).terrain = 'grassland';
    return state;
  }

  // #966: "any military unit with offensive capabilities should be able to roll into an
  // undefended enemy city and capture it." The siege/bombard exclusion in canUnitOccupyCity
  // is gone; the remaining gate is land + combat strength + a city-capable attack profile.
  it('#966 lets a siege unit capture an undefended city', () => {
    const state = makeMajorAssaultState();
    state.units.attacker = {
      ...createUnit('catapult', 'player', { q: 0, r: 0 }, state.idCounters),
      id: 'attacker',
      movementPointsLeft: 2,
    };

    const result = beginMajorCityAssault(state, 'attacker', 'athens', { actor: 'player', civId: 'player' });

    expect(result.ok).toBe(true);
  });

  it('#966 lets a ranged unit capture an undefended city', () => {
    const state = makeMajorAssaultState();
    state.units.attacker = {
      ...createUnit('archer', 'player', { q: 0, r: 0 }, state.idCounters),
      id: 'attacker',
      movementPointsLeft: 2,
    };

    const result = beginMajorCityAssault(state, 'attacker', 'athens', { actor: 'player', civId: 'player' });

    expect(result.ok).toBe(true);
  });

  it('lets a human Mechanized Infantry capture and hold a major city through the shared path', () => {
    const state = makeMajorAssaultState();
    state.units.attacker = {
      ...createUnit('mechanized_infantry', 'player', { q: 0, r: 0 }, state.idCounters),
      id: 'attacker',
      movementPointsLeft: 3,
    };
    const before = structuredClone(state);
    const bus = new EventBus();
    const moved = vi.fn();
    bus.on('unit:move', moved);

    const result = beginMajorCityAssault(
      state,
      'attacker',
      'athens',
      { actor: 'player', civId: 'player' },
    );
    publish(bus, result.events);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(state).toEqual(before);
    expect(fixtureValue(result.state.units.attacker).position).toEqual({ q: 1, r: 0 });
    expect(fixtureValue(result.state.units.attacker).movementPointsLeft).toBe(0);
    expect(result.pending.cityId).toBe('athens');
    expect(moved).toHaveBeenCalledOnce();

    const capture = resolveMajorCityCapture(
      result.state,
      'athens',
      'player',
      'occupy',
      result.state.turn,
    );
    expect(fixtureValue(capture.state.cities.athens).owner).toBe('player');
    expect(fixtureValue(capture.state.units.attacker).position).toEqual({ q: 1, r: 0 });
  });

  it('rejects embarked cargo and based aircraft in beginMajorCityAssault without mutating state', () => {
    const embarked = makeMajorAssaultState();
    embarked.units.attacker = { ...fixtureValue(embarked.units.attacker), transportId: 'ship-1' };
    const embarkedResult = beginMajorCityAssault(embarked, 'attacker', 'athens', { actor: 'player', civId: 'player' });
    expect(embarkedResult).toEqual({ ok: false, state: embarked, reason: 'cannot-capture', events: [] });

    const based = makeMajorAssaultState();
    based.units.attacker = { ...fixtureValue(based.units.attacker), airBase: { kind: 'city', cityId: 'home' } };
    const basedResult = beginMajorCityAssault(based, 'attacker', 'athens', { actor: 'player', civId: 'player' });
    expect(basedResult).toEqual({ ok: false, state: based, reason: 'cannot-capture', events: [] });
  });

  it('emits capture, territory, and elimination transitions from one shared helper', () => {
    const state = makeMajorAssaultState();
    const settlerId = fixtureValue(state.civilizations['ai-1']).units.find(unitId =>
      state.units[unitId]?.type === 'settler');
    if (!settlerId) throw new Error('fixture requires ai settler');
    delete state.units[settlerId];
    owned(state.civilizations, 'ai-1').units = fixtureValue(state.civilizations['ai-1']).units
      .filter(unitId => unitId !== settlerId);
    const result = resolveMajorCityCapture(
      state,
      'athens',
      'player',
      'occupy',
      state.turn,
    );
    const bus = new EventBus();
    const captured = vi.fn();
    const flipped = vi.fn();
    const eliminated = vi.fn();
    bus.on('city:captured', captured);
    bus.on('territory:tile-flipped', flipped);
    bus.on('civ:eliminated', eliminated);

    publish(
      bus,
      majorCityCaptureEvents(
        state,
        result,
        'athens',
        'player',
        'ai-1',
      ),
    );

    expect(captured).toHaveBeenCalledOnce();
    expect(flipped).toHaveBeenCalled();
    expect(eliminated).toHaveBeenCalledWith({
      civId: 'ai-1',
      eliminatedBy: 'player',
    });
  });

  it('does not re-emit near-defeat when the former owner was already there', () => {
    const state = makeMajorAssaultState();
    const second = foundCity(
      'ai-1',
      { q: 4, r: 4 },
      state.map,
      state.idCounters,
    );
    second.id = 'sparta';
    state.cities[second.id] = second;
    owned(state.civilizations, 'ai-1').cities.push(second.id);
    owned(state.civilizations, 'ai-1').nearDefeat = true;
    const result = resolveMajorCityCapture(
      state,
      'athens',
      'player',
      'occupy',
      state.turn,
    );
    const bus = new EventBus();
    const nearDefeat = vi.fn();
    bus.on('civ:near-defeat', nearDefeat);

    publish(
      bus,
      majorCityCaptureEvents(
        state,
        result,
        'athens',
        'player',
        'ai-1',
      ),
    );

    expect(nearDefeat).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: 'peace',
      mutate: (state: GameState) => {
        ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = [];
        ownedDiplomacy(owned(state.civilizations, 'ai-1')).atWarWith = [];
      },
      reason: 'not-at-war',
    },
    {
      name: 'exhausted movement',
      mutate: (state: GameState) => {
        owned(state.units, 'attacker').movementPointsLeft = 0;
      },
      reason: 'illegal-movement',
    },
    {
      name: 'occupied destination',
      mutate: (state: WorkingState) => {
        const defender = createUnit(
          'warrior',
          'ai-1',
          { q: 1, r: 0 },
          state.idCounters,
        );
        defender.id = 'city-defender';
        state.units[defender.id] = defender;
        owned(state.civilizations, 'ai-1').units.push(defender.id);
      },
      reason: 'city-defended',
    },
    {
      name: 'impassable terrain',
      mutate: (state: GameState) => {
        fixtureValue(owned(state, 'map').tiles['1,0']).terrain = 'coast';
      },
      reason: 'illegal-movement',
    },
    {
      // #966: siege units CAN capture now; a strength-0 non-combatant still cannot.
      name: 'strength-0 non-combatant',
      mutate: (state: GameState) => {
        owned(state.units, 'attacker').type = 'settler';
      },
      reason: 'cannot-capture',
    },
    {
      name: 'naval unit (cannot occupy a land tile)',
      mutate: (state: GameState) => {
        owned(state.units, 'attacker').type = 'frigate';
      },
      reason: 'cannot-capture',
    },
  ])('rejects a major-city assault during $name', ({ mutate, reason }) => {
    const state = makeMajorAssaultState();
    mutate(state);
    const before = structuredClone(state);

    const result = beginMajorCityAssault(
      state,
      'attacker',
      'athens',
      { actor: 'ai', civId: 'player' },
    );

    expect(result).toMatchObject({ ok: false, reason });
    expect(state).toEqual(before);
  });

  it('allows only the exact surviving attacker to advance after defeating the final city defender', () => {
    const state = makeMajorAssaultState();
    const defender = createUnit(
      'warrior',
      'ai-1',
      { q: 1, r: 0 },
      state.idCounters,
    );
    defender.id = 'city-defender';
    defender.health = 1;
    state.units[defender.id] = defender;
    owned(state.civilizations, 'ai-1').units.push(defender.id);
    const combat = resolveCombat(
      fixtureValue(state.units.attacker),
      defender,
      state.map,
      42,
      undefined,
      state.era,
    );
    const afterCombat = applyCombatOutcomeToState(state, combat, 42).state;

    const result = beginMajorCityAssault(
      afterCombat,
      'attacker',
      'athens',
      {
        actor: 'ai',
        civId: 'player',
        precedingCombat: combat,
      },
    );

    expect(combat.attackerSurvived).toBe(true);
    expect(combat.defenderSurvived).toBe(false);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(fixtureValue(result.state.units.attacker).position).toEqual({ q: 1, r: 0 });
    expect(fixtureValue(result.state.units.attacker).hasActed).toBe(true);

    const wrongAttacker = beginMajorCityAssault(
      afterCombat,
      'attacker',
      'athens',
      {
        actor: 'ai',
        civId: 'player',
        precedingCombat: { ...combat, attackerId: 'somebody-else' },
      },
    );
    expect(wrongAttacker).toMatchObject({
      ok: false,
      reason: 'invalid-post-combat-advance',
    });
  });

  it('keeps instability pressure when the former owner reconquers its own breakaway city', () => {
    const { state, cityId } = makeBreakawayFixture({ breakawayStartedTurn: 12 });

    const result = transferCapturedCityOwnership(state, cityId, 'player', state.turn);

    expect(fixtureValue(result.cities[cityId]).owner).toBe('player');
    expect(fixtureValue(result.cities[cityId]).unrestLevel).toBe(1);
    expect(fixtureValue(result.cities[cityId]).conquestTurn).toBeUndefined();
  });

  it('preserves breakaway reconquest behavior in the shared occupy resolver', () => {
    const { state, cityId } = makeBreakawayFixture({ breakawayStartedTurn: 12 });

    const result = resolveMajorCityCapture(state, cityId, 'player', 'occupy', state.turn);

    expect(result.outcome).toBe('occupied');
    expect(fixtureValue(result.state.cities[cityId]).owner).toBe('player');
    expect(fixtureValue(result.state.cities[cityId]).unrestLevel).toBe(1);
    expect(fixtureValue(result.state.cities[cityId]).conquestTurn).toBeUndefined();
    expect(fixtureValue(result.state.cities[cityId]).occupation).toBeUndefined();
  });

  it('sanitizes non-finite captor gold when razing a captured city', () => {
    const state = makeMajorAssaultState();
    owned(state.civilizations, 'player').gold = Number.NaN;
    const result = resolveMajorCityCapture(state, 'athens', 'player', 'raze', state.turn);
    expect(result.outcome).toBe('razed');
    expect(Number.isFinite(fixtureValue(result.state.civilizations.player).gold)).toBe(true);
    expect(fixtureValue(result.state.civilizations.player).gold).toBe(result.goldAwarded);
  });

  it.each(['capture', 'transfer'] as const)('reconciles final-city breakaway reconquest through %s', entry => {
    const { state, cityId, breakawayId } = makeBreakawayFixture({ breakawayStartedTurn: 12 });
    owned(state.units, 'unit-player').position = { q: 0, r: 0 };
    const before = structuredClone(state);
    const next = entry === 'capture'
      ? resolveMajorCityCapture(state, cityId, 'player', 'occupy', state.turn).state
      : transferCapturedCityOwnership(state, cityId, 'player', state.turn);

    expect(fixtureValue(next.civilizations[breakawayId]).isEliminated).toBe(true);
    expect(next.units['unit-breakaway']).toBeUndefined();
    expect(fixtureValue(next.civilizations.player).diplomacy.relationships[breakawayId]).toBeUndefined();
    expect(getCivilizationLiveness(next, breakawayId)).toEqual({ living: false, reason: 'eliminated' });
    expect(reconcileCivilizationLiveness(next, next).transitions).toEqual([]);
    assertSaveStateInvariants(next, `breakaway ${entry}`);
    const repeated = entry === 'capture'
      ? resolveMajorCityCapture(before, cityId, 'player', 'occupy', before.turn).state
      : transferCapturedCityOwnership(before, cityId, 'player', before.turn);
    assertSimulationEquivalent(next, repeated, `deterministic breakaway ${entry}`);
    expect(state).toEqual(before);
  });

  it.each(['capture', 'transfer'] as const)('preserves a breakaway settler survivor through %s reconquest', entry => {
    const { state, cityId, breakawayId } = makeBreakawayFixture({ breakawayStartedTurn: 12 });
    owned(state.units, 'unit-player').position = { q: 0, r: 0 };
    owned(state.units, 'unit-breakaway').type = 'settler';
    const before = structuredClone(state);
    const next = entry === 'capture'
      ? resolveMajorCityCapture(state, cityId, 'player', 'occupy', state.turn).state
      : transferCapturedCityOwnership(state, cityId, 'player', state.turn);

    expect(getCivilizationLiveness(next, breakawayId)).toEqual({ living: true, reason: 'settler' });
    expect(fixtureValue(next.civilizations[breakawayId]).cities).toEqual([]);
    expect(fixtureValue(next.civilizations[breakawayId]).units).toEqual(['unit-breakaway']);
    expect(Object.keys(fixtureValue(next.civilizations.player).diplomacy.relationships)).toContain(breakawayId);
    expect(reconcileCivilizationLiveness(next, next).transitions).toEqual([]);
    assertSaveStateInvariants(next, `breakaway settler ${entry}`);
    expect(state).toEqual(before);
  });

  it.each(['capture', 'transfer'] as const)('resolves a surviving breakaway aircraft based at the city through %s reconquest', entry => {
    const { state, cityId, breakawayId } = makeBreakawayFixture({ breakawayStartedTurn: 12 });
    owned(state.units, 'unit-player').position = { q: 0, r: 0 };
    owned(state.units, 'unit-breakaway').type = 'settler';
    state.cities[cityId] = { ...state.cities[cityId]!, buildings: ['airfield'] };
    state.units['jet-breakaway'] = {
      id: 'jet-breakaway', type: 'jet_fighter', owner: breakawayId, position: { ...state.cities[cityId]!.position },
      movementPointsLeft: 6, health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false,
      airBase: { kind: 'city', cityId },
    };
    owned(state.civilizations, breakawayId).units = [...fixtureValue(state.civilizations[breakawayId]).units, 'jet-breakaway'];
    assertSaveStateInvariants(state, 'breakaway aircraft fixture');

    const next = entry === 'capture'
      ? resolveMajorCityCapture(state, cityId, 'player', 'occupy', state.turn).state
      : transferCapturedCityOwnership(state, cityId, 'player', state.turn);

    expect(next.cities[cityId]!.owner).toBe('player');
    // The breakaway keeps its settler, so it survives; its jet must not stay on the captor's airfield.
    expect(getCivilizationLiveness(next, breakawayId)).toEqual({ living: true, reason: 'settler' });
    expect(next.units['jet-breakaway']?.airBase).not.toEqual({ kind: 'city', cityId });
    assertSaveStateInvariants(next, `breakaway aircraft ${entry}`);
  });

  it('emits a breakaway elimination once from the committed capture result', () => {
    const { state, cityId, breakawayId } = makeBreakawayFixture({ breakawayStartedTurn: 12 });
    const bus = new EventBus();
    const eliminated = vi.fn();
    bus.on('civ:eliminated', eliminated);
    const first = resolveMajorCityCapture(state, cityId, 'player', 'occupy', state.turn);
    publish(bus, majorCityCaptureEvents(state, first, cityId, 'player', breakawayId));
    const second = resolveMajorCityCapture(first.state, cityId, 'player', 'occupy', state.turn);
    publish(bus, majorCityCaptureEvents(first.state, second, cityId, 'player', 'player'));

    expect(eliminated).toHaveBeenCalledExactlyOnceWith({ civId: breakawayId, eliminatedBy: 'player' });
  });

  it('clears an Imperial Levy on capture so a new captor never inherits it (#1338)', () => {
    const state = makeExposedCityCaptureState({ population: 2, buildings: [] });
    state.cities.athens = { ...fixtureValue(state.cities.athens), levy: 'light', levyChangedTurn: 3 };

    const result = resolveMajorCityCapture(state, 'athens', 'player', 'occupy', state.turn);

    expect(fixtureValue(result.state.cities.athens).owner).toBe('player');
    expect(fixtureValue(result.state.cities.athens).levy).toBeUndefined();
    expect(fixtureValue(result.state.cities.athens).levyChangedTurn).toBeUndefined();
  });

  describe('Great General progress from city capture (#544 MR3)', () => {
    it('awards the capturing civ General progress when occupying an enemy city', () => {
      const state = makeExposedCityCaptureState({ population: 6, buildings: ['granary'] });

      const result = resolveMajorCityCapture(state, 'athens', 'player', 'occupy', state.turn);

      expect(fixtureValue(result.state.civilizations.player).generalProgress).toEqual({ points: 30, generalsEarned: 0 });
    });

    it('awards the capturing civ General progress when razing an enemy city', () => {
      const state = makeExposedCityCaptureState({ population: 4, buildings: ['granary'] });

      const result = resolveMajorCityCapture(state, 'athens', 'player', 'raze', state.turn);

      expect(fixtureValue(result.state.civilizations.player).generalProgress).toEqual({ points: 30, generalsEarned: 0 });
    });

    it('accumulates onto existing General progress rather than overwriting it', () => {
      const state = makeExposedCityCaptureState({ population: 6, buildings: ['granary'] });
      owned(state.civilizations, 'player').generalProgress = { points: 50, generalsEarned: 1 };

      const result = resolveMajorCityCapture(state, 'athens', 'player', 'occupy', state.turn);

      expect(fixtureValue(result.state.civilizations.player).generalProgress).toEqual({ points: 80, generalsEarned: 1 });
    });

    it('does NOT award General progress when a former owner reconquers its own breakaway city', () => {
      const { state, cityId } = makeBreakawayFixture({ breakawayStartedTurn: 12 });

      const result = resolveMajorCityCapture(state, cityId, 'player', 'occupy', state.turn);

      expect(fixtureValue(result.state.civilizations.player).generalProgress).toBeUndefined();
    });
  });

  it('occupies a captured city by halving population and transferring all owned tiles', () => {
    const state = makeExposedCityCaptureState({ population: 6, buildings: ['granary', 'library'] });

    const result = resolveMajorCityCapture(state, 'athens', 'player', 'occupy', state.turn);

    expect(fixtureValue(result.state.cities.athens).owner).toBe('player');
    expect(fixtureValue(result.state.cities.athens).population).toBe(3);
    expect(fixtureValue(result.state.cities.athens).occupation).toEqual(
      expect.objectContaining({ originalOwnerId: 'ai-1', turnsRemaining: 10 }),
    );
    for (const coord of fixtureValue(result.state.cities.athens).ownedTiles) {
      expect(fixtureValue(result.state.map.tiles[hexKey(coord)]).owner).toBe('player');
    }
  });

  it('recalculates captured city territory when legacy owned tiles are missing', () => {
    const state = makeExposedCityCaptureState({ population: 6, buildings: [] });
    state.cities.athens = { ...fixtureValue(state.cities.athens), ownedTiles: [] };
    fixtureValue(owned(state, 'map').tiles[hexKey({ q: 1, r: 0 })]).owner = 'ai-1';

    const result = resolveMajorCityCapture(state, 'athens', 'player', 'occupy', state.turn);

    expect(result.outcome).toBe('occupied');
    expect(fixtureValue(result.state.cities.athens).ownedTiles.map(hexKey)).toContain('1,0');
    expect(fixtureValue(result.state.map.tiles[hexKey({ q: 1, r: 0 })]).owner).toBe('player');
  });

  it('returns territory tile-flipped events when occupation transfers improved territory', () => {
    const state = makeExposedCityCaptureState({ population: 6, buildings: ['granary'] });
    const farmCoord = { q: 1, r: 1 };
    owned(state, 'map').tiles[hexKey(farmCoord)] = {
      ...draftOf(fixtureValue(state.map.tiles[hexKey(farmCoord)])),
      terrain: 'grassland',
      owner: 'ai-1',
      improvement: 'farm',
      improvementTurnsLeft: 0,
    };

    const result = resolveMajorCityCapture(state, 'athens', 'player', 'occupy', state.turn);

    expect(result.territoryEvents).toContainEqual<GameEvents['territory:tile-flipped']>({
      coord: farmCoord,
      previousOwner: 'ai-1',
      newOwner: 'player',
      improvement: 'farm',
      constructionCancelled: false,
    });
  });

  it('returns no territory flip event for razed tiles that become neutral', () => {
    const state = makeExposedCityCaptureState({ population: 4, buildings: ['granary'] });
    const ownedCoord = { q: 1, r: 1 };
    state.cities.athens = {
      ...fixtureValue(state.cities.athens),
      ownedTiles: [fixtureValue(state.cities.athens).position, ownedCoord],
    };
    owned(state, 'map').tiles[hexKey(ownedCoord)] = {
      ...draftOf(fixtureValue(state.map.tiles[hexKey(ownedCoord)])),
      terrain: 'grassland',
      owner: 'ai-1',
      improvement: 'farm',
      improvementTurnsLeft: 0,
    };

    const result = resolveMajorCityCapture(state, 'athens', 'player', 'raze', state.turn);

    expect(result.outcome).toBe('razed');
    expect(result.territoryEvents).toEqual([]);
  });

  it('reassigns legendary wonder projects to the new owner when a city is occupied', () => {
    const state = makeExposedCityCaptureState({ population: 6, buildings: ['granary'] });
    addLegendaryProject(state, 'ai-1', 'athens');

    const result = resolveMajorCityCapture(state, 'athens', 'player', 'occupy', state.turn);

    expect(Object.keys(result.state.legendaryWonderProjects ?? {})).toEqual(['oracle-of-delphi:player:athens']);
    expect(result.state.legendaryWonderProjects?.['oracle-of-delphi:player:athens']).toEqual(
      expect.objectContaining({ ownerId: 'player', cityId: 'athens' }),
    );
  });

  it('#591 MR4: deletes cityFaith when a city is razed', () => {
    const state = makeExposedCityCaptureState({ population: 6, buildings: ['granary'] });
    state.cityFaith = { athens: { religionId: 'religion-ai-1', isHolyCity: true } };

    const result = resolveMajorCityCapture(state, 'athens', 'player', 'raze', state.turn);

    expect(result.state.cityFaith?.athens).toBeUndefined();
  });

  it('#591 MR4: preserves cityFaith (under the new owner) when a city is captured (occupy)', () => {
    const state = makeExposedCityCaptureState({ population: 6, buildings: ['granary'] });
    state.cityFaith = { athens: { religionId: 'religion-ai-1', isHolyCity: true } };

    const result = resolveMajorCityCapture(state, 'athens', 'player', 'occupy', state.turn);

    expect(result.state.cityFaith?.athens).toEqual({ religionId: 'religion-ai-1', isHolyCity: true });
    expect(fixtureValue(result.state.cities.athens).owner).toBe('player');
  });

  it('razes a population-1 major city when the conqueror chooses raze', () => {
    const state = makeExposedCityCaptureState({ population: 1, buildings: ['granary'] });

    const result = resolveMajorCityCapture(state, 'athens', 'player', 'raze', state.turn);

    expect(result.outcome).toBe('razed');
    expect(result.state.cities.athens).toBeUndefined();
    expect(result.goldAwarded).toBe(30);
  });

  it('occupies a population-1 major city when the conqueror chooses occupy', () => {
    const state = makeExposedCityCaptureState({ population: 1, buildings: ['granary'] });

    const result = resolveMajorCityCapture(state, 'athens', 'player', 'occupy', state.turn);

    expect(result.outcome).toBe('occupied');
    expect(result.state.cities.athens).toEqual(
      expect.objectContaining({
        owner: 'player',
        population: 1,
        occupation: expect.objectContaining({ originalOwnerId: 'ai-1', turnsRemaining: 10 }),
      }),
    );
    expect(result.goldAwarded).toBe(0);
  });

  it('awards salvage gold and applies a raze relationship penalty', () => {
    const state = makeExposedCityCaptureState({ population: 4, buildings: ['granary', 'library', 'monument'] });
    const before = fixtureValue(state.civilizations['ai-1']).diplomacy.relationships.player;

    const result = resolveMajorCityCapture(state, 'athens', 'player', 'raze', state.turn);

    expect(result.goldAwarded).toBe(10 + Math.floor((40 + 16 + 30) / 2));
    expect(result.state.cities.athens).toBeUndefined();
    expect(fixtureValue(result.state.civilizations['ai-1']).diplomacy.relationships.player).toBe(fixtureValue(before) - 40);
  });

  it('removes legendary wonder projects for a razed city', () => {
    const state = makeExposedCityCaptureState({ population: 4, buildings: ['granary'] });
    addLegendaryProject(state, 'ai-1', 'athens');

    const result = resolveMajorCityCapture(state, 'athens', 'player', 'raze', state.turn);

    expect(result.state.cities.athens).toBeUndefined();
    expect(result.state.legendaryWonderProjects).toEqual({});
  });

  it('preserves another current holder when razing a city with stale owned tiles', () => {
    const state = makeExposedCityCaptureState({ population: 4, buildings: [] });
    const shared = { q: 1, r: 1 };
    state.cities.rome = {
      ...foundCity('player', { q: 3, r: 1 }, state.map, mkC()),
      id: 'rome',
      name: 'Rome',
      owner: 'player',
      position: { q: 3, r: 1 },
      ownedTiles: [shared],
      workedTiles: [shared],
    };
    owned(state.civilizations, 'player').cities = ['rome'];
    owned(state, 'map').tiles[hexKey(shared)] = {
      ...draftOf(fixtureValue(state.map.tiles[hexKey(shared)])),
      terrain: 'grassland',
      owner: 'player',
    };
    state.cities.athens = {
      ...fixtureValue(state.cities.athens),
      ownedTiles: [fixtureValue(state.cities.athens).position, shared],
    };

    const result = resolveMajorCityCapture(state, 'athens', 'player', 'raze', state.turn);

    expect(result.outcome).toBe('razed');
    expect(fixtureValue(result.state.map.tiles[hexKey(shared)]).owner).toBe('player');
    expect(fixtureValue(result.state.cities.rome).workedTiles).toEqual([shared]);
  });

  it('assigns worked tiles to conquered city residents after occupation', () => {
    // foundCity starts with workedTiles: [] — the bug was that nothing assigned
    // workers after capture, so residents had no tiles to work.
    const state = makeExposedCityCaptureState({ population: 4, buildings: [] });

    // Confirm the city starts with no workers (foundCity default)
    expect(fixtureValue(state.cities.athens).workedTiles).toEqual([]);

    const result = resolveMajorCityCapture(state, 'athens', 'player', 'occupy', 1);
    const captured = result.state.cities.athens;

    // Population halves (4 → 2), workers must be assigned to valid tiles
    expect(captured!.workedTiles.length).toBeGreaterThan(0);
    // Every worked tile must be in the city's ownedTiles
    const ownedKeys = new Set((captured!.ownedTiles ?? []).map(c => `${c.q},${c.r}`));
    for (const worked of captured!.workedTiles) {
      expect(ownedKeys.has(`${worked.q},${worked.r}`)).toBe(true);
    }
    // Workers must not exceed halved population
    expect(captured!.workedTiles.length).toBeLessThanOrEqual(captured!.population);
  });

  it('sets isEliminated on the previous owner when their last city is occupied', () => {
    const state = makeExposedCityCaptureState({ population: 4, buildings: [] });
    const settlerId = fixtureValue(state.civilizations['ai-1']).units.find(unitId =>
      state.units[unitId]?.type === 'settler');
    if (!settlerId) throw new Error('fixture requires ai settler');
    delete state.units[settlerId];
    owned(state.civilizations, 'ai-1').units = fixtureValue(state.civilizations['ai-1']).units
      .filter(unitId => unitId !== settlerId);
    const defeatedUnits = [...fixtureValue(state.civilizations['ai-1']).units];
    // ai-1 starts with only 'athens'
    expect(fixtureValue(state.civilizations['ai-1']).cities).toEqual(['athens']);

    const result = resolveMajorCityCapture(state, 'athens', 'player', 'occupy', state.turn);

    expect(fixtureValue(result.state.civilizations['ai-1']).isEliminated).toBe(true);
    expect(fixtureValue(result.state.civilizations['ai-1']).units).toEqual([]);
    expect(defeatedUnits.every(id => result.state.units[id] === undefined)).toBe(true);
    expect(result.elimination?.civId).toBe('ai-1');
  });

  it('sets isEliminated on the previous owner when their last city is razed', () => {
    const state = makeExposedCityCaptureState({ population: 4, buildings: [] });
    const settlerId = fixtureValue(state.civilizations['ai-1']).units.find(unitId =>
      state.units[unitId]?.type === 'settler');
    if (!settlerId) throw new Error('fixture requires ai settler');
    delete state.units[settlerId];
    owned(state.civilizations, 'ai-1').units = fixtureValue(state.civilizations['ai-1']).units
      .filter(unitId => unitId !== settlerId);
    const defeatedUnits = [...fixtureValue(state.civilizations['ai-1']).units];

    const result = resolveMajorCityCapture(state, 'athens', 'player', 'raze', state.turn);

    expect(fixtureValue(result.state.civilizations['ai-1']).isEliminated).toBe(true);
    expect(defeatedUnits.every(id => result.state.units[id] === undefined)).toBe(true);
    expect(result.elimination?.civId).toBe('ai-1');
  });

  it('keeps the previous owner alive when a surviving settler escapes its last city', () => {
    const state = makeExposedCityCaptureState({ population: 4, buildings: [] });
    const settlerId = fixtureValue(state.civilizations['ai-1']).units.find(unitId =>
      state.units[unitId]?.type === 'settler');
    if (!settlerId) throw new Error('fixture requires ai settler');

    const result = resolveMajorCityCapture(state, 'athens', 'player', 'occupy', state.turn);

    expect(fixtureValue(result.state.civilizations['ai-1']).isEliminated).toBeUndefined();
    expect(result.state.units[settlerId]?.type).toBe('settler');
    expect(result.elimination).toBeUndefined();
  });

  it('does not set isEliminated when the previous owner still has other cities', () => {
    const state = makeExposedCityCaptureState({ population: 4, buildings: [] });
    // Give ai-1 a second city so they survive this capture
    owned(state.civilizations, 'ai-1').cities = ['athens', 'sparta'];
    state.cities.sparta = {
      ...foundCity('ai-1', { q: 3, r: 0 }, state.map, mkC()),
      id: 'sparta',
      name: 'Sparta',
      owner: 'ai-1',
      position: { q: 3, r: 0 },
      population: 3,
      buildings: [],
    };

    const result = resolveMajorCityCapture(state, 'athens', 'player', 'occupy', state.turn);

    expect(fixtureValue(result.state.civilizations['ai-1']).isEliminated).toBeFalsy();
  });

  describe('city-capture-system intrinsic defense (#522)', () => {
    function makeUndefendedWalledCityState({
      population,
      buildings,
      attackerType = 'warrior',
    }: {
      population: number;
      buildings: string[];
      attackerType?: 'warrior' | 'swordsman' | 'tank';
    }): WorkingState {
      const state = makeExposedCityCaptureState({ population, buildings });
      const attacker = createUnit(attackerType, 'player', { q: 0, r: 0 }, state.idCounters);
      attacker.id = 'attacker';
      attacker.movementPointsLeft = 2;
      state.units = { [attacker.id]: attacker };
      owned(state.civilizations, 'player').units = [attacker.id];
      owned(state.civilizations, 'ai-1').units = [];
      ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['ai-1'];
      ownedDiplomacy(owned(state.civilizations, 'ai-1')).atWarWith = ['player'];
      fixtureValue(owned(state, 'map').tiles['0,0']).terrain = 'grassland';
      fixtureValue(owned(state, 'map').tiles['1,0']).terrain = 'grassland';
      return state;
    }

    it('captures a weakly-defended (low population, unwalled) city reliably, like today', () => {
      const state = makeUndefendedWalledCityState({ population: 1, buildings: [], attackerType: 'tank' });

      const result = beginMajorCityAssault(state, 'attacker', 'athens', { actor: 'player', civId: 'player' });

      expect(result.ok).toBe(true);
    });

    it('repels a hopelessly outmatched attacker against a strongly walled, populous city', () => {
      const state = makeUndefendedWalledCityState({ population: 30, buildings: ['walls', 'star_fort'] });

      const result = beginMajorCityAssault(state, 'attacker', 'athens', { actor: 'player', civId: 'player' });

      expect(result).toMatchObject({ ok: false, reason: 'repelled-by-city-defense' });
    });

    it('on repel, the attacker stays in place, takes counter-fire damage, and the action is consumed', () => {
      const state = makeUndefendedWalledCityState({ population: 30, buildings: ['walls', 'star_fort'] });
      const before = state.units.attacker!.health;

      const result = beginMajorCityAssault(state, 'attacker', 'athens', { actor: 'player', civId: 'player' });

      expect(result.ok).toBe(false);
      expect(result.state.units.attacker!.position).toEqual({ q: 0, r: 0 });
      expect(result.state.units.attacker!.health).toBeLessThan(before);
      expect(result.state.units.attacker!.hasActed).toBe(true);
      expect(result.state.units.attacker!.movementPointsLeft).toBe(0);
      expect(result.state.cities.athens?.owner).toBe(state.cities.athens!.owner); // still owned by defender
    });

    it('a gene-therapy-ready attacker survives lethal wall counter-fire at 1 HP and spends the charge', () => {
      const state = makeUndefendedWalledCityState({ population: 30, buildings: ['walls', 'star_fort'] });
      state.units.attacker = { ...state.units.attacker!, health: 1, geneTherapyReady: true };
      const withoutCharge = makeUndefendedWalledCityState({ population: 30, buildings: ['walls', 'star_fort'] });
      withoutCharge.units.attacker = { ...withoutCharge.units.attacker!, health: 1 };

      const result = beginMajorCityAssault(state, 'attacker', 'athens', { actor: 'player', civId: 'player' });
      const control = beginMajorCityAssault(withoutCharge, 'attacker', 'athens', { actor: 'player', civId: 'player' });

      expect(control.state.units.attacker).toBeUndefined();
      expect(result.state.units.attacker).toMatchObject({ health: 1, geneTherapyReady: false });
    });

    it('on a successful assault against walls, the attacker still takes counter-fire damage', () => {
      const state = makeUndefendedWalledCityState({ population: 1, buildings: ['walls'], attackerType: 'tank' });
      const before = state.units.attacker!.health;

      const result = beginMajorCityAssault(state, 'attacker', 'athens', { actor: 'player', civId: 'player' });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.state.units.attacker!.health).toBeLessThan(before);
    });

    it('#544 MR3: awards the defending civ Great General progress when an assault is repelled', () => {
      const state = makeUndefendedWalledCityState({ population: 30, buildings: ['walls', 'star_fort'] });

      const result = beginMajorCityAssault(state, 'attacker', 'athens', { actor: 'player', civId: 'player' });

      expect(result.ok).toBe(false);
      expect(fixtureValue(result.state.civilizations['ai-1']).generalProgress).toEqual({ points: 25, generalsEarned: 0 });
    });

    it('#544 MR3: does NOT award the attacking civ Great General progress on a repelled assault', () => {
      const state = makeUndefendedWalledCityState({ population: 30, buildings: ['walls', 'star_fort'] });

      const result = beginMajorCityAssault(state, 'attacker', 'athens', { actor: 'player', civId: 'player' });

      expect(result.ok).toBe(false);
      expect(fixtureValue(result.state.civilizations.player).generalProgress).toBeUndefined();
    });

    it('#544 MR3: does NOT award defense progress when the assault SUCCEEDS', () => {
      const state = makeUndefendedWalledCityState({ population: 1, buildings: [], attackerType: 'tank' });

      const result = beginMajorCityAssault(state, 'attacker', 'athens', { actor: 'player', civId: 'player' });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(fixtureValue(result.state.civilizations['ai-1']).generalProgress).toBeUndefined();
    });

    describe('#2341 a failed assault on an unwalled city costs health', () => {
      const assault = (state: GameState) =>
        beginMajorCityAssault(state, 'attacker', 'athens', { actor: 'player', civId: 'player' });

      it('costs HP on repel, and reports how much', () => {
        const state = makeUndefendedWalledCityState({ population: 30, buildings: [] });

        const result = assault(state);

        expect(result).toMatchObject({ ok: false, reason: 'repelled-by-city-defense' });
        if (result.ok) return;
        const lost = state.units.attacker!.health - result.state.units.attacker!.health;
        expect(lost).toBeGreaterThan(0);
        expect(result.attackerHpLost).toBe(lost);
      });

      it('never kills the attacker, even one at 1 HP', () => {
        const state = makeUndefendedWalledCityState({ population: 30, buildings: [] });
        state.units.attacker = { ...state.units.attacker!, health: 1 };

        const result = assault(state);

        expect(result.ok).toBe(false);
        expect(result.state.units.attacker!.health).toBe(1);
      });

      it('costs nothing when the assault succeeds', () => {
        const state = makeUndefendedWalledCityState({ population: 1, buildings: [], attackerType: 'tank' });
        const before = state.units.attacker!.health;

        const result = assault(state);

        expect(result.ok).toBe(true);
        expect(result.state.units.attacker!.health).toBe(before);
      });

      it('charges a walled city return fire exactly once', () => {
        const state = makeUndefendedWalledCityState({ population: 30, buildings: ['walls'] });
        const attacker = state.units.attacker!;
        const city = fixtureValue(state.cities.athens);
        const seed = Math.floor(createSimulationRng(state, { domain: 'city-assault-counter-fire', actorId: 'attacker', targetId: 'athens' })() * 2147483647);
        const strengths = calculateCityAssaultStrengths(attacker, city, [], state.map, { defenderBonus: getCityOwnerBonus(state, city) });
        const returnFire = getCityCounterFireDamage(city, fixtureValue(state.civilizations['ai-1']), 'land', strengths.attackerStrength, false, seed);

        const result = assault(state);

        expect(result.ok).toBe(false);
        expect(attacker.health - result.state.units.attacker!.health).toBe(returnFire);
      });

      it('treats walls breached for this civ like an unwalled city', () => {
        const state = makeUndefendedWalledCityState({ population: 30, buildings: ['walls', 'star_fort'] });
        state.cities.athens = { ...fixtureValue(state.cities.athens), breach: { byCivId: 'player', generalDefinitionId: 'siegemaster', expiresTurn: state.turn + 1 } };

        const result = assault(state);

        expect(result.ok).toBe(false);
        expect(result.state.units.attacker!.health).toBeLessThan(state.units.attacker!.health);
      });

      it('lands inside the previewed range across 200 seeds, for the AI as for the player', () => {
        let failures = 0;
        // One world, many turns: the seed depends on the turn, and neither call mutates its input.
        const base = makeUndefendedWalledCityState({ population: 30, buildings: [] });
        for (let turn = 1; turn <= 200; turn++) {
          const state = { ...base, turn };
          const city = fixtureValue(state.cities.athens);
          const preview = resolveCityInteraction(state, state.units.attacker!, city).available
            .find(action => action.kind === 'capture');
          expect(preview?.kind).toBe('capture');
          if (preview?.kind !== 'capture') return;
          const range = fixtureValue(preview.failureHpLoss);

          const result = beginMajorCityAssault(state, 'attacker', 'athens', { actor: 'ai', civId: 'player' });
          if (result.ok) continue;
          failures++;
          const lost = state.units.attacker!.health - result.state.units.attacker!.health;
          expect(lost).toBeGreaterThanOrEqual(range.min);
          expect(lost).toBeLessThanOrEqual(range.max);
        }
        expect(failures).toBeGreaterThan(100);
      });

      it('previews no extra risk against intact walls', () => {
        const state = makeUndefendedWalledCityState({ population: 4, buildings: ['walls'] });
        const preview = resolveCityInteraction(state, state.units.attacker!, fixtureValue(state.cities.athens)).available
          .find(action => action.kind === 'capture');

        expect(preview?.kind === 'capture' && preview.failureHpLoss).toBeUndefined();
      });
    });

    it('never double-punishes the post-garrison-defeat advance (the double-punishment fix)', () => {
      // Reuses the existing "defeated the final defender, then advances" fixture pattern.
      const state = makeMajorAssaultState();
      const defender = createUnit('warrior', 'ai-1', { q: 1, r: 0 }, state.idCounters);
      defender.id = 'city-defender';
      defender.health = 1;
      state.units[defender.id] = defender;
      owned(state.civilizations, 'ai-1').units.push(defender.id);
      // Make the city extremely strong so, if the double-punishment bug existed, this
      // attacker would be repelled by the SECOND (buggy) intrinsic-strength check.
      state.cities.athens = { ...fixtureValue(state.cities.athens), population: 50, buildings: ['walls', 'star_fort'] };
      const combat = resolveCombat(state.units.attacker!, defender, state.map, 42, undefined, state.era);
      const afterCombat = applyCombatOutcomeToState(state, combat, 42).state;

      const result = beginMajorCityAssault(afterCombat, 'attacker', 'athens', {
        actor: 'ai',
        civId: 'player',
        precedingCombat: combat,
      });

      expect(result.ok).toBe(true); // proves no second intrinsic-strength check fired
      if (!result.ok) return;
      expect(result.state.units.attacker!.position).toEqual({ q: 1, r: 0 });
    });

    it('the AI-actor capture path uses the identical resolution as the player path (#522)', () => {
      const playerState = makeUndefendedWalledCityState({ population: 30, buildings: ['walls', 'star_fort'] });
      const aiState = structuredClone(playerState);

      const playerResult = beginMajorCityAssault(playerState, 'attacker', 'athens', { actor: 'player', civId: 'player' });
      const aiResult = beginMajorCityAssault(aiState, 'attacker', 'athens', { actor: 'ai', civId: 'player' });

      // Same state, same seed inputs (turn/attackerId/cityId) -> identical outcome,
      // regardless of the 'actor' field, which is purely for event/bookkeeping purposes.
      expect(playerResult.ok).toBe(aiResult.ok);
    });

    describe('#544 MR4 — no chained city captures in one turn', () => {
      it('a unit that already captured a city this turn cannot begin a second assault', () => {
        const state = makeUndefendedWalledCityState({ population: 1, buildings: [], attackerType: 'tank' });
        state.units.attacker = { ...state.units.attacker!, hasCapturedCityThisTurn: true };

        const result = beginMajorCityAssault(state, 'attacker', 'athens', { actor: 'player', civId: 'player' });

        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.reason).toBe('already-captured-city-this-turn');
      });

      it('sets hasCapturedCityThisTurn on the attacker after a successful undefended-city occupation', () => {
        const state = makeUndefendedWalledCityState({ population: 1, buildings: [], attackerType: 'tank' });

        const result = beginMajorCityAssault(state, 'attacker', 'athens', { actor: 'player', civId: 'player' });

        expect(result.ok).toBe(true);
        if (result.ok) expect(result.state.units.attacker!.hasCapturedCityThisTurn).toBe(true);
      });

      it('sets hasCapturedCityThisTurn on the attacker after a post-combat advance into a cleared city', () => {
        const state = makeMajorAssaultState();
        const defender = createUnit('warrior', 'ai-1', { q: 1, r: 0 }, state.idCounters);
        defender.id = 'city-defender';
        defender.health = 1;
        state.units[defender.id] = defender;
        owned(state.civilizations, 'ai-1').units.push(defender.id);
        const combat = resolveCombat(state.units.attacker!, defender, state.map, 42, undefined, state.era);
        const afterCombat = applyCombatOutcomeToState(state, combat, 42).state;
        expect(combat.attackerSurvived).toBe(true);
        expect(combat.defenderSurvived).toBe(false); // sanity: precondition for advancing into the city

        const result = beginMajorCityAssault(afterCombat, 'attacker', 'athens', {
          actor: 'player',
          civId: 'player',
          precedingCombat: combat,
        });

        expect(result.ok).toBe(true);
        if (result.ok) expect(result.state.units.attacker!.hasCapturedCityThisTurn).toBe(true);
      });
    });
  });
});

describe('#887 MR1 — recordCityCaptureCareerEvents (city-captured attribution)', () => {
  const activeHold = (generalDefinitionId?: string) => ({
    formationId: 'f1', defenseBonusMultiplier: 1.15, expiresTurn: 5, generalDefinitionId,
  });
  const historyEntry = (unitId: string, generalDefinitionId: string) => ({
    unitId, generalDefinitionId, spawnedTurn: 1, careerEvents: [] as GeneralCareerEvent[],
  });
  const eventsFor = (s: GameState, civId: string, defId: string): readonly GeneralCareerEvent[] =>
    fixtureValue(s.civilizations[civId]).generalHistory?.find(e => e.generalDefinitionId === defId)?.careerEvents ?? [];

  const baseState = (): WorkingState => ({
    turn: 5,
    units: {
      captor: { id: 'captor', owner: 'player', type: 'swordsman', position: { q: 1, r: 0 } },
    },
    cities: {},
    civilizations: {
      player: { id: 'player', generalHistory: [historyEntry('g-p', 'gen_sun_tzu')] },
      'ai-1': { id: 'ai-1', generalHistory: [historyEntry('g-a', 'gen_ramesses')] },
    },
  } as unknown as WorkingState);

  it('credits a General whose same-turn Seize grant is on the capturing unit', () => {
    const state = baseState();
    state.units.captor = { ...fixtureValue(state.units.captor), seizeGrantedBy: { generalDefinitionId: 'gen_sun_tzu', turn: 5 } };

    const out = recordCityCaptureCareerEvents(state, 'athens', 'Athens', 'player', 'captor');

    expect(eventsFor(out, 'player', 'gen_sun_tzu')).toEqual([
      { type: 'city-captured', turn: 5, cityId: 'athens', cityName: 'Athens' },
    ]);
  });

  it('credits a General whose active Last Stand hold is on the capturing unit', () => {
    const state = baseState();
    state.units.captor = { ...fixtureValue(state.units.captor), lastStandHold: activeHold('gen_sun_tzu') };

    const out = recordCityCaptureCareerEvents(state, 'athens', 'Athens', 'player', 'captor');

    expect(eventsFor(out, 'player', 'gen_sun_tzu')).toEqual([
      { type: 'city-captured', turn: 5, cityId: 'athens', cityName: 'Athens' },
    ]);
  });

  it('records one event, not two, for a General who both held and Seize-granted the capturing unit', () => {
    const state = baseState();
    state.units.captor = {
      ...fixtureValue(state.units.captor),
      lastStandHold: activeHold('gen_sun_tzu'),
      seizeGrantedBy: { generalDefinitionId: 'gen_sun_tzu', turn: 5 },
    };
    const preceding: CombatResult = {
      attackerId: 'captor', defenderId: 'garrison', attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false, attackerStrength: 30, defenderStrength: 10,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const out = recordCityCaptureCareerEvents(state, 'athens', 'Athens', 'player', 'captor', preceding);

    expect(eventsFor(out, 'player', 'gen_sun_tzu').filter(e => e.type === 'city-captured')).toHaveLength(1);
  });

  it('does not credit an uninvolved General of the capturing civ', () => {
    const state = baseState();
    // captor carries no hold and no seize marker at all

    const out = recordCityCaptureCareerEvents(state, 'athens', 'Athens', 'player', 'captor');

    expect(eventsFor(out, 'player', 'gen_sun_tzu')).toEqual([]);
    expect(out).toBe(state);
  });

  it('records the historical city name even for a razed city already gone from state.cities', () => {
    const state = baseState();
    state.units.captor = { ...fixtureValue(state.units.captor), seizeGrantedBy: { generalDefinitionId: 'gen_sun_tzu', turn: 5 } };
    // state.cities has no 'carthage' entry — the caller passes the pre-raze name

    const out = recordCityCaptureCareerEvents(state, 'carthage', 'Carthage', 'player', 'captor');

    expect(eventsFor(out, 'player', 'gen_sun_tzu')).toEqual([
      { type: 'city-captured', turn: 5, cityId: 'carthage', cityName: 'Carthage' },
    ]);
  });

  it('is actor-agnostic — an AI capture credits the AI civ General identically', () => {
    const state = baseState();
    state.units.captor = {
      ...fixtureValue(state.units.captor), owner: 'ai-1',
      lastStandHold: activeHold('gen_ramesses'),
    };

    const out = recordCityCaptureCareerEvents(state, 'athens', 'Athens', 'ai-1', 'captor');

    expect(eventsFor(out, 'ai-1', 'gen_ramesses')).toEqual([
      { type: 'city-captured', turn: 5, cityId: 'athens', cityName: 'Athens' },
    ]);
    expect(eventsFor(out, 'player', 'gen_sun_tzu')).toEqual([]);
  });

  it('does not credit a marker from a prior turn or an expired hold', () => {
    const state = baseState();
    state.units.captor = {
      ...fixtureValue(state.units.captor),
      seizeGrantedBy: { generalDefinitionId: 'gen_sun_tzu', turn: 4 },
      lastStandHold: { formationId: 'f1', defenseBonusMultiplier: 1.15, expiresTurn: 4, generalDefinitionId: 'gen_sun_tzu' },
    };

    const out = recordCityCaptureCareerEvents(state, 'athens', 'Athens', 'player', 'captor');

    expect(eventsFor(out, 'player', 'gen_sun_tzu')).toEqual([]);
  });

  it('no-ops without throwing when the crediting civ has no matching generalHistory entry', () => {
    const state = baseState();
    owned(state.civilizations, 'player').generalHistory = [];
    state.units.captor = { ...fixtureValue(state.units.captor), seizeGrantedBy: { generalDefinitionId: 'gen_sun_tzu', turn: 5 } };

    expect(recordCityCaptureCareerEvents(state, 'athens', 'Athens', 'player', 'captor')).toEqual(state);
  });
});

describe('a wonder follows its city (#1755 W1)', () => {
  function worldWithWonderCity() {
    const state = createNewGame({ civType: 'rome', seed: 'wonder-follows-city', mapSize: 'small', opponentCount: 1, gameTitle: 't' });
    const anchor = state.units[fixtureValue(fixtureValue(state.civilizations['ai-1']).units[0])];
    const city = foundCity('ai-1', fixtureValue(anchor).position, state.map, state.idCounters);
    state.cities[city.id] = city;
    owned(state.civilizations, 'ai-1').cities.push(city.id);
    for (const coord of city.ownedTiles) fixtureValue(owned(state, 'map').tiles[hexKey(coord)]).owner = 'ai-1';
    state.completedLegendaryWonders = { 'great-pyramid': { ownerId: 'ai-1', cityId: city.id, turnCompleted: 5 } };
    state.legendaryWonderProjects = {
      ['great-pyramid:ai-1:' + city.id]: {
        id: 'great-pyramid:ai-1:' + city.id, wonderId: 'great-pyramid', ownerId: 'ai-1', cityId: city.id, phase: 'completed',
      } as unknown as NonNullable<GameState['legendaryWonderProjects']>[string],
    };
    return { state, cityId: city.id };
  }

  it('moves the completed record and the hosted project, and never deletes the record', () => {
    const { state, cityId } = worldWithWonderCity();
    const moved = transferLegendaryWondersForCity(state, cityId, 'player');
    expect(moved.completedLegendaryWonders?.['great-pyramid']).toMatchObject({ ownerId: 'player', cityId, turnCompleted: 5 });
    expect(Object.keys(moved.legendaryWonderProjects ?? {})).toEqual(['great-pyramid:player:' + cityId]);
    // A city that hosts nothing changes nothing, and the input is untouched.
    expect(transferLegendaryWondersForCity(state, 'some-other-city', 'player')).toBe(state);
    expect(fixtureValue(state.completedLegendaryWonders?.['great-pyramid']).ownerId).toBe('ai-1');
  });

  it('capture hands the wonder\'s empire and city bonuses to the captor', () => {
    const { state, cityId } = worldWithWonderCity();
    expect(getLegendaryWonderCivYieldBonus(state, 'ai-1')).toMatchObject({ production: 1 });

    const captured = resolveMajorCityCapture(state, cityId, 'player', 'occupy', 10).state;

    expect(fixtureValue(captured.cities[cityId]).owner).toBe('player');
    expect(getLegendaryWonderCivYieldBonus(captured, 'player')).toMatchObject({ production: 1 });
    expect(getLegendaryWonderCivYieldBonus(captured, 'ai-1').production ?? 0).toBe(0);
    expect(getLegendaryWonderCityYieldBonus(captured, 'player', cityId)).toMatchObject({ production: 2 });
  });

  it('razing the city destroys the wonder: its former owner stops drawing the bonus and it can be rebuilt', () => {
    const { state, cityId } = worldWithWonderCity();
    expect(state.completedLegendaryWonders?.['great-pyramid']?.cityId).toBe(cityId);

    const razed = resolveMajorCityCapture(state, cityId, 'player', 'raze', 10).state;

    expect(razed.cities[cityId]).toBeUndefined();
    expect(razed.completedLegendaryWonders?.['great-pyramid']).toBeUndefined();
    expect(getLegendaryWonderCivYieldBonus(razed, 'ai-1').production ?? 0).toBe(0);
    // A wonder is available to build exactly when no completed record exists for it.
  });

  it('the lower-level transfers (loyalty flip, incitement, cession) move it too', () => {
    const { state, cityId } = worldWithWonderCity();
    const transferred = transferCapturedCityOwnership(state, cityId, 'player', 12);
    expect(fixtureValue(transferred.completedLegendaryWonders?.['great-pyramid']).ownerId).toBe('player');
  });
});

describe('a spy never stays infiltrated in a city its own civ takes (#1934)', () => {
  // lh-explorer-small: ai-2's spy sat stationed in Antium when ai-2 took it, and stayed "infiltrated in its own city"
  // until ai-2's next espionage turn, so the round broke espionage-spy-integrity.
  function captureWorldWithCaptorSpy(): GameState {
    const state = createNewGame(undefined, 'spy-in-captured-city', 'small');
    owned(state.civilizations, 'player').cities = [];
    owned(state.civilizations, 'ai-1').cities = ['athens'];
    state.cities = {
      athens: {
        ...foundCity('ai-1', { q: 1, r: 0 }, state.map, mkC()),
        id: 'athens', name: 'Athens', owner: 'ai-1', position: { q: 1, r: 0 }, population: 2, buildings: [],
        ownedTiles: [{ q: 1, r: 0 }],
      },
    };
    fixtureValue(owned(state, 'map').tiles[hexKey({ q: 1, r: 0 })]).owner = 'ai-1';
    const { state: esp, spy } = createSpyFromUnit(fixtureValue(state.espionage!.player), 'spy-1', 'player', 'spy_scout', 'seed');
    state.espionage!.player = {
      ...esp,
      spies: {
        [spy.id]: {
          ...spy, status: 'on_mission', targetCivId: 'ai-1', targetCityId: 'athens', infiltrationCityId: 'athens',
          position: { q: 1, r: 0 },
          currentMission: { type: 'monitor_troops', turnsRemaining: 1, turnsTotal: 2, targetCivId: 'ai-1', targetCityId: 'athens' },
        },
      },
    };
    assertEspionageSpyIntegrity(state);
    return state;
  }

  it('transferCapturedCityOwnership withdraws the captor\'s spy from the city it took', () => {
    const next = transferCapturedCityOwnership(captureWorldWithCaptorSpy(), 'athens', 'player', 10);
    expect(fixtureValue(next.cities.athens).owner).toBe('player');
    expect(fixtureValue(next.espionage!.player).spies['spy-1']).toMatchObject({
      status: 'cooldown', infiltrationCityId: null, targetCivId: null, currentMission: null,
    });
    assertEspionageSpyIntegrity(next);
  });

  it('an occupying capture withdraws the captor\'s spy too', () => {
    const next = resolveMajorCityCapture(captureWorldWithCaptorSpy(), 'athens', 'player', 'occupy', 10).state;
    expect(fixtureValue(next.cities.athens).owner).toBe('player');
    expect(fixtureValue(fixtureValue(next.espionage!.player).spies['spy-1']).status).toBe('cooldown');
    assertEspionageSpyIntegrity(next);
  });
});
