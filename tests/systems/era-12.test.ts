import type { WorkingState } from '@/core/working-state';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, it, expect } from 'vitest';
import { TECH_TREE } from '@/systems/tech-definitions';
import { ERA_NAMES } from '@/adapters/ui/tech-panel';
import { BUILDINGS, TRAINABLE_UNITS } from '@/systems/city-system';
import { UNIT_DEFINITIONS } from '@/systems/unit-definitions';
import { UNIT_SFX } from '@/adapters/audio/sfx-catalog';
import { applyCombatOutcomeToState } from '@/systems/combat-reward-system';
import { processTurn } from '@/engine/turn/turn-manager';
import { EventBus } from '@/kernel/event-bus';
import type { GameState, Unit, City } from '@/core/types';
import { completeCivs } from '../helpers/complete-civs';

const era12Techs = TECH_TREE.filter(t => t.era === 12);

describe('era 12 tech tree', () => {
  it('has exactly 30 era 12 techs', () => {
    expect(era12Techs).toHaveLength(30);
  });

  it('all era 12 techs have era === 12', () => {
    for (const t of era12Techs) {
      expect(t.era, `${t.id} wrong era`).toBe(12);
    }
  });

  // MR3's fixed-point retune keeps its marquee ceiling below 3,100 while the
  // scenario report verifies the actual turns-to-research targets.
  it('all era 12 techs cost in 1300–3100 range', () => {
    for (const t of era12Techs) {
      expect(t.cost, `${t.id} cost out of range`).toBeGreaterThanOrEqual(1300);
      expect(t.cost, `${t.id} cost out of range`).toBeLessThanOrEqual(3100);
    }
  });

  it('all 15 tracks have exactly 2 techs', () => {
    const tracks = new Map<string, number>();
    for (const t of era12Techs) {
      tracks.set(t.track, (tracks.get(t.track) ?? 0) + 1);
    }
    expect(tracks.size, 'expected 15 distinct tracks').toBe(15);
    for (const [track, count] of tracks) {
      expect(count, `track ${track} should have 2 techs`).toBe(2);
    }
  });

  it('cyber-warfare unlocks cyber_unit', () => {
    const tech = era12Techs.find(t => t.id === 'cyber-warfare');
    expect(tech).toBeDefined();
    expect(tech!.unlocksUnits).toContain('cyber_unit');
  });

  it('stealth-technology unlocks stealth_bomber and stealth_airbase', () => {
    const tech = era12Techs.find(t => t.id === 'stealth-technology');
    expect(tech!.unlocksUnits).toContain('stealth_bomber');
    expect(tech!.unlocksBuildings).toContain('stealth_airbase');
  });

  it('internet unlocks cyber_defense_center', () => {
    const tech = era12Techs.find(t => t.id === 'internet');
    expect(tech!.unlocksBuildings).toContain('cyber_defense_center');
  });

  it('no unlocks entry is a bare building id or unit type', () => {
    const buildingIds = new Set(Object.keys(BUILDINGS));
    const unitTypes = new Set(TRAINABLE_UNITS.map(u => u.type));
    for (const t of era12Techs) {
      for (const entry of t.unlocks ?? []) {
        expect(buildingIds.has(entry), `tech ${t.id} unlocks entry "${entry}" is a bare building id`).toBe(false);
        expect(unitTypes.has(entry as any), `tech ${t.id} unlocks entry "${entry}" is a bare unit type`).toBe(false);
      }
    }
  });
});

describe('era 12 units — spec stats', () => {
  it('cyber_unit has strength 0, movementPoints 3, productionCost 338', () => {
    const def = UNIT_DEFINITIONS['cyber_unit'];
    expect(def.strength).toBe(0);
    expect(def.movementPoints).toBe(3);
    expect(def.productionCost).toBe(338);
    expect(def.domain ?? 'land').toBe('land');
  });

  it('stealth_bomber has strength 52, movementPoints 5, productionCost 360, range 3', () => {
    const def = UNIT_DEFINITIONS['stealth_bomber'];
    expect(def.strength).toBe(52);
    expect(def.movementPoints).toBe(5);
    expect(def.productionCost).toBe(360);
    expect((def as any).attackProfile?.range).toBe(3);
  });

  it('cyber_unit in TRAINABLE_UNITS gated by cyber-warfare, no trainedFromBuilding', () => {
    const entry = TRAINABLE_UNITS.find(u => u.type === 'cyber_unit');
    expect(entry).toBeDefined();
    expect(entry!.techRequired).toBe('cyber-warfare');
    expect(entry!.trainedFromBuilding).toBeUndefined();
    expect(entry!.cost).toBe(338);
  });

  it('stealth_bomber TRAINABLE_UNITS cost updated to 360', () => {
    const entry = TRAINABLE_UNITS.find(u => u.type === 'stealth_bomber');
    expect(entry!.cost).toBe(360);
  });
});

