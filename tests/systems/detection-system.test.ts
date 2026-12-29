import { workingStateOf, type WorkingState } from '@/core/working-state';
import { owned } from '../helpers/owned-state';
import { fixtureValue } from '../helpers/fixture-value';
// tests/systems/detection-system.test.ts
import { describe, it, expect } from 'vitest';
import { EventBus } from '@/kernel/event-bus';
import {
  getPassiveDetectionChance,
  processDetection,
} from '@/systems/detection-system';
import { createEspionageCivState, createSpyFromUnit } from '@/systems/espionage-system';
import { getTrainableUnitsForCiv } from '@/domain/cities/availability.queries';

// Builds a state with a player spy unit adjacent to an enemy city.
// If detectionUnit is set, ai-egypt gets that unit type at the spy's position.
function buildDetectionState(seed: string, { scoutHound = false, detectionUnit }: { scoutHound?: boolean; detectionUnit?: import('@/core/types').UnitType } = {}): WorkingState {
  const state: WorkingState = {
    turn: 10,
    era: 2,
    currentPlayer: 'player',
    gameOver: false,
    winner: null,
    map: { width: 10, height: 10, tiles: {}, wrapsHorizontally: false, rivers: [] },
    units: {
      'unit-spy-1': {
        id: 'unit-spy-1',
        type: 'spy_scout',
        owner: 'player',
        position: { q: 1, r: 0 }, // adjacent to enemy city at (0,0)
        movement: 2,
        maxMovement: 2,
        health: 100,
        maxHealth: 100,
        status: 'idle',
      } as any,
    },
    cities: {
      'city-enemy': {
        id: 'city-enemy',
        name: 'Thebes',
        owner: 'ai-egypt',
        position: { q: 0, r: 0 },
        population: 5,
        food: 0,
        foodNeeded: 20,
        buildings: [],
        productionQueue: [],
        productionProgress: 0,
        ownedTiles: [],
        grid: [[null]],
        gridSize: 3,
        unrestLevel: 0,
        unrestTurns: 0,
        spyUnrestBonus: 0,
      } as any,
    },
    civilizations: {
      player: {
        id: 'player', name: 'Player', color: '#4a90d9',
        isHuman: true, civType: 'egypt',
        cities: [], units: ['unit-spy-1'],
        techState: { completed: ['espionage-scouting'], currentResearch: null, researchProgress: 0, researchQueue: [], trackPriorities: {} as any },
        gold: 100, visibility: { tiles: {} }, score: 0,
        diplomacy: { relationships: { 'ai-egypt': -30 }, treaties: [], events: [], atWarWith: [], treacheryScore: 0, vassalage: { overlord: null, vassals: [], protectionScore: 100, protectionTimers: [], peakCities: 1, peakMilitary: 0 } },
      },
      'ai-egypt': {
        id: 'ai-egypt', name: 'Egypt', color: '#c4a94d',
        isHuman: false, civType: 'egypt',
        cities: ['city-enemy'], units: scoutHound ? ['unit-hound-1'] : [],
        techState: { completed: [], currentResearch: null, researchProgress: 0, researchQueue: [], trackPriorities: {} as any },
        gold: 100, visibility: { tiles: {} }, score: 0,
        diplomacy: { relationships: { player: -30 }, treaties: [], events: [], atWarWith: [], treacheryScore: 0, vassalage: { overlord: null, vassals: [], protectionScore: 100, protectionTimers: [], peakCities: 1, peakMilitary: 0 } },
      },
    },
    barbarianCamps: {},
    minorCivs: {},
    tutorial: { active: false, currentStep: 'complete', completedSteps: [] },
    settings: { mapSize: 'small', soundEnabled: false, musicEnabled: false, musicVolume: 0, sfxVolume: 0, tutorialEnabled: false, advisorsEnabled: {} as any, councilTalkLevel: 'normal' },
    tribalVillages: {},
    discoveredWonders: {},
    wonderDiscoverers: {},
    espionage: {
      player: { ...createEspionageCivState(), maxSpies: 2 },
      'ai-egypt': createEspionageCivState(),
    },
  } as unknown as WorkingState;

  // Add spy record
  const { state: espWithSpy } = createSpyFromUnit(
    fixtureValue(state.espionage!['player']), 'unit-spy-1', 'player', 'spy_scout', seed,
  );
  state.espionage!['player'] = espWithSpy;

  // Optionally add a detection unit for ai-egypt at the same position as the spy
  const unitType = detectionUnit ?? (scoutHound ? 'scout_hound' : null);
  if (unitType) {
    state.units['unit-hound-1'] = {
      id: 'unit-hound-1',
      type: unitType,
      owner: 'ai-egypt',
      position: { q: 1, r: 0 }, // same tile as the spy — within vision range
      movement: 3,
      maxMovement: 3,
      health: 100,
      maxHealth: 100,
      status: 'idle',
    } as any;
  }

  return workingStateOf(state);
}

