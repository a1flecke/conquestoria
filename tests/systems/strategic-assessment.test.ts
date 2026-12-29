import type { WorkingState } from '@/core/working-state';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import type { GameState } from '@/core/types';
import { hexKey } from '@/kernel/hex-utils';
import { buildStrategicAssessment, MAX_STRATEGIC_CONSTRAINTS } from '@/systems/strategic-assessment';
import {
  AI_A, AI_B, HUMAN_A, HUMAN_B, makeMet, setNationalIntent,
} from '../helpers/viewer-knowledge-fixtures';
import { addCity, pickSites, twoCityWorld } from '../helpers/assessment-fixtures';
import { expectViewerSafety, expectHotSeatDifferential, type ViewerSurface } from '../helpers/viewer-safety';
import { owned, ownedDiplomacy } from '../helpers/owned-state';

describe('buildStrategicAssessment (#1236)', () => {
  it('names the starving SECOND city, not the first roster city (#1229 regression)', () => {
    const state = twoCityWorld(true);
    expect(fixtureValue(state.civilizations[HUMAN_A]).cities[0]).toBe('city-a-first');

    const food = buildStrategicAssessment(state, HUMAN_A).constraints.find(c => c.kind === 'food');

    expect(food?.focusCityId).toBe('city-b-second');
    expect(food?.destination).toEqual({ kind: 'open-city', cityId: 'city-b-second' });
  });

  it('picks the worst city regardless of roster order', () => {
    const state = twoCityWorld(true);
    owned(state.civilizations, HUMAN_A).cities.reverse();

    const food = buildStrategicAssessment(state, HUMAN_A).constraints.find(c => c.kind === 'food');

    expect(food?.focusCityId).toBe('city-b-second');
  });

  it('breaks an exact tie between two equally starving cities by city id', () => {
    const state = twoCityWorld(true);
    for (const coord of fixtureValue(state.cities['city-a-first']).ownedTiles) fixtureValue(owned(state, 'map').tiles[hexKey(coord)]).terrain = 'desert';
    owned(state.cities, 'city-a-first').focus = fixtureValue(state.cities['city-b-second']).focus;

    const forward = buildStrategicAssessment(state, HUMAN_A).constraints.find(c => c.kind === 'food');
    owned(state.civilizations, HUMAN_A).cities.reverse();
    const reversed = buildStrategicAssessment(state, HUMAN_A).constraints.find(c => c.kind === 'food');

    expect(forward?.focusCityId).toBe(reversed?.focusCityId);
    expect(['city-a-first', 'city-b-second']).toContain(forward?.focusCityId);
  });

  it('reports no constraints for a healthy empire (no filler)', () => {
    const assessment = buildStrategicAssessment(twoCityWorld(false), HUMAN_A);

    expect(assessment.constraints).toEqual([]);
  });

  it('is deterministic and does not mutate its input', () => {
    const state = twoCityWorld(true);
    owned(state.cities, 'city-a-first').unrestLevel = 1;
    owned(state.cities, 'city-a-first').unrestTurns = 2;
    const before = JSON.stringify(state);

    const first = buildStrategicAssessment(state, HUMAN_A);
    const second = buildStrategicAssessment(state, HUMAN_A);

    expect(second).toEqual(first);
    expect(JSON.stringify(state)).toBe(before);
  });

  it('ranks by severity, highest first, and keeps at most five constraints', () => {
    const state = twoCityWorld(true);
    owned(state.cities, 'city-a-first').unrestLevel = 2; // revolt
    owned(state.cities, 'city-a-first').unrestTurns = 3;
    owned(state.cities, 'city-b-second').productionQueue = ['warrior'];
    state.economyStatusByCiv = {
      ...state.economyStatusByCiv,
      [HUMAN_A]: {
        turn: state.turn, grossGoldIncome: 1, buildingMaintenance: 4, unitMaintenance: 4,
        netGoldPerTurn: -7, unpaidMaintenance: 7, strainLevel: 'critical',
      },
    };
    owned(owned(state.civilizations, HUMAN_A), 'techState').currentResearch = 'pottery';
    const unitId = 'unit-supply-test';
    state.units[unitId] = {
      id: unitId, type: 'warrior', owner: HUMAN_A, position: { q: 0, r: 0 }, movementPointsLeft: 0,
      health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false,
      landSupply: { state: 'severe', hostileUnsupportedTurns: 4, suppliedTurnsSinceRecovery: 0 },
    } as GameState['units'][string];

    const { constraints } = buildStrategicAssessment(state, HUMAN_A);

    expect(constraints.length).toBeLessThanOrEqual(MAX_STRATEGIC_CONSTRAINTS);
    expect(constraints.map(c => c.severity)).toEqual([...constraints.map(c => c.severity)].sort((a, b) => b - a));
    // A critical treasury (90 + unpaid upkeep) outranks a 3-turn revolt (85 + turns): severity is computed, not kind-ordered.
    expect(constraints.map(c => c.kind).slice(0, 2)).toEqual(['gold', 'unrest']);
    expect(constraints.every(c => c.severity >= 1 && c.severity <= 100 && Number.isInteger(c.severity))).toBe(true);
    expect(new Set(constraints.map(c => c.kind)).size).toBe(constraints.length);
  });

  it('keeps each first sentence of copy within 18 words', () => {
    const state = twoCityWorld(true);
    owned(state.cities, 'city-a-first').unrestLevel = 1;
    owned(state.cities, 'city-a-first').unrestTurns = 1;
    for (const constraint of buildStrategicAssessment(state, HUMAN_A).constraints) {
      const firstSentence = constraint.why.split(/(?<=[.!?])\s/)[0];
      expect(fixtureValue(firstSentence).split(/\s+/).length, constraint.why).toBeLessThanOrEqual(18);
    }
  });

  it('reports wasted science when no research is chosen, with the tech panel as destination', () => {
    const state = twoCityWorld(false);
    owned(owned(state.civilizations, HUMAN_A), 'techState').currentResearch = null;

    const science = buildStrategicAssessment(state, HUMAN_A).constraints.find(c => c.kind === 'science');

    expect(science?.destination).toEqual({ kind: 'open-tech' });
    expect(science?.severity).toBeGreaterThanOrEqual(40);
  });

  it('reports no science constraint while a technology is being researched', () => {
    const state = twoCityWorld(false);
    owned(owned(state.civilizations, HUMAN_A), 'techState').currentResearch = 'pottery';

    expect(buildStrategicAssessment(state, HUMAN_A).constraints.find(c => c.kind === 'science')).toBeUndefined();
  });

  it('reports a queue paused by disabled production, but leaves a revolt to the unrest constraint', () => {
    const state = twoCityWorld(false);
    owned(state.cities, 'city-b-second').productionQueue = ['warrior'];
    owned(state.cities, 'city-b-second').productionDisabledTurns = 3;

    const paused = buildStrategicAssessment(state, HUMAN_A).constraints.find(c => c.kind === 'production');
    expect(paused?.focusCityId).toBe('city-b-second');
    expect(paused?.why).toMatch(/a cyber attack has paused its production for 3 more turns/); // #419: the cause is named

    // A city in revolt is production-locked too, but that is the unrest constraint's story.
    owned(state.cities, 'city-b-second').productionDisabledTurns = 0;
    owned(state.cities, 'city-b-second').unrestLevel = 2;
    owned(state.cities, 'city-b-second').unrestTurns = 1;
    const kinds = buildStrategicAssessment(state, HUMAN_A).constraints.map(c => c.kind);
    expect(kinds).toContain('unrest');
    expect(kinds).not.toContain('production');
  });

  it('carries no functions (plain serialisable projection)', () => {
    const assessment = buildStrategicAssessment(twoCityWorld(true), HUMAN_A);
    expect(JSON.parse(JSON.stringify(assessment))).toEqual(assessment);
  });

  it('only counts the viewer\'s own cities', () => {
    const state = twoCityWorld(true);
    // Move the starving city to Bob: Alice's empire is now healthy.
    owned(state.cities, 'city-b-second').owner = HUMAN_B;
    owned(state.civilizations, HUMAN_A).cities = ['city-a-first'];
    owned(state.civilizations, HUMAN_B).cities = ['city-b-second'];

    expect(buildStrategicAssessment(state, HUMAN_A).constraints).toEqual([]);
    expect(buildStrategicAssessment(state, HUMAN_B).constraints.find(c => c.kind === 'food')?.focusCityId).toBe('city-b-second');
  });
});