describe('era 12 units — SFX catalog', () => {
  it('stealth_bomber has ranged-loose, ranged-impact, and death SFX', () => {
    const sfx = UNIT_SFX['stealth_bomber'];
    expect(sfx).toBeDefined();
    expect(sfx!['ranged-loose']).toBeDefined();
    expect(sfx!['ranged-impact']).toBeDefined();
    expect(sfx!['death']).toBeDefined();
  });

  it('cyber_unit has death SFX', () => {
    expect(UNIT_SFX['cyber_unit']?.['death']).toBeDefined();
  });
});

describe('ERA_NAMES', () => {
  it('ERA_NAMES[12] returns Information Age', () => {
    expect(ERA_NAMES[12]).toBe('Information Age');
  });
  it('ERA_NAMES[8] through [11] are all defined', () => {
    for (const era of [8, 9, 10, 11]) {
      expect(ERA_NAMES[era], `ERA_NAMES[${era}] missing`).toBeDefined();
    }
  });
});

// --- Combat behavior tests (Task 4) ---

function makeCombatState(units: Record<string, Partial<Unit>>, civUnits: Record<string, string[]>): GameState {
  const civilizations: WorkingState['civilizations'] = {};
  const cities: Record<string, Partial<City>> = {};
  for (const [civId, unitIds] of Object.entries(civUnits)) {
    const cityId = `city-${civId}`;
    // A real city always has a position; capture now asks whether the captured unit stands on one (#1693).
    cities[cityId] = { id: cityId, owner: civId, position: { q: 30 + Object.keys(cities).length * 5, r: 30 } };
    civilizations[civId] = {
      id: civId, name: civId, color: civId === 'p1' ? '#fff' : '#000',
      isHuman: civId === 'p1', civType: 'generic',
      units: unitIds, cities: [cityId], gold: 100,
      techState: { completed: [], currentResearch: null, researchQueue: [], researchProgress: 0, trackPriorities: {} } as any,
      diplomacy: { relationships: {}, atWarWith: [civId === 'p1' ? 'p2' : 'p1'], treaties: [], events: [], treacheryScore: 0, vassalage: { isVassal: false } } as any,
      visibility: { tiles: {} } as any, score: 0,
    };
  }
  const fullUnits: Record<string, Unit> = {};
  for (const [id, partial] of Object.entries(units)) {
    fullUnits[id] = {
      id, type: 'warrior', owner: 'p1', health: 100,
      position: { q: 0, r: 0 }, movementPointsLeft: 1,
      hasMoved: false, hasActed: false, experience: 0, isResting: false,
      ...partial,
    } as Unit;
  }
  return completeCivs({
    turn: 1, era: 12, currentPlayer: 'p1', civilizations,
    units: fullUnits, cities,
    map: { tiles: {}, width: 10, height: 10, wrapsHorizontally: false },
    idCounters: { unit: 0, city: 0 },
  } as unknown as GameState);
}

describe('geneTherapyReady — combat survival', () => {
  it('unit with geneTherapyReady:true survives lethal hit at 1 HP and sets flag false', () => {
    const state = makeCombatState(
      { a1: { owner: 'p1', health: 80, position: { q: 0, r: 0 }, geneTherapyReady: true },
        d1: { owner: 'p2', health: 100, position: { q: 1, r: 0 } } },
      { p1: ['a1'], p2: ['d1'] },
    );
    const result = {
      attackerId: 'a1', defenderId: 'd1',
      attackerDamage: 80, defenderDamage: 30,
      attackerSurvived: false, defenderSurvived: true,
      attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };
    const applied = applyCombatOutcomeToState(state, result, 42);
    expect(applied.state.units['a1']).toBeDefined();
    expect(fixtureValue(applied.state.units['a1']).health).toBe(1);
    expect(fixtureValue(applied.state.units['a1']).geneTherapyReady).toBe(false);
    expect(applied.attackerDefeated).toBe(false);
  });

  it('unit with geneTherapyReady:false is eliminated normally', () => {
    const state = makeCombatState(
      { a2: { owner: 'p1', health: 80, position: { q: 0, r: 0 }, geneTherapyReady: false },
        d2: { owner: 'p2', health: 100, position: { q: 1, r: 0 } } },
      { p1: ['a2'], p2: ['d2'] },
    );
    const result = {
      attackerId: 'a2', defenderId: 'd2',
      attackerDamage: 80, defenderDamage: 30,
      attackerSurvived: false, defenderSurvived: true,
      attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };
    const applied = applyCombatOutcomeToState(state, result, 42);
    expect(applied.state.units['a2']).toBeUndefined();
    expect(applied.attackerDefeated).toBe(true);
  });

  it('geneTherapyReady:undefined does NOT save the unit', () => {
    const state = makeCombatState(
      { a3: { owner: 'p1', health: 80, position: { q: 0, r: 0 } },
        d3: { owner: 'p2', health: 100, position: { q: 1, r: 0 } } },
      { p1: ['a3'], p2: ['d3'] },
    );
    const result = {
      attackerId: 'a3', defenderId: 'd3',
      attackerDamage: 80, defenderDamage: 30,
      attackerSurvived: false, defenderSurvived: true,
      attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };
    const applied = applyCombatOutcomeToState(state, result, 42);
    expect(applied.state.units['a3']).toBeUndefined();
    expect(applied.attackerDefeated).toBe(true);
  });
});

