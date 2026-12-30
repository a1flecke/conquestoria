import { fixtureValue } from '../helpers/fixture-value';
import { describe, it, expect } from 'vitest';
import { applyGeneTherapyRecharge } from '@/domain/logistics/gene-therapy.queries';
import { isGeneTherapyEligibleUnitType } from '@/domain/roster';
import { applyResearchCompletionConsequences, chargeUnitsOnGeneTherapyResearch } from '@/domain/cities/tech-completion.commands';
import { TRAINABLE_UNITS } from '@/domain/production/trainable-units.catalog';
import { UNIT_DEFINITIONS } from '@/domain/roster/unit-definitions.catalog';
import { EventBus, published } from '@/kernel/event-bus';
import type { GameState, Unit } from '@/core/types';

function makeUnit(overrides: Partial<Unit> & { id: string; type: Unit['type']; owner: string }): Unit {
  return {
    position: { q: 0, r: 0 },
    health: 100,
    movementPointsLeft: 2,
    hasMoved: false,
    hasActed: false,
    experience: 0,
    isResting: false,
    ...overrides,
  } as Unit;
}

function makeState(units: Record<string, Unit>, civUnitIds: string[]): GameState {
  return {
    turn: 5, era: 12, currentPlayer: 'p1',
    units,
    cities: {
      'city-p1': {
        id: 'city-p1', owner: 'p1', position: { q: 0, r: 0 },
        buildings: [],
      },
    },
    civilizations: {
      p1: {
        id: 'p1', name: 'Alpha', color: '#fff', isHuman: true, civType: 'generic',
        units: civUnitIds, cities: ['city-p1'], gold: 0,
        techState: { completed: [], currentResearch: null, researchQueue: [], researchProgress: 0, trackPriorities: {} } as any,
      },
    },
    map: {
      tiles: {
        '0,0': { terrain: 'plains', owner: 'p1' },
      },
      width: 10, height: 10, wrapsHorizontally: false,
    },
  } as unknown as GameState;
}

describe('isGeneTherapyEligibleUnitType — the one definition of "gene therapy applies to this unit"', () => {
  // Catalog-derived, never a hand-kept roster: every trainable strength-0 unit is excluded,
  // every trainable combat unit is included. The research charger, production completion
  // and any future writer must all consume this predicate, so a new unit type cannot be
  // silently armed on one path and not the other.
  const strengthZeroTrainable = TRAINABLE_UNITS
    .map(entry => entry.type)
    .filter(type => (UNIT_DEFINITIONS[type]?.strength ?? 0) <= 0);
  const combatTrainable = TRAINABLE_UNITS
    .map(entry => entry.type)
    .filter(type => (UNIT_DEFINITIONS[type]?.strength ?? 0) > 0);

  it('excludes every trainable strength-0 unit (the advertised "Gene Therapy does not apply" set)', () => {
    expect(strengthZeroTrainable.length).toBeGreaterThan(3);
    for (const type of strengthZeroTrainable) {
      expect(isGeneTherapyEligibleUnitType(type), `${type} is not a gene therapy unit`).toBe(false);
    }
  });

  it('includes every trainable combat unit', () => {
    expect(combatTrainable.length).toBeGreaterThan(10);
    for (const type of combatTrainable) {
      expect(isGeneTherapyEligibleUnitType(type), `${type} is a gene therapy unit`).toBe(true);
    }
  });
});

describe('chargeUnitsOnGeneTherapyResearch', () => {
  it('sets geneTherapyReady:true on every combat unit (strength > 0) owned by the civ', () => {
    const state = makeState(
      {
        warrior1: makeUnit({ id: 'warrior1', type: 'warrior', owner: 'p1' }),
      },
      ['warrior1'],
    );

    const result = chargeUnitsOnGeneTherapyResearch(state, 'p1');

    expect(fixtureValue(result.units.warrior1).geneTherapyReady).toBe(true);
  });

  it('skips strength-0 civilian units (settler, cyber_unit) — leaves geneTherapyReady undefined', () => {
    const state = makeState(
      {
        settler1: makeUnit({ id: 'settler1', type: 'settler', owner: 'p1' }),
        cyber1: makeUnit({ id: 'cyber1', type: 'cyber_unit', owner: 'p1' }),
      },
      ['settler1', 'cyber1'],
    );

    const result = chargeUnitsOnGeneTherapyResearch(state, 'p1');

    expect(fixtureValue(result.units.settler1).geneTherapyReady).toBeUndefined();
    expect(fixtureValue(result.units.cyber1).geneTherapyReady).toBeUndefined();
  });

  it('does not charge units owned by other civs', () => {
    const state = makeState(
      {
        enemyWarrior: makeUnit({ id: 'enemyWarrior', type: 'warrior', owner: 'p2' }),
      },
      [],
    );

    const result = chargeUnitsOnGeneTherapyResearch(state, 'p1');

    expect(fixtureValue(result.units.enemyWarrior).geneTherapyReady).toBeUndefined();
  });

  it('does not mutate the input state', () => {
    const state = makeState(
      { warrior1: makeUnit({ id: 'warrior1', type: 'warrior', owner: 'p1' }) },
      ['warrior1'],
    );
    const before = structuredClone(state);

    chargeUnitsOnGeneTherapyResearch(state, 'p1');

    expect(state).toEqual(before);
  });
});