describe('buildStrategicAssessment viewer safety (#1236)', () => {
  const surface: ViewerSurface<WorkingState, ReturnType<typeof buildStrategicAssessment>> = {
    name: 'strategic assessment',
    project: (world, viewerId) => buildStrategicAssessment(world, viewerId),
  };

  function world(): WorkingState {
    const state = twoCityWorld(true);
    owned(owned(state.civilizations, HUMAN_A), 'techState').completed.push('space-exploration');
    return state;
  }

  it('shows nothing about an unmet rival: war, cities, intent and race progress are all hidden', () => {
    const state = world();
    // The AI has a private mind; the assessment must never read it.
    setNationalIntent(state, AI_B, 'dominate');
    expectViewerSafety(surface, {
      world: state,
      viewerId: HUMAN_A,
      hidden: [
        { label: 'unmet rival changes its national intent', apply: s => setNationalIntent(s, AI_B, 'expand') },
        {
          label: 'unmet rival builds a city and a race component',
          apply: s => {
            const [site] = pickSites(s, 3).slice(2);
            addCity(s, AI_B, fixtureValue(site), 'city-hidden', 'grassland');
            owned(owned(s.civilizations, AI_B), 'techState').completed.push('space-exploration');
            s.builtNationalProjects = { ...s.builtNationalProjects, [`${AI_B}:space_program_initiative`]: { civId: AI_B, buildingId: 'space_program_initiative', cityId: 'city-hidden', builtEra: 11 } as never };
          },
        },
        {
          label: 'unmet rivals fight each other and sign a treaty',
          apply: s => {
            ownedDiplomacy(owned(s.civilizations, AI_A)).atWarWith.push(AI_B);
            ownedDiplomacy(owned(s.civilizations, AI_B)).atWarWith.push(AI_A);
          },
        },
      ],
      earned: [
        {
          label: 'viewer meets a rival it is at war with',
          apply: s => {
            ownedDiplomacy(owned(s.civilizations, HUMAN_A)).atWarWith.push(AI_A);
            makeMet(s, HUMAN_A, AI_A);
          },
        },
        {
          label: 'viewer\'s own city starts starving (control)',
          apply: s => {
            owned(s.cities, 'city-a-first').population = 6;
            for (const coord of fixtureValue(s.cities['city-a-first']).ownedTiles) fixtureValue(owned(s, 'map').tiles[hexKey(coord)]).terrain = 'desert';
          },
        },
      ],
    });
  });

  it('lists a rival at war only once the viewer has met it, and never a rival fighting someone else', () => {
    const state = world();
    expect(buildStrategicAssessment(state, HUMAN_A).threats).toEqual([]);

    // War is itself contact evidence (hasMetCivilization), so a war with Carthage is a known one.
    ownedDiplomacy(owned(state.civilizations, HUMAN_A)).atWarWith.push(AI_A);
    makeMet(state, HUMAN_A, AI_A);
    const threats = buildStrategicAssessment(state, HUMAN_A).threats;

    expect(threats).toHaveLength(1);
    expect(threats[0]).toMatchObject({ kind: 'war', civId: AI_A });
  });

  it('shows rival race progress only with fresh intel, and keeps lanes tied to what the viewer can see', () => {
    const state = world();
    const lane = (s: GameState) => buildStrategicAssessment(s, HUMAN_A).victory.find(v => v.id === 'world-race-first-satellite');
    expect(buildStrategicAssessment(state, HUMAN_A).victory.some(v => v.id === 'world-race-interstellar-colony')).toBe(false);

    const before = lane(state);
    state.espionage = {
      ...state.espionage,
      [HUMAN_A]: {
        ...state.espionage?.[HUMAN_A],
        intelReports: {
          [AI_A]: {
            turn: state.turn, completedTechCount: 9, currentResearch: null, researchProgress: 0, treasury: 10, treaties: [],
            worldRaceProgress: { 'first-satellite': { componentBuilt: true, launchQueued: true, launchProgress: 50, launchCost: 100 } },
          },
        },
      },
    } as GameState['espionage'];

    expect(lane(state)?.stage).toBe('at-risk');
    expect(lane(state)).not.toEqual(before);
  });

  it('hot seat: facts only Bob has earned never appear in Alice\'s assessment', () => {
    const state = world();
    expectHotSeatDifferential(surface, {
      world: state,
      viewers: [HUMAN_A, HUMAN_B],
      knownOnlyTo: HUMAN_B,
      mutation: {
        label: 'Bob meets and fights Carthage',
        apply: s => {
          ownedDiplomacy(owned(s.civilizations, HUMAN_B)).atWarWith.push(AI_A);
          makeMet(s, HUMAN_B, AI_A);
        },
      },
    });
  });

  it('does not classify a city with non-finite population as starving', () => {
    const state = world();
    owned(state.cities, 'city-a-first').population = Number.POSITIVE_INFINITY;
    const assessment = buildStrategicAssessment(state, HUMAN_A);
    expect(assessment.constraints.some(c => c.kind === 'food' && c.focusCityId === 'city-a-first')).toBe(false);
  });

  it('returns empty constraints for an eliminated civilization', () => {
    const state = world();
    owned(state.cities, 'city-a-first').population = 6;
    for (const coord of fixtureValue(state.cities['city-a-first']).ownedTiles) {
      fixtureValue(owned(state, 'map').tiles[hexKey(coord)]).terrain = 'desert';
    }
    owned(state.civilizations, HUMAN_A).isEliminated = true;
    expect(buildStrategicAssessment(state, HUMAN_A).constraints).toEqual([]);
  });

  it('ignores dead or embarked units when counting land-supply constraints', () => {
    const state = world();
    state.units['dead-supply'] = {
      id: 'dead-supply', type: 'warrior', owner: HUMAN_A, position: { q: 1, r: 0 },
      health: 0, movementPointsLeft: 2, hasMoved: false, hasActed: false, isResting: false, experience: 0,
      landSupply: { state: 'severe', hostileUnsupportedTurns: 5, suppliedTurnsSinceRecovery: 0 },
    };
    state.units['cargo-supply'] = {
      id: 'cargo-supply', type: 'warrior', owner: HUMAN_A, position: { q: 1, r: 0 },
      health: 100, movementPointsLeft: 0, hasMoved: false, hasActed: false, isResting: false, experience: 0,
      transportId: 'ship-1',
      landSupply: { state: 'severe', hostileUnsupportedTurns: 5, suppliedTurnsSinceRecovery: 0 },
    };
    const assessment = buildStrategicAssessment(state, HUMAN_A);
    expect(assessment.constraints.some(c => c.kind === 'supply')).toBe(false);
  });
});