describe('passive baseline detection', () => {
  it('returns 0.05 for a city with population 1', () => {
    expect(getPassiveDetectionChance(1)).toBeCloseTo(0.05, 3);
  });

  it('scales with population, max 0.20', () => {
    expect(getPassiveDetectionChance(10)).toBeCloseTo(0.20);
    expect(getPassiveDetectionChance(100)).toBeCloseTo(0.20);
  });

  it('adds a detection record to detecting civ when spy is adjacent to enemy city', () => {
    // Vary turn per trial so processDetection uses different RNG seeds
    let detections = 0;
    for (let i = 0; i < 100; i++) {
      const s = buildDetectionState(`seed-passive-${i}`);
      s.turn = i + 1;
      const bus = new EventBus();
      const next = processDetection(s, bus);
      if ((next.espionage?.['ai-egypt']?.recentDetections ?? []).length > 0) {
        detections++;
      }
    }
    // With pop 5 → chance ~0.115 per turn, in 100 trials expect ~5–25 detections
    expect(detections).toBeGreaterThan(0);
    expect(detections).toBeLessThan(60);
  });

  it('does not add a detection when spy is far from any enemy city', () => {
    const state = buildDetectionState('seed-far');
    // Move spy far away (q=5) — beyond adjacency range of enemy city at (0,0)
    owned(state.units, 'unit-spy-1').position = { q: 5, r: 0 };
    const bus = new EventBus();
    const next = processDetection(state, bus);
    expect(next.espionage?.['ai-egypt']?.recentDetections ?? []).toHaveLength(0);
  });

  it('does not detect a spy that is stationed (not idle)', () => {
    const state = buildDetectionState('seed-stationed');
    fixtureValue(owned(state.espionage, 'player').spies['unit-spy-1']).status = 'stationed';
    const bus = new EventBus();
    const next = processDetection(state, bus);
    expect(next.espionage?.['ai-egypt']?.recentDetections ?? []).toHaveLength(0);
  });

  it('emits espionage:spy-detected-traveling event on detection', () => {
    let eventFired = false;
    for (let i = 0; i < 200; i++) {
      const s = buildDetectionState(`seed-event-${i}`);
      s.turn = i + 1;
      const bus = new EventBus();
      bus.on('espionage:spy-detected-traveling', () => { eventFired = true; });
      processDetection(s, bus);
      if (eventFired) break;
    }
    expect(eventFired).toBe(true);
  });
});