describe('applyResearchCompletionConsequences', () => {
  it('applies Gene Therapy readiness when research completes outside the normal turn flow', () => {
    const state = makeState(
      { warrior1: makeUnit({ id: 'warrior1', type: 'warrior', owner: 'p1' }) },
      ['warrior1'],
    );

    const result = published(new EventBus(), applyResearchCompletionConsequences(state, 'p1', 'gene-therapy'));

    expect(fixtureValue(result.units.warrior1).geneTherapyReady).toBe(true);
  });
});

describe('applyGeneTherapyRecharge', () => {
  it('recharges an idle unit at geneTherapyReady:false resting in a friendly city', () => {
    const state = makeState(
      { warrior1: makeUnit({ id: 'warrior1', type: 'warrior', owner: 'p1', geneTherapyReady: false }) },
      ['warrior1'],
    );

    const result = applyGeneTherapyRecharge(state, 'p1');

    expect(fixtureValue(result.units.warrior1).geneTherapyReady).toBe(true);
  });

  it('does not recharge a unit that moved this turn', () => {
    const state = makeState(
      { warrior1: makeUnit({ id: 'warrior1', type: 'warrior', owner: 'p1', geneTherapyReady: false, hasMoved: true }) },
      ['warrior1'],
    );

    const result = applyGeneTherapyRecharge(state, 'p1');

    expect(fixtureValue(result.units.warrior1).geneTherapyReady).toBe(false);
  });

  it('does not recharge a unit outside a friendly city', () => {
    const state = makeState(
      { warrior1: makeUnit({ id: 'warrior1', type: 'warrior', owner: 'p1', geneTherapyReady: false, position: { q: 9, r: 9 } }) },
      ['warrior1'],
    );

    const result = applyGeneTherapyRecharge(state, 'p1');

    expect(fixtureValue(result.units.warrior1).geneTherapyReady).toBe(false);
  });

  it('does not re-arm a strength-0 civilian carrying a stale false flag (the pre-fix save shape)', () => {
    const state = makeState(
      { settler1: makeUnit({ id: 'settler1', type: 'settler', owner: 'p1', geneTherapyReady: false }) },
      ['settler1'],
    );

    const result = applyGeneTherapyRecharge(state, 'p1');

    expect(fixtureValue(result.units.settler1).geneTherapyReady, 'a civilian never re-arms, whatever a buggy writer left behind').toBe(false);
  });

  it('does not affect a unit with geneTherapyReady:undefined', () => {
    const state = makeState(
      { warrior1: makeUnit({ id: 'warrior1', type: 'warrior', owner: 'p1' }) },
      ['warrior1'],
    );

    const result = applyGeneTherapyRecharge(state, 'p1');

    expect(fixtureValue(result.units.warrior1).geneTherapyReady).toBeUndefined();
  });

  it('does not mutate the input state', () => {
    const state = makeState(
      { warrior1: makeUnit({ id: 'warrior1', type: 'warrior', owner: 'p1', geneTherapyReady: false }) },
      ['warrior1'],
    );
    const before = structuredClone(state);

    applyGeneTherapyRecharge(state, 'p1');

    expect(state).toEqual(before);
  });

  it('only considers units in the optional unitIds allowlist — excludes units freshly trained this same turn', () => {
    // warrior1 pre-existed the turn (in allowlist); warrior2 was just trained this turn
    // (present in civ.units / state.units but NOT in the pre-turn allowlist) and must not be swept up.
    const state = makeState(
      {
        warrior1: makeUnit({ id: 'warrior1', type: 'warrior', owner: 'p1', geneTherapyReady: false }),
        warrior2: makeUnit({ id: 'warrior2', type: 'warrior', owner: 'p1', geneTherapyReady: false }),
      },
      ['warrior1', 'warrior2'],
    );

    const result = applyGeneTherapyRecharge(state, 'p1', ['warrior1']);

    expect(fixtureValue(result.units.warrior1).geneTherapyReady).toBe(true);
    expect(fixtureValue(result.units.warrior2).geneTherapyReady).toBe(false);
  });

  it('does not recharge an embarked unit aboard a transport in a friendly city', () => {
    const state = makeState(
      {
        cargo1: makeUnit({ id: 'cargo1', type: 'warrior', owner: 'p1', geneTherapyReady: false, transportId: 'ship-1' }),
      },
      ['cargo1'],
    );

    const result = applyGeneTherapyRecharge(state, 'p1');

    expect(fixtureValue(result.units.cargo1).geneTherapyReady).toBe(false);
  });

  it('ignores eliminated civilizations and stale foreign-owned units or cities', () => {
    const state = makeState(
      {
        own: makeUnit({ id: 'own', type: 'warrior', owner: 'p1', geneTherapyReady: false }),
        foreign: makeUnit({ id: 'foreign', type: 'warrior', owner: 'p2', geneTherapyReady: false }),
      },
      ['own', 'foreign'],
    );
    const eliminated: GameState = {
      ...state,
      civilizations: {
        ...state.civilizations,
        p1: { ...fixtureValue(state.civilizations.p1), isEliminated: true },
      },
    };
    expect(chargeUnitsOnGeneTherapyResearch(eliminated, 'p1')).toBe(eliminated);
    expect(applyGeneTherapyRecharge(eliminated, 'p1')).toBe(eliminated);

    const charged = chargeUnitsOnGeneTherapyResearch(state, 'p1');
    expect(fixtureValue(charged.units.own).geneTherapyReady).toBe(true);
    expect(fixtureValue(charged.units.foreign).geneTherapyReady).toBe(false);

    const recharged = applyGeneTherapyRecharge(state, 'p1');
    expect(fixtureValue(recharged.units.own).geneTherapyReady).toBe(true);
    expect(fixtureValue(recharged.units.foreign).geneTherapyReady).toBe(false);
  });

  it('applyResearchCompletionConsequences and applyResearchGain are no-ops for eliminated civilizations', async () => {
    const { applyResearchGain } = await import('@/domain/cities/tech-completion.commands');
    const state = makeState(
      { warrior1: makeUnit({ id: 'warrior1', type: 'warrior', owner: 'p1' }) },
      ['warrior1'],
    );
    const eliminated: GameState = {
      ...state,
      civilizations: {
        ...state.civilizations,
        p1: {
          ...fixtureValue(state.civilizations.p1),
          isEliminated: true,
          techState: { ...fixtureValue(state.civilizations.p1).techState, currentResearch: 'gathering', researchProgress: 0 },
        },
      },
    };
    const bus = new EventBus();
    const emitted: string[] = [];
    bus.on('tech:completed', ({ techId }) => emitted.push(techId));
    expect(published(bus, applyResearchCompletionConsequences(eliminated, 'p1', 'gene-therapy'))).toBe(eliminated);
    expect(published(bus, applyResearchGain(eliminated, 'p1', 100))).toBe(eliminated);
    expect(emitted).toEqual([]);

    expect(published(bus, applyResearchGain(state, 'p1', 0))).toBe(state);
    expect(published(bus, applyResearchGain(state, 'p1', -25))).toBe(state);
    expect(published(bus, applyResearchGain(state, 'p1', Number.NaN))).toBe(state);
    expect(published(bus, applyResearchGain(state, 'p1', Number.POSITIVE_INFINITY))).toBe(state);
  });

  it('does not save strength-0 civilians with stale geneTherapyReady and skips dead units on charge/recharge', async () => {
    const { surviveLethalHitWithGeneTherapy } = await import('@/domain/logistics/gene-therapy.queries');
    const armedSettler = makeUnit({ id: 'settler1', type: 'settler', owner: 'p1', geneTherapyReady: true });
    expect(surviveLethalHitWithGeneTherapy(armedSettler)).toBeNull();

    const state = makeState(
      {
        dead1: makeUnit({ id: 'dead1', type: 'warrior', owner: 'p1', health: 0 }),
        dead2: makeUnit({ id: 'dead2', type: 'warrior', owner: 'p1', health: 0, geneTherapyReady: false }),
        nan1: makeUnit({ id: 'nan1', type: 'warrior', owner: 'p1', health: Number.NaN }),
        nan2: makeUnit({ id: 'nan2', type: 'warrior', owner: 'p1', health: Number.NaN, geneTherapyReady: false }),
      },
      ['dead1', 'dead2', 'nan1', 'nan2'],
    );
    expect(chargeUnitsOnGeneTherapyResearch(state, 'p1')).toBe(state);
    expect(applyGeneTherapyRecharge(state, 'p1')).toBe(state);
  });
});