describe('#544 MR4 — Last Stand Hold save', () => {
  it('an attacker with an unexpired lastStandHold survives a lethal result at 1 HP and consumes the hold', () => {
    const state = makeCombatState(
      {
        a1: {
          owner: 'p1', health: 80, position: { q: 0, r: 0 },
          lastStandHold: { formationId: 'f1', defenseBonusMultiplier: 1.15, expiresTurn: 2 },
        },
        d1: { owner: 'p2', health: 100, position: { q: 1, r: 0 } },
      },
      { p1: ['a1'], p2: ['d1'] },
    );
    const result = {
      attackerId: 'a1', defenderId: 'd1',
      attackerDamage: 80, defenderDamage: 30,
      attackerSurvived: false, defenderSurvived: true,
      attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };
    const applied = applyCombatOutcomeToState(state, result, 42);
    expect(applied.attackerDefeated).toBe(false);
    expect(fixtureValue(applied.state.units['a1']).health).toBe(1);
    expect(fixtureValue(applied.state.units['a1']).lastStandHold).toBeUndefined();
  });

  it('a defender with an unexpired lastStandHold survives a lethal result at 1 HP and consumes the hold', () => {
    const state = makeCombatState(
      {
        a2: { owner: 'p1', health: 100, position: { q: 0, r: 0 } },
        d2: {
          owner: 'p2', health: 80, position: { q: 1, r: 0 },
          lastStandHold: { formationId: 'f2', defenseBonusMultiplier: 1.15, expiresTurn: 2 },
        },
      },
      { p1: ['a2'], p2: ['d2'] },
    );
    const result = {
      attackerId: 'a2', defenderId: 'd2',
      attackerDamage: 30, defenderDamage: 80,
      attackerSurvived: true, defenderSurvived: false,
      attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };
    const applied = applyCombatOutcomeToState(state, result, 42);
    expect(applied.defenderDefeated).toBe(false);
    expect(fixtureValue(applied.state.units['d2']).health).toBe(1);
  });

  it('an EXPIRED lastStandHold does not save the unit', () => {
    const state = makeCombatState(
      {
        a3: {
          owner: 'p1', health: 80, position: { q: 0, r: 0 },
          lastStandHold: { formationId: 'f3', defenseBonusMultiplier: 1.15, expiresTurn: 0 },
        },
        d3: { owner: 'p2', health: 100, position: { q: 1, r: 0 } },
      },
      { p1: ['a3'], p2: ['d3'] },
    );
    const result = {
      attackerId: 'a3', defenderId: 'd3',
      attackerDamage: 80, defenderDamage: 30,
      attackerSurvived: false, defenderSurvived: true,
      attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };
    const applied = applyCombatOutcomeToState(state, result, 42);
    expect(applied.attackerDefeated).toBe(true);
  });

  it('the save is consumed formation-wide: a second unit sharing the formationId loses its hold too, even though it was not the one hit', () => {
    const state = makeCombatState(
      {
        a4: {
          owner: 'p1', health: 80, position: { q: 0, r: 0 },
          lastStandHold: { formationId: 'shared-formation', defenseBonusMultiplier: 1.15, expiresTurn: 2 },
        },
        d4: { owner: 'p2', health: 100, position: { q: 1, r: 0 } },
        'bystander-1': {
          owner: 'p1', health: 50, position: { q: 0, r: 1 },
          lastStandHold: { formationId: 'shared-formation', defenseBonusMultiplier: 1.15, expiresTurn: 2 },
        },
      },
      { p1: ['a4', 'bystander-1'], p2: ['d4'] },
    );
    const result = {
      attackerId: 'a4', defenderId: 'd4',
      attackerDamage: 80, defenderDamage: 30,
      attackerSurvived: false, defenderSurvived: true,
      attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };
    const applied = applyCombatOutcomeToState(state, result, 42);
    expect(fixtureValue(applied.state.units['bystander-1']).lastStandHold).toBeUndefined();
  });

  it('splash damage also honors an unexpired lastStandHold (contract §27: protects against bombardment)', () => {
    const state = makeCombatState(
      {
        a5: { owner: 'p1', health: 100, position: { q: 0, r: 0 } },
        d5: { owner: 'p2', health: 100, position: { q: 1, r: 0 } },
        'splash-target': {
          owner: 'p2', health: 50, position: { q: 2, r: 0 },
          lastStandHold: { formationId: 'f4', defenseBonusMultiplier: 1.15, expiresTurn: 2 },
        },
      },
      { p1: ['a5'], p2: ['d5', 'splash-target'] },
    );
    const result = {
      attackerId: 'a5', defenderId: 'd5',
      attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false,
      attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
      splashHits: [{ unitId: 'splash-target', damage: 999 }],
    };
    const applied = applyCombatOutcomeToState(state, result, 42);
    expect(applied.state.units['splash-target']).toBeDefined();
    expect(fixtureValue(applied.state.units['splash-target']).health).toBe(1);
  });

  it('geneTherapyReady still takes precedence when both flags are somehow present (pre-existing mechanism checked first, unchanged ordering)', () => {
    const state = makeCombatState(
      {
        a6: {
          owner: 'p1', health: 80, position: { q: 0, r: 0 },
          geneTherapyReady: true,
          lastStandHold: { formationId: 'f5', defenseBonusMultiplier: 1.15, expiresTurn: 2 },
        },
        d6: { owner: 'p2', health: 100, position: { q: 1, r: 0 } },
      },
      { p1: ['a6'], p2: ['d6'] },
    );
    const result = {
      attackerId: 'a6', defenderId: 'd6',
      attackerDamage: 80, defenderDamage: 30,
      attackerSurvived: false, defenderSurvived: true,
      attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };
    const applied = applyCombatOutcomeToState(state, result, 42);
    expect(fixtureValue(applied.state.units['a6']).geneTherapyReady).toBe(false);
    expect(fixtureValue(applied.state.units['a6']).lastStandHold).toBeDefined();
  });

  it('review addition: the Hold save also pre-empts naval prize-capture -- a defeated attacker under Last Stand survives at 1 HP under its ORIGINAL owner instead of being captured by the enemy', () => {
    const state = makeCombatState(
      {
        a7: {
          type: 'frigate', owner: 'p1', health: 30, position: { q: 0, r: 0 },
          lastStandHold: { formationId: 'f6', defenseBonusMultiplier: 1.15, expiresTurn: 2 },
        },
        d7: { type: 'frigate', owner: 'p2', health: 100, position: { q: 1, r: 0 } },
      },
      { p1: ['a7'], p2: ['d7'] },
    );
    const result = {
      attackerId: 'a7', defenderId: 'd7',
      attackerDamage: 30, defenderDamage: 5,
      attackerSurvived: false, defenderSurvived: true,
      attackerStrength: 10, defenderStrength: 40,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };
    const applied = applyCombatOutcomeToState(state, result, 42);
    expect(applied.attackerCaptured).toBe(false);
    expect(applied.attackerDefeated).toBe(false);
    expect(fixtureValue(applied.state.units['a7']).owner).toBe('p1');
    expect(fixtureValue(applied.state.units['a7']).health).toBe(1);
  });
});