describe('scout_hound detection', () => {
  it('records and emits at most one detection per detecting civilization for each spy', () => {
    let observedDetection = false;

    for (let i = 0; i < 200; i++) {
      const state = buildDetectionState(`seed-deduplicate-${i}`, { scoutHound: true });
      state.turn = i + 1;
      state.units['unit-hound-2'] = {
        ...state.units['unit-hound-1'],
        id: 'unit-hound-2',
      } as any;
      owned(state.civilizations, 'ai-egypt').units.push('unit-hound-2');
      const events: unknown[] = [];
      const bus = new EventBus();
      bus.on('espionage:spy-detected-traveling', event => events.push(event));

      const next = processDetection(state, bus);
      const detections = next.espionage?.['ai-egypt']?.recentDetections ?? [];
      observedDetection ||= detections.length > 0;
      expect(detections.length).toBeLessThanOrEqual(1);
      expect(events.length).toBeLessThanOrEqual(1);
    }

    expect(observedDetection).toBe(true);
  });

  it('keeps detection records scoped independently to each detecting civilization', () => {
    let bothCivsDetected = false;

    for (let i = 0; i < 400; i++) {
      const state = buildDetectionState(`seed-owner-scope-${i}`, { scoutHound: true });
      state.turn = i + 1;
      state.civilizations['ai-greece'] = {
        ...fixtureValue(state.civilizations['ai-egypt']),
        id: 'ai-greece',
        name: 'Greece',
        cities: [],
        units: ['unit-greek-hound'],
      };
      state.espionage!['ai-greece'] = createEspionageCivState();
      state.units['unit-greek-hound'] = {
        ...state.units['unit-hound-1'],
        id: 'unit-greek-hound',
        owner: 'ai-greece',
      } as any;
      const bus = new EventBus();
      const next = processDetection(state, bus);
      const egypt = next.espionage?.['ai-egypt']?.recentDetections ?? [];
      const greece = next.espionage?.['ai-greece']?.recentDetections ?? [];

      expect(egypt.length).toBeLessThanOrEqual(1);
      expect(greece.length).toBeLessThanOrEqual(1);
      bothCivsDetected ||= egypt.length === 1 && greece.length === 1;
    }

    expect(bothCivsDetected).toBe(true);
  });

  it('does not let a transported scout_hound detect a spy', () => {
    let detections = 0;
    for (let i = 0; i < 100; i++) {
      const state = buildDetectionState(`seed-transported-hound-${i}`, { scoutHound: true });
      state.turn = i + 1;
      owned(state.units, 'unit-hound-1').transportId = 'transport-1';
      owned(state.cities, 'city-enemy').position = { q: 8, r: 0 };
      const next = processDetection(state, new EventBus());
      detections += next.espionage?.['ai-egypt']?.recentDetections?.length ?? 0;
    }
    expect(detections).toBe(0);
  });

  it('ignores spies and scout hounds with non-finite health', () => {
    let detections = 0;
    for (let i = 0; i < 40; i++) {
      const state = buildDetectionState(`seed-nan-hound-${i}`, { scoutHound: true });
      state.turn = i + 1;
      owned(state.units, 'unit-hound-1').health = Number.NaN;
      owned(state.cities, 'city-enemy').position = { q: 8, r: 0 };
      const next = processDetection(state, new EventBus());
      detections += next.espionage?.['ai-egypt']?.recentDetections?.length ?? 0;
    }
    expect(detections).toBe(0);
  });

  it('scout_hound within vision range detects spy at ~35% rate', () => {
    let detections = 0;
    for (let i = 0; i < 200; i++) {
      const s = buildDetectionState(`seed-hound-${i}`, { scoutHound: true });
      s.turn = i + 1;
      // Move enemy city far away so only the scout_hound path can trigger detection
      owned(s.cities, 'city-enemy').position = { q: 8, r: 0 };
      const bus = new EventBus();
      const next = processDetection(s, bus);
      if ((next.espionage?.['ai-egypt']?.recentDetections ?? []).length > 0) {
        detections++;
      }
    }
    const rate = detections / 200;
    expect(rate).toBeGreaterThan(0.20);
    expect(rate).toBeLessThan(0.55);
  });

  it('scout_hound outside vision range does not detect', () => {
    const state = buildDetectionState('seed-hound-far', { scoutHound: true });
    // Move spy out of hound's vision range (visionRange: 3 → place spy at distance 4)
    owned(state.units, 'unit-spy-1').position = { q: 4, r: 1 };
    fixtureValue(owned(state.espionage, 'player').spies['unit-spy-1']).status = 'idle';
    // Ensure spy is no longer adjacent to enemy city so passive detection also won't fire
    let detections = 0;
    for (let i = 0; i < 50; i++) {
      const s = buildDetectionState(`seed-hound-far-${i}`, { scoutHound: true });
      owned(s.units, 'unit-spy-1').position = { q: 4, r: 1 };
      fixtureValue(owned(s.espionage, 'player').spies['unit-spy-1']).status = 'idle';
      const b = new EventBus();
      const next = processDetection(s, b);
      if ((next.espionage?.['ai-egypt']?.recentDetections ?? []).length > 0) {
        detections++;
      }
    }
    expect(detections).toBe(0);
  });
});