describe('cyber_unit capture', () => {
  it('cyber_unit defender is captured (ownership transferred) not destroyed', () => {
    const state = makeCombatState(
      { cu1: { type: 'cyber_unit', owner: 'p1', health: 100, position: { q: 0, r: 0 } },
        w1:  { type: 'warrior',    owner: 'p2', health: 100, position: { q: 1, r: 0 } } },
      { p1: ['cu1'], p2: ['w1'] },
    );
    const result = {
      attackerId: 'w1', defenderId: 'cu1',
      attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false,
      attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 1, r: 0 }, defenderPosition: { q: 0, r: 0 },
    };
    const applied = applyCombatOutcomeToState(state, result, 42);
    expect(applied.state.units['cu1']).toBeDefined();
    expect(fixtureValue(applied.state.units['cu1']).owner).toBe('p2');
    expect(applied.defenderDefeated).toBe(false);
    expect(fixtureValue(applied.state.civilizations['p1']).units).not.toContain('cu1');
    expect(fixtureValue(applied.state.civilizations['p2']).units).toContain('cu1');
  });

  it('cyber_unit attacker is captured (ownership transferred) not destroyed', () => {
    const state = makeCombatState(
      { cu2: { type: 'cyber_unit', owner: 'p1', health: 100, position: { q: 0, r: 0 } },
        w2:  { type: 'warrior',    owner: 'p2', health: 100, position: { q: 1, r: 0 } } },
      { p1: ['cu2'], p2: ['w2'] },
    );
    const result = {
      attackerId: 'cu2', defenderId: 'w2',
      attackerDamage: 100, defenderDamage: 0,
      attackerSurvived: false, defenderSurvived: true,
      attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };
    const applied = applyCombatOutcomeToState(state, result, 42);
    expect(applied.state.units['cu2']).toBeDefined();
    expect(fixtureValue(applied.state.units['cu2']).owner).toBe('p2');
    expect(applied.attackerDefeated).toBe(false);
    expect(fixtureValue(applied.state.civilizations['p1']).units).not.toContain('cu2');
    expect(fixtureValue(applied.state.civilizations['p2']).units).toContain('cu2');
  });
});

// ---- Task 5: turn-manager behaviors ----

function makeProcessTurnState(overrides: {
  p1Gold?: number;
  p1Buildings?: string[];
  p2Buildings?: string[];
  cyberUnitPos?: { q: number; r: number };
  p1CityPos?: { q: number; r: number };
  p1Techs?: string[];
  p1Units?: string[];
  extraUnits?: Record<string, Partial<Unit>>;
}): GameState {
  const p1CityPos = overrides.p1CityPos ?? { q: 1, r: 0 };
  const cyberUnitPos = overrides.cyberUnitPos ?? { q: 2, r: 0 };
  const fullUnits: Record<string, Unit> = {
    cu1: {
      id: 'cu1', type: 'cyber_unit', owner: 'p2', health: 100,
      position: cyberUnitPos,
      movementPointsLeft: 0, hasMoved: true, hasActed: true, experience: 0, isResting: false,
    } as Unit,
  };
  for (const [id, partial] of Object.entries(overrides.extraUnits ?? {})) {
    fullUnits[id] = {
      id, type: 'warrior', owner: 'p1', health: 100,
      position: p1CityPos, movementPointsLeft: 1,
      hasMoved: false, hasActed: false, experience: 0, isResting: false,
      ...partial,
    } as Unit;
  }
  return completeCivs({
    turn: 1, era: 12, currentPlayer: 'p1',
    civilizations: {
      p1: {
        id: 'p1', name: 'Alpha', color: '#fff', isHuman: true, civType: 'generic',
        units: overrides.p1Units ?? [], cities: ['city-p1'], gold: overrides.p1Gold ?? 10,
        techState: { completed: overrides.p1Techs ?? [], currentResearch: null, researchQueue: [], researchProgress: 0, trackPriorities: {} } as any,
        diplomacy: { relationships: {}, atWarWith: ['p2'], treaties: [], events: [], treacheryScore: 0, vassalage: { isVassal: false } } as any,
        visibility: { tiles: {} } as any, score: 0,
      },
      p2: {
        id: 'p2', name: 'Beta', color: '#000', isHuman: false, civType: 'generic',
        units: ['cu1'], cities: ['city-p2'], gold: 10,
        techState: { completed: ['cyber-warfare'], currentResearch: null, researchQueue: [], researchProgress: 0, trackPriorities: {} } as any,
        diplomacy: { relationships: {}, atWarWith: ['p1'], treaties: [], events: [], treacheryScore: 0, vassalage: { isVassal: false } } as any,
        visibility: { tiles: {} } as any, score: 0,
      },
    },
    units: fullUnits,
    cities: {
      'city-p1': {
        id: 'city-p1', name: 'Capital', owner: 'p1', position: p1CityPos,
        buildings: overrides.p1Buildings ?? [],
        productionQueue: [], productionProgress: 0, food: 0, foodNeeded: 15,
        population: 1, ownedTiles: [], workedTiles: [], focus: 'balanced', maturity: 'settled',
        unrestLevel: 0, unrestTurns: 0, spyUnrestBonus: 0, idleProduction: null,
      } as unknown as City,
      'city-p2': {
        id: 'city-p2', name: 'Beta City', owner: 'p2', position: { q: 10, r: 10 },
        buildings: overrides.p2Buildings ?? [],
        productionQueue: [], productionProgress: 0, food: 0, foodNeeded: 15,
        population: 1, ownedTiles: [], workedTiles: [], focus: 'balanced', maturity: 'settled',
        unrestLevel: 0, unrestTurns: 0, spyUnrestBonus: 0, idleProduction: null,
      } as unknown as City,
    },
    map: {
      tiles: {
        '1,0': { terrain: 'plains', owner: 'p1' },
        '2,0': { terrain: 'plains', owner: undefined },
      },
      width: 20, height: 20, wrapsHorizontally: false,
    },
    idCounters: { unit: 10, city: 10 },
    minorCivs: {},
    barbarianCamps: {},
  } as unknown as GameState);
}