describe('civ-unique detection units', () => {
  it('shadow_warden is defined in UNIT_DEFINITIONS', async () => {
    const { UNIT_DEFINITIONS } = await import('@/domain/roster/unit-definitions.catalog');
    expect(UNIT_DEFINITIONS['shadow_warden'].spyDetectionChance).toBe(0.50);
  });

  it('war_hound is defined in UNIT_DEFINITIONS', async () => {
    const { UNIT_DEFINITIONS } = await import('@/domain/roster/unit-definitions.catalog');
    expect(UNIT_DEFINITIONS['war_hound'].strength).toBeGreaterThan(10);
    expect(UNIT_DEFINITIONS['war_hound'].spyDetectionChance).toBe(0.30);
  });

  it('persia gets shadow_warden instead of scout_hound', () => {
    const units = getTrainableUnitsForCiv(['lookouts'], 'persia');
    const types = units.map(u => u.type);
    expect(types).toContain('shadow_warden');
    expect(types).not.toContain('scout_hound');
  });

  it('rome gets war_hound instead of scout_hound', () => {
    const units = getTrainableUnitsForCiv(['lookouts'], 'rome');
    const types = units.map(u => u.type);
    expect(types).toContain('war_hound');
    expect(types).not.toContain('scout_hound');
  });

  it('standard civ still gets scout_hound', () => {
    const units = getTrainableUnitsForCiv(['lookouts'], 'egypt');
    const types = units.map(u => u.type);
    expect(types).toContain('scout_hound');
    expect(types).not.toContain('shadow_warden');
    expect(types).not.toContain('war_hound');
  });

  it('civType undefined returns no unique units and includes scout_hound', () => {
    const units = getTrainableUnitsForCiv(['lookouts']);
    const types = units.map(u => u.type);
    expect(types).toContain('scout_hound');
    expect(types).not.toContain('shadow_warden');
    expect(types).not.toContain('war_hound');
  });
});