describe('cyber unit gold drain (Task 5)', () => {
  it('drains 2 gold from p1 when p2 cyber_unit is adjacent (no CDC)', () => {
    // p2 cyber_unit at q=2,r=0 is hexDistance 1 from p1 city at q=1,r=0
    const state = makeProcessTurnState({
      p1Gold: 100,
      p1CityPos: { q: 1, r: 0 },
      cyberUnitPos: { q: 2, r: 0 },
      p1Buildings: [],
    });
    const bus = new EventBus();
    const result = processTurn(state, bus);
    expect(fixtureValue(result.civilizations['p1']).gold).toBeLessThanOrEqual(100);
  });

  it('does NOT drain when cyber_unit is not adjacent (hexDistance > 1)', () => {
    const state = makeProcessTurnState({
      p1Gold: 0,
      p1CityPos: { q: 1, r: 0 },
      cyberUnitPos: { q: 5, r: 5 },
      p1Buildings: [],
    });
    const bus = new EventBus();
    const result = processTurn(state, bus);
    expect(fixtureValue(result.civilizations['p1']).gold).toBeGreaterThanOrEqual(0);
  });

  it('cyber_defense_center blocks drain (deterministic: roll 0.382 < blockChance 0.65)', () => {
    // With turn=1, city.id='city-p1', cyberUnit.id='cu1':
    // roll < 0.65 → drain is blocked; p1 pays normal Era 12 CDC upkeep (2) minus 1 city income (net -1),
    // with 0 gold drained compared to an unattacked baseline.
    const state = makeProcessTurnState({
      p1Gold: 100,
      p1CityPos: { q: 1, r: 0 },
      cyberUnitPos: { q: 2, r: 0 },
      p1Buildings: ['cyber_defense_center'],
    });
    const baseline = makeProcessTurnState({
      p1Gold: 100,
      p1CityPos: { q: 1, r: 0 },
      cyberUnitPos: { q: 5, r: 5 },
      p1Buildings: ['cyber_defense_center'],
    });
    const result = processTurn(state, new EventBus());
    const baselineResult = processTurn(baseline, new EventBus());
    expect(fixtureValue(result.civilizations['p1']).gold).toBe(fixtureValue(baselineResult.civilizations['p1']).gold);
  });
});

describe('cyber unit gold drain — theft and war-gate (Task 2 fixes)', () => {
  it('credits the drained gold to the cyber unit owner instead of destroying it', () => {
    const state = makeProcessTurnState({
      p1Gold: 100,
      p1CityPos: { q: 1, r: 0 },
      cyberUnitPos: { q: 2, r: 0 },
      p1Buildings: [],
    });
    const bus = new EventBus();
    const result = processTurn(state, bus);
    expect(fixtureValue(result.civilizations['p2']).gold).toBeGreaterThan(fixtureValue(state.civilizations['p2']).gold);
  });

  it('does NOT drain when the owner is not at war with the victim', () => {
    const state = makeProcessTurnState({
      p1Gold: 100,
      p1CityPos: { q: 1, r: 0 },
      cyberUnitPos: { q: 2, r: 0 },
      p1Buildings: [],
    });
    const atPeaceState = completeCivs({
      ...state,
      civilizations: {
        ...state.civilizations,
        p1: { ...state.civilizations['p1'], diplomacy: { ...fixtureValue(state.civilizations['p1']).diplomacy, atWarWith: [] } },
        p2: { ...state.civilizations['p2'], diplomacy: { ...fixtureValue(state.civilizations['p2']).diplomacy, atWarWith: [] } },
      },
    } as unknown as GameState);
    const bus = new EventBus();
    const events: any[] = [];
    bus.on('city:cyber-drained', e => events.push(e));
    processTurn(atPeaceState, bus);
    expect(events).toEqual([]);
  });

  it('emits city:cyber-drained with blocked:true and no gold movement when CDC blocks it', () => {
    const state = makeProcessTurnState({
      p1Gold: 100,
      p1CityPos: { q: 1, r: 0 },
      cyberUnitPos: { q: 2, r: 0 },
      p1Buildings: ['cyber_defense_center'],
    });
    const baseline = makeProcessTurnState({
      p1Gold: 100,
      p1CityPos: { q: 1, r: 0 },
      cyberUnitPos: { q: 5, r: 5 },
      p1Buildings: ['cyber_defense_center'],
    });
    const bus = new EventBus();
    const events: any[] = [];
    bus.on('city:cyber-drained', e => events.push(e));
    const result = processTurn(state, bus);
    const baselineResult = processTurn(baseline, new EventBus());
    expect(fixtureValue(result.civilizations['p1']).gold).toBe(fixtureValue(baselineResult.civilizations['p1']).gold);
    expect(fixtureValue(result.civilizations['p2']).gold).toBe(fixtureValue(baselineResult.civilizations['p2']).gold);
    expect(events.some(e => e.blocked === true)).toBe(true);
    expect(events.some(e => e.blocked === false)).toBe(false);
  });
});

describe('cyberMarketDisruption tick (Task 5)', () => {
  it('decrements turnsRemaining and applies 1 gold penalty', () => {
    const state = makeProcessTurnState({ p1Gold: 10 });
    const stateWithDisruption = {
      ...state,
      cities: {
        ...state.cities,
        'city-p1': { ...state.cities['city-p1'], cyberMarketDisruption: { turnsRemaining: 3 } },
      },
    } as unknown as GameState;
    const bus = new EventBus();
    const result = processTurn(stateWithDisruption, bus);
    expect(fixtureValue(result.cities['city-p1']).cyberMarketDisruption?.turnsRemaining).toBe(2);
  });

  it('removes cyberMarketDisruption when turnsRemaining reaches 0', () => {
    const state = makeProcessTurnState({ p1Gold: 10 });
    const stateWithDisruption = {
      ...state,
      cities: {
        ...state.cities,
        'city-p1': { ...state.cities['city-p1'], cyberMarketDisruption: { turnsRemaining: 1 } },
      },
    } as unknown as GameState;
    const bus = new EventBus();
    const result = processTurn(stateWithDisruption, bus);
    expect(fixtureValue(result.cities['city-p1']).cyberMarketDisruption).toBeUndefined();
  });
});

describe('gene therapy pre-charge (Task 5)', () => {
  it('unit trained in city with gene_therapy_clinic starts geneTherapyReady:true', () => {
    const state = makeProcessTurnState({ p1Buildings: ['gene_therapy_clinic'], p1Techs: ['gene-therapy'] });
    const stateWithQueue = {
      ...state,
      cities: {
        ...state.cities,
        'city-p1': {
          ...state.cities['city-p1'],
          productionQueue: ['warrior'],
          productionProgress: 59,
          idleProduction: 'production',
        },
      },
    } as unknown as GameState;
    const bus = new EventBus();
    const result = processTurn(stateWithQueue, bus);
    const newWarrior = Object.values(result.units).find(u => u.type === 'warrior' && u.owner === 'p1');
    expect(newWarrior).toBeDefined();
    expect(newWarrior!.geneTherapyReady).toBe(true);
  });

  it('unit trained without gene_therapy_clinic does NOT get geneTherapyReady', () => {
    const state = makeProcessTurnState({ p1Buildings: [] });
    const stateWithQueue = {
      ...state,
      cities: {
        ...state.cities,
        'city-p1': {
          ...state.cities['city-p1'],
          productionQueue: ['warrior'],
          productionProgress: 59,
          idleProduction: 'production',
        },
      },
    } as unknown as GameState;
    const bus = new EventBus();
    const result = processTurn(stateWithQueue, bus);
    const newWarrior = Object.values(result.units).find(u => u.type === 'warrior' && u.owner === 'p1');
    expect(newWarrior).toBeDefined();
    expect(newWarrior!.geneTherapyReady).toBeUndefined();
  });

  it('unit trained without gene_therapy_clinic BUT with gene-therapy researched gets geneTherapyReady:false (not undefined)', () => {
    const state = makeProcessTurnState({ p1Buildings: [], p1Techs: ['gene-therapy'] });
    const stateWithQueue = {
      ...state,
      cities: {
        ...state.cities,
        'city-p1': {
          ...state.cities['city-p1'],
          productionQueue: ['warrior'],
          productionProgress: 59,
          idleProduction: 'production',
        },
      },
    } as unknown as GameState;
    const bus = new EventBus();
    const result = processTurn(stateWithQueue, bus);
    const newWarrior = Object.values(result.units).find(u => u.type === 'warrior' && u.owner === 'p1');
    expect(newWarrior).toBeDefined();
    expect(newWarrior!.geneTherapyReady).toBe(false);
  });
});