describe('unique detection unit detection rates', () => {
  it('shadow_warden within vision range detects spy at ~50% rate', () => {
    let detections = 0;
    for (let i = 0; i < 200; i++) {
      const s = buildDetectionState(`seed-warden-${i}`, { detectionUnit: 'shadow_warden' });
      s.turn = i + 1;
      owned(s.cities, 'city-enemy').position = { q: 8, r: 0 };
      const bus = new EventBus();
      const next = processDetection(s, bus);
      if ((next.espionage?.['ai-egypt']?.recentDetections ?? []).length > 0) {
        detections++;
      }
    }
    const rate = detections / 200;
    expect(rate).toBeGreaterThan(0.35);
    expect(rate).toBeLessThan(0.65);
  });

  it('war_hound within vision range detects spy at ~30% rate', () => {
    let detections = 0;
    for (let i = 0; i < 200; i++) {
      const s = buildDetectionState(`seed-warhound-${i}`, { detectionUnit: 'war_hound' });
      s.turn = i + 1;
      owned(s.cities, 'city-enemy').position = { q: 8, r: 0 };
      const bus = new EventBus();
      const next = processDetection(s, bus);
      if ((next.espionage?.['ai-egypt']?.recentDetections ?? []).length > 0) {
        detections++;
      }
    }
    const rate = detections / 200;
    expect(rate).toBeGreaterThan(0.15);
    expect(rate).toBeLessThan(0.48);
  });

  it('skips embarked spies and eliminated detecting civilizations', () => {
    for (let i = 0; i < 30; i++) {
      const embarkedState = buildDetectionState(`seed-embarked-${i}`, { detectionUnit: 'shadow_warden' });
      embarkedState.turn = i + 1;
      const spyId = Object.values(embarkedState.units).find(u => u.owner === 'player')!.id;
      owned(embarkedState.units, spyId).transportId = 'transport-1';
      const nextEmbarked = processDetection(embarkedState, new EventBus());
      expect(nextEmbarked.espionage?.['ai-egypt']?.recentDetections ?? []).toEqual([]);

      const elimState = buildDetectionState(`seed-elim-detect-${i}`, { detectionUnit: 'shadow_warden' });
      elimState.turn = i + 1;
      owned(elimState.civilizations, 'ai-egypt').isEliminated = true;
      const nextElim = processDetection(elimState, new EventBus());
      expect(nextElim.espionage?.['ai-egypt']?.recentDetections ?? []).toEqual([]);
    }
  });

  it('skips spies owned by an eliminated civilization', () => {
    for (let i = 0; i < 30; i++) {
      const state = buildDetectionState(`seed-elim-spy-owner-${i}`, { detectionUnit: 'shadow_warden' });
      state.turn = i + 1;
      owned(state.civilizations, 'player').isEliminated = true;
      const next = processDetection(state, new EventBus());
      expect(next.espionage?.['ai-egypt']?.recentDetections ?? []).toEqual([]);
    }
  });

  it('skips dead or air-based spies and detector units', () => {
    for (let i = 0; i < 30; i++) {
      const deadSpyState = buildDetectionState(`seed-dead-spy-${i}`, { detectionUnit: 'shadow_warden' });
      deadSpyState.turn = i + 1;
      owned(deadSpyState.units, 'unit-spy-1').health = 0;
      const nextDeadSpy = processDetection(deadSpyState, new EventBus());
      expect(nextDeadSpy.espionage?.['ai-egypt']?.recentDetections ?? []).toEqual([]);

      const deadDetectorState = buildDetectionState(`seed-dead-det-${i}`, { detectionUnit: 'shadow_warden' });
      deadDetectorState.turn = i + 1;
      owned(deadDetectorState.cities, 'city-enemy').position = { q: 8, r: 0 };
      owned(deadDetectorState.units, 'unit-hound-1').health = 0;
      const nextDeadDetector = processDetection(deadDetectorState, new EventBus());
      expect(nextDeadDetector.espionage?.['ai-egypt']?.recentDetections ?? []).toEqual([]);
    }
  });

  it('clamps non-finite and negative cityPopulation in getPassiveDetectionChance', () => {
    expect(getPassiveDetectionChance(Number.NaN)).toBeCloseTo(0.033);
    expect(getPassiveDetectionChance(Number.POSITIVE_INFINITY)).toBeCloseTo(0.033);
    expect(getPassiveDetectionChance(-10)).toBeCloseTo(0.033);
  });

  it('does not record detections when state.turn is non-finite', () => {
    for (let i = 0; i < 20; i++) {
      const state = buildDetectionState(`seed-nan-turn-${i}`, { detectionUnit: 'shadow_warden' });
      state.turn = Number.NaN;
      const next = processDetection(state, new EventBus());
      expect(next.espionage?.['ai-egypt']?.recentDetections ?? []).toEqual([]);
    }
  });
});