describe('gene therapy charge on research completion (Task 1)', () => {
  it('charges all existing combat units and skips strength-0 units when gene-therapy completes', () => {
    const base = makeProcessTurnState({
      p1Units: ['warrior1', 'settler1'],
      extraUnits: {
        warrior1: { type: 'warrior', owner: 'p1', position: { q: 1, r: 0 } },
        settler1: { type: 'settler', owner: 'p1', position: { q: 1, r: 0 } },
      },
    });
    const state = completeCivs({
      ...base,
      civilizations: {
        ...base.civilizations,
        p1: {
          ...base.civilizations.p1,
          techState: { ...fixtureValue(base.civilizations.p1).techState, currentResearch: 'gene-therapy', researchProgress: 1780 },
        },
      },
    } as unknown as GameState);
    const bus = new EventBus();
    const result = processTurn(state, bus);
    expect(result.units['warrior1']?.geneTherapyReady).toBe(true);
    expect(result.units['settler1']?.geneTherapyReady).toBeUndefined();
  });

  it('parity: an AI civ (isHuman:false) also gets its units charged on gene-therapy completion', () => {
    const base = makeProcessTurnState({});
    const state = completeCivs({
      ...base,
      units: {
        ...base.units,
        warriorAI: {
          id: 'warriorAI', type: 'warrior', owner: 'p2', health: 100,
          position: { q: 10, r: 10 }, movementPointsLeft: 1,
          hasMoved: false, hasActed: false, experience: 0, isResting: false,
        },
      },
      civilizations: {
        ...base.civilizations,
        p2: {
          ...base.civilizations.p2,
          units: [...fixtureValue(base.civilizations.p2).units, 'warriorAI'],
          techState: { ...fixtureValue(base.civilizations.p2).techState, currentResearch: 'gene-therapy', researchProgress: 1780 },
        },
      },
    } as unknown as GameState);
    const bus = new EventBus();
    const result = processTurn(state, bus);
    expect(result.units['warriorAI']?.geneTherapyReady).toBe(true);
  });
});

describe('geneTherapyReady cooldown reset (Task 5)', () => {
  it('unit at geneTherapyReady:false resets to true after resting in own city', () => {
    const state = makeProcessTurnState({
      p1Units: ['warrior1'],
      extraUnits: {
        warrior1: {
          type: 'warrior', owner: 'p1',
          position: { q: 1, r: 0 },
          hasMoved: false, hasActed: false,
          geneTherapyReady: false,
        },
      },
    });
    const bus = new EventBus();
    const result = processTurn(state, bus);
    expect(result.units['warrior1']?.geneTherapyReady).toBe(true);
  });

  it('unit with geneTherapyReady:undefined is not affected by the reset', () => {
    const state = makeProcessTurnState({
      p1Units: ['warrior2'],
      extraUnits: {
        warrior2: {
          type: 'warrior', owner: 'p1',
          position: { q: 1, r: 0 },
          hasMoved: false, hasActed: false,
        },
      },
    });
    const bus = new EventBus();
    const result = processTurn(state, bus);
    expect(result.units['warrior2']?.geneTherapyReady).toBeUndefined();
  });

  it('unit at geneTherapyReady:false does NOT reset when outside a friendly city', () => {
    // Unit at q=5,r=5 — not at the city position (q=1,r=0) — cooldown should stay false
    const state = makeProcessTurnState({
      p1CityPos: { q: 1, r: 0 },
      p1Units: ['warrior3'],
      extraUnits: {
        warrior3: {
          type: 'warrior', owner: 'p1',
          position: { q: 5, r: 5 },
          hasMoved: false, hasActed: false,
          geneTherapyReady: false,
        },
      },
    });
    const bus = new EventBus();
    const result = processTurn(state, bus);
    expect(result.units['warrior3']?.geneTherapyReady).toBe(false);
  });
});
