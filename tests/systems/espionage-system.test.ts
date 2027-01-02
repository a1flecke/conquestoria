import { workingStateOf, type WorkingState } from '@/core/working-state';
import { draftOf } from '@/kernel/immutability';
import { fixtureValue } from '../helpers/fixture-value';
// tests/systems/espionage-system.test.ts
import { describe, it, expect, beforeEach } from 'vitest';
import { EventBus, published } from '@/kernel/event-bus';
import type {
  Spy, SpyMission, SpyMissionType,
  EspionageCivState, GameState,
} from '@/core/types';
import { TECH_TREE } from '@/domain/research/tech-definitions.catalog';
import {
  applyBuildingCI,
  createEspionageCivState,
  embedSpy,
  recallSpy,
  getSpySuccessChance,
  getEspionageModifierBreakdown,
  getMissionDuration,
  getAvailableMissions,
  startMission,
  processSpyTurn,
  processEspionageTurn,
  resolveMissionResult,
  handleSpyExpelled,
  handleSpyCaptured,
  setCounterIntelligence,
  turnCapturedSpy,
  finishDebrief,
  missionRequiresPlacedSpy,
  MISSION_BASE_SUCCESS,
  } from '@/systems/espionage-system';
import type { EspionageModifierQuery, TurnCapturedSpyCommand } from '@/systems/espionage-system';
import { createDiplomacyState } from '@/domain/diplomacy/diplomacy-state.commands';
import { makeSpyFixture as makeTestSpy, startMissionState } from '../helpers/espionage-mission';
import { expectHotSeatDifferential, expectViewerSafety, type ViewerSurface } from '../helpers/viewer-safety';
import { createNewGame } from '@/engine/setup/game-state';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { transferCapturedCityOwnership } from '@/systems/city-capture-system';
import type { OperationLandedEvent } from '@/core/types/espionage-incident';
import { buildOperationEffect, isOperationMission } from '@/systems/espionage-missions';
import { EXPOSE_SCANDAL_PENALTY } from '@/systems/espionage-scandal';
import { autoExposeConfirmedIncidents, getGoPublicDenial, getOperationAttribution, getSpyCaptureRelationshipPenalty, goPublicAboutIncident, recordOperationIncident, traceOperationIncidents } from '@/systems/espionage-counterintel';
import { getEspionagePanelData } from '@/adapters/ui/espionage-panel';
import { routeIncidentTraced, routeOperationLanded, routeWentPublic } from '@/application/notification-routes/espionage-routes';
import { assertSimulationEquivalent } from '../helpers/deterministic-state';
import { owned, ownedDiplomacy } from '../helpers/owned-state';


function addSpy(esp: EspionageCivState, spy: Spy): EspionageCivState {
  return { ...esp, spies: { ...esp.spies, [spy.id]: spy } };
}

describe('espionage types', () => {
  it('Spy has required fields', () => {
    const spy: Spy = {
      id: 'spy-1',
      owner: 'player',
      unitType: 'spy_scout',
      targetCivId: null,
      targetCityId: null,
      position: null,
      status: 'idle',
      experience: 0,
      currentMission: null,
      cooldownTurns: 0,
      name: 'Agent Shadow',
      promotion: undefined,
      promotionAvailable: false,
    };
    expect(spy.id).toBe('spy-1');
    expect(spy.status).toBe('idle');
    expect(spy.experience).toBe(0);
  });

  it('SpyMission has required fields', () => {
    const mission: SpyMission = {
      type: 'gather_intel',
      turnsRemaining: 3,
      turnsTotal: 3,
      targetCivId: 'ai-egypt',
      targetCityId: 'city-1',
    };
    expect(mission.type).toBe('gather_intel');
    expect(mission.turnsRemaining).toBe(3);
  });

  it('EspionageCivState has required fields', () => {
    const espState: EspionageCivState = {
      spies: {},
      maxSpies: 1,
      counterIntelligence: {},
    };
    expect(espState.maxSpies).toBe(1);
    expect(Object.keys(espState.spies)).toHaveLength(0);
  });

  it('all SpyMissionType values are valid', () => {
    const validTypes: SpyMissionType[] = [
      'scout_area',
      'monitor_troops',
      'gather_intel',
      'identify_resources',
      'monitor_diplomacy',
      'cyber_attack',
      'misinformation_campaign',
      'election_interference',
      'satellite_surveillance',
    ];
    expect(validTypes).toHaveLength(9);
    // Type system enforces these — runtime check for completeness
    validTypes.forEach(t => expect(typeof t).toBe('string'));
  });

  it('GameState includes espionage field', () => {
    // Type check — espionage is optional on GameState for backward compat
    const partial: Partial<GameState> = {
      espionage: {
        player: {
          spies: {},
          maxSpies: 1,
          counterIntelligence: {},
        },
      },
    };
    expect(partial.espionage?.['player']?.maxSpies).toBe(1);
  });
});

describe('espionage tech definitions', () => {
  it('has espionage-scouting tech in espionage track', () => {
    const tech = TECH_TREE.find(t => t.id === 'espionage-scouting');
    expect(tech?.id).toBe('espionage-scouting');
    expect(tech!.track).toBe('espionage');
    expect(tech!.era).toBeLessThanOrEqual(2);
  });

  it('has espionage-informants tech requiring scouting', () => {
    const tech = TECH_TREE.find(t => t.id === 'espionage-informants');
    expect(tech?.id).toBe('espionage-informants');
    expect(tech!.prerequisites).toContain('espionage-scouting');
    expect(tech!.track).toBe('espionage');
  });

  it('espionage-scouting unlocks spy recruitment and stage 1 missions', () => {
    const tech = TECH_TREE.find(t => t.id === 'espionage-scouting');
    expect(tech?.id).toBe('espionage-scouting');
    expect(tech!.unlocks.some(u => u.match(/recruit|spy/i))).toBe(true);
    expect(tech!.unlocks.some(u => u.match(/scout/i))).toBe(true);
    expect(tech!.unlocks.some(u => u.match(/monitor.*troops/i))).toBe(true);
  });

  it('espionage-informants unlocks stage 2 missions', () => {
    const tech = TECH_TREE.find(t => t.id === 'espionage-informants');
    expect(tech?.id).toBe('espionage-informants');
    expect(tech!.unlocks.some(u => u.match(/intel|gather/i))).toBe(true);
    expect(tech!.unlocks.some(u => u.match(/resource/i))).toBe(true);
    expect(tech!.unlocks.some(u => u.match(/diplomacy/i))).toBe(true);
  });

  it('tech tree has no duplicate IDs', () => {
    const ids = TECH_TREE.map(t => t.id);
    const unique = new Set(ids);
    expect(unique.size).toBe(ids.length);
  });

  it('all espionage tech prerequisites reference valid tech IDs', () => {
    const allIds = new Set(TECH_TREE.map(t => t.id));
    const espTechs = TECH_TREE.filter(t => t.track === 'espionage');
    for (const tech of espTechs) {
      for (const prereq of tech.prerequisites) {
        expect(allIds.has(prereq), `${tech.id} has invalid prerequisite ${prereq}`).toBe(true);
      }
    }
  });
});

describe('maxSpies progression via per-turn update', () => {
  const progression: Array<[string, number]> = [
    ['espionage-scouting', 1],
    ['espionage-informants', 2],
    ['spy-networks', 3],
    ['cryptography', 4],
    ['counter-intelligence', 5],
    ['black-chambers', 6],
    ['covert-operations', 8],
    ['political-intelligence', 11],
  ];

  it('maxSpies climbs 1→2→3→4→5→6→8→11 as techs complete', () => {
    let state = createNewGame(undefined, 'max-spies-progression', 'small');
    const bus = new EventBus();
    const completed: string[] = [];
    for (const [techId, expectedMax] of progression) {
      completed.push(techId);
      state = {
        ...state,
        civilizations: {
          ...state.civilizations,
          player: {
            ...fixtureValue(state.civilizations.player),
            techState: { ...fixtureValue(state.civilizations.player).techState, completed: [...completed] },
          },
        },
      };
      state = workingStateOf(published(bus, processEspionageTurn(state)));
      expect(fixtureValue(state.espionage!.player).maxSpies).toBe(expectedMax);
    }
  });
});

describe('espionage-system', () => {
  beforeEach(() => {
  });

  describe('createEspionageCivState', () => {
    it('creates empty state with 0 max spies (grows when espionage techs are researched)', () => {
      const state = createEspionageCivState();
      expect(state.spies).toEqual({});
      expect(state.maxSpies).toBe(0);
      expect(state.counterIntelligence).toEqual({});
    });
  });

  describe('embedSpy', () => {
    it('embeds spy in own city for counter-intelligence', () => {
      const spy = makeTestSpy('spy-1', 'player');
      const s1 = addSpy(createEspionageCivState(), spy);
      const s2 = embedSpy(s1, spy.id, 'city-player-1', { q: 0, r: 0 });
      const assigned = s2.spies[spy.id];
      expect(fixtureValue(assigned).status).toBe('embedded');
      expect(fixtureValue(assigned).targetCivId).toBeNull();
      expect(fixtureValue(assigned).targetCityId).toBe('city-player-1');
      expect(s2.counterIntelligence['city-player-1']).toBeGreaterThan(0);
    });

    it('increases counter-intelligence score based on spy experience', () => {
      const spy = makeTestSpy('spy-1', 'player', { experience: 50 });
      const s1 = addSpy(createEspionageCivState(), spy);
      const s2 = embedSpy(s1, spy.id, 'city-player-1', { q: 0, r: 0 });
      const ciScore = s2.counterIntelligence['city-player-1'];
      expect(ciScore).toBeGreaterThan(15); // base 15 + experience bonus
    });
  });

  describe('recallSpy', () => {
    it('returns a stationed spy to idle', () => {
      const spy = makeTestSpy('spy-1', 'player', {
        status: 'stationed', targetCivId: 'ai-egypt', targetCityId: 'city-1', position: { q: 5, r: 3 },
      });
      const s2 = addSpy(createEspionageCivState(), spy);
      const s3 = recallSpy(s2, spy.id);
      expect(fixtureValue(s3.spies[spy.id]).status).toBe('idle');
      expect(fixtureValue(s3.spies[spy.id]).targetCivId).toBeNull();
      expect(fixtureValue(s3.spies[spy.id]).targetCityId).toBeNull();
      expect(fixtureValue(s3.spies[spy.id]).position).toBeNull();
      expect(fixtureValue(s3.spies[spy.id]).currentMission).toBeNull();
    });

    it('clears infiltrationCityId and cityVisionTurnsLeft on recall and refuses captured or cooldown spies', () => {
      const stationed = makeTestSpy('spy-1', 'player', {
        status: 'stationed', targetCivId: 'ai-egypt', targetCityId: 'city-1',
        infiltrationCityId: 'city-1', cityVisionTurnsLeft: 4, position: { q: 5, r: 3 },
      });
      const recalled = recallSpy(addSpy(createEspionageCivState(), stationed), stationed.id);
      expect(fixtureValue(recalled.spies[stationed.id])).toMatchObject({
        status: 'idle',
        targetCivId: null,
        targetCityId: null,
        infiltrationCityId: null,
        cityVisionTurnsLeft: 0,
      });

      const captured = makeTestSpy('spy-cap', 'player', { status: 'captured', targetCivId: 'ai-egypt', targetCityId: 'city-1' });
      const capturedState = addSpy(createEspionageCivState(), captured);
      expect(recallSpy(capturedState, captured.id)).toBe(capturedState);

      const cooling = makeTestSpy('spy-cool', 'player', { status: 'cooldown', cooldownTurns: 10 });
      const coolingState = addSpy(createEspionageCivState(), cooling);
      expect(recallSpy(coolingState, cooling.id)).toBe(coolingState);
    });
  });

  describe('getSpySuccessChance', () => {
    it('returns base chance for 0 experience vs 0 counter-intel', () => {
      const chance = getSpySuccessChance(0, 0, 'gather_intel');
      expect(chance).toBeGreaterThan(0.5);
      expect(chance).toBeLessThanOrEqual(1);
    });

    it('higher experience increases success chance', () => {
      const low = getSpySuccessChance(10, 0, 'gather_intel');
      const high = getSpySuccessChance(80, 0, 'gather_intel');
      expect(high).toBeGreaterThan(low);
    });

    it('higher counter-intelligence decreases success chance', () => {
      const easy = getSpySuccessChance(50, 0, 'gather_intel');
      const hard = getSpySuccessChance(50, 80, 'gather_intel');
      expect(hard).toBeLessThan(easy);
    });

    it('scout_area has higher base chance than gather_intel', () => {
      const scout = getSpySuccessChance(0, 0, 'scout_area');
      const intel = getSpySuccessChance(0, 0, 'gather_intel');
      expect(scout).toBeGreaterThan(intel);
    });

    it('applies a modifierDelta and clamps the final chance to [0.05, 0.95]', () => {
      const boosted = getSpySuccessChance(0, 0, 'assassinate_advisor', undefined, 0.9);
      expect(boosted).toBe(0.95);
      const crushed = getSpySuccessChance(0, 0, 'assassinate_advisor', undefined, -0.9);
      expect(crushed).toBe(0.05);
    });
  });

  describe('getEspionageModifierBreakdown', () => {
    function makeModifierFixture() {
      let state = createNewGame(undefined, 'espionage-modifier-fixture', 'small');
      const targetCivId = Object.keys(state.civilizations).find(id => id !== 'player')!;
      const targetStartPos = fixtureValue(state.units[fixtureValue(fixtureValue(state.civilizations[targetCivId]).units[0])]).position;
      const targetCity = foundCity(targetCivId, targetStartPos, state.map, state.idCounters);
      state = {
        ...state,
        cities: { ...state.cities, [targetCity.id]: targetCity },
        civilizations: {
          ...state.civilizations,
          [targetCivId]: {
            ...fixtureValue(state.civilizations[targetCivId]),
            cities: [...fixtureValue(state.civilizations[targetCivId]).cities, targetCity.id],
          },
        },
      };
      return { state, targetCivId, targetCityId: targetCity.id };
    }

    it('offense: acting civ with diplomatic-networks gets +20% only against the target capital', () => {
      const { state, targetCivId, targetCityId } = makeModifierFixture();
      const withTech = {
        ...state,
        civilizations: {
          ...state.civilizations,
          player: {
            ...fixtureValue(state.civilizations.player),
            techState: { ...fixtureValue(state.civilizations.player).techState, completed: ['diplomatic-networks'] },
          },
        },
      };
      const atCapital = getEspionageModifierBreakdown(withTech, { actingCivId: 'player', targetCivId, targetCityId, missionType: 'gather_intel' });
      expect(atCapital.missionSuccessDelta).toBeCloseTo(0.20);

      const nonCapitalCity = { ...fixtureValue(state.cities[targetCityId]), id: 'non-capital-city' };
      const withExtraCity: GameState = {
        ...withTech,
        cities: { ...withTech.cities, 'non-capital-city': nonCapitalCity },
      };
      const elsewhere = getEspionageModifierBreakdown(withExtraCity, { actingCivId: 'player', targetCivId, targetCityId: 'non-capital-city', missionType: 'gather_intel' });
      expect(elsewhere.missionSuccessDelta).toBe(0);
    });

    it('defense: target civ with counter-espionage reduces the acting civ\'s success chance', () => {
      const { state, targetCivId, targetCityId } = makeModifierFixture();
      const withDefense = {
        ...state,
        civilizations: {
          ...state.civilizations,
          [targetCivId]: {
            ...fixtureValue(state.civilizations[targetCivId]),
            techState: { ...fixtureValue(state.civilizations[targetCivId]).techState, completed: ['counter-espionage'] },
          },
        },
      };
      const breakdown = getEspionageModifierBreakdown(withDefense, { actingCivId: 'player', targetCivId, targetCityId, missionType: 'gather_intel' });
      expect(breakdown.missionSuccessDelta).toBeCloseTo(-0.25);
    });

    it('a tech only affects its own side: acting civ having counter-espionage does not help its own offense', () => {
      const { state, targetCivId, targetCityId } = makeModifierFixture();
      const actingHasDefenseTech = {
        ...state,
        civilizations: {
          ...state.civilizations,
          player: {
            ...fixtureValue(state.civilizations.player),
            techState: { ...fixtureValue(state.civilizations.player).techState, completed: ['counter-espionage'] },
          },
        },
      };
      const breakdown = getEspionageModifierBreakdown(actingHasDefenseTech, { actingCivId: 'player', targetCivId, targetCityId, missionType: 'gather_intel' });
      expect(breakdown.missionSuccessDelta).toBe(0);
    });

    it('secret-police on the target contributes both a defense and a detection delta', () => {
      const { state, targetCivId, targetCityId } = makeModifierFixture();
      const withSecretPolice = {
        ...state,
        civilizations: {
          ...state.civilizations,
          [targetCivId]: {
            ...fixtureValue(state.civilizations[targetCivId]),
            techState: { ...fixtureValue(state.civilizations[targetCivId]).techState, completed: ['secret-police'] },
          },
        },
      };
      const breakdown = getEspionageModifierBreakdown(withSecretPolice, { actingCivId: 'player', targetCivId, targetCityId, missionType: 'gather_intel' });
      expect(breakdown.missionSuccessDelta).toBeCloseTo(-0.30);
      expect(breakdown.detectionDelta).toBeCloseTo(0.10);
    });

    function withCdcBuilding(state: GameState, targetCityId: string): GameState {
      return {
        ...state,
        cities: {
          ...state.cities,
          [targetCityId]: {
            ...fixtureValue(state.cities[targetCityId]),
            buildings: [...fixtureValue(state.cities[targetCityId]).buildings, 'cyber_defense_center'],
          },
        },
      };
    }

    it('cyber_defense_center building on the target city applies a generic defense delta', () => {
      const { state, targetCivId, targetCityId } = makeModifierFixture();
      const withCdc = withCdcBuilding(state, targetCityId);
      const breakdown = getEspionageModifierBreakdown(withCdc, { actingCivId: 'player', targetCivId, targetCityId, missionType: 'gather_intel' });
      expect(breakdown.missionSuccessDelta).toBeCloseTo(-0.15);
    });

    it('#1335: cyber_defense_center adds a scoped extra defense to satellite_surveillance and signals_intercept only', () => {
      const { state, targetCivId, targetCityId } = makeModifierFixture();
      const withCdc = withCdcBuilding(state, targetCityId);
      for (const missionType of ['satellite_surveillance', 'signals_intercept'] as const) {
        const breakdown = getEspionageModifierBreakdown(withCdc, { actingCivId: 'player', targetCivId, targetCityId, missionType });
        expect(breakdown.missionSuccessDelta).toBeCloseTo(-0.25);
      }
      // Unrelated missions keep only the generic -0.15 row.
      const unrelated = getEspionageModifierBreakdown(withCdc, { actingCivId: 'player', targetCivId, targetCityId, missionType: 'gather_intel' });
      expect(unrelated.missionSuccessDelta).toBeCloseTo(-0.15);
    });

    it('#1335: without cyber_defense_center the passive-intel missions get no defense', () => {
      const { state, targetCivId, targetCityId } = makeModifierFixture();
      for (const missionType of ['satellite_surveillance', 'signals_intercept'] as const) {
        const breakdown = getEspionageModifierBreakdown(state, { actingCivId: 'player', targetCivId, targetCityId, missionType });
        expect(breakdown.missionSuccessDelta).toBeCloseTo(0);
      }
    });

    it('#1335: the scoped defense lives in the shared breakdown, not a second probability path', () => {
      const { state, targetCivId, targetCityId } = makeModifierFixture();
      const withCdc = withCdcBuilding(state, targetCityId);
      const breakdown = getEspionageModifierBreakdown(withCdc, { actingCivId: 'player', targetCivId, targetCityId, missionType: 'satellite_surveillance' });
      expect(breakdown.parts.filter(part => part.label.includes('Cyber Defense Center'))).toHaveLength(2);
    });

    it('#1335: the canonical probability clamp still bounds a scoped defense roll', () => {
      const { state, targetCivId, targetCityId } = makeModifierFixture();
      const withCdc = withCdcBuilding(state, targetCityId);
      const breakdown = getEspionageModifierBreakdown(withCdc, { actingCivId: 'player', targetCivId, targetCityId, missionType: 'satellite_surveillance' });
      const floored = getSpySuccessChance(0, 100, 'satellite_surveillance', undefined, breakdown.missionSuccessDelta - 0.9);
      expect(floored).toBe(0.05);
    });

    it('#1335: the scoped defense changes only mission success, never detection (no new defender signal)', () => {
      const { state, targetCivId, targetCityId } = makeModifierFixture();
      const withCdc = withCdcBuilding(state, targetCityId);
      const without = getEspionageModifierBreakdown(state, { actingCivId: 'player', targetCivId, targetCityId, missionType: 'satellite_surveillance' });
      const defended = getEspionageModifierBreakdown(withCdc, { actingCivId: 'player', targetCivId, targetCityId, missionType: 'satellite_surveillance' });
      expect(defended.detectionDelta).toBe(0);
      expect(defended.detectionDelta).toBe(without.detectionDelta);
    });

    it('type level: actor/target roles cannot be passed as positional strings (#1022)', () => {
      // @ts-expect-error three same-typed ids are transposable; roles must be named (#1022)
      const positional: EspionageModifierQuery = ['player', 'ai-1', 'city-1'];
      expect(positional).toEqual(['player', 'ai-1', 'city-1']);
    });
  });
});

describe('satellite surveillance scoped defense — viewer safety (#1335)', () => {
  const defenderEspionageSurface: ViewerSurface<WorkingState, unknown> = {
    name: 'defender espionage state',
    project: (world, viewerId) => world.espionage?.[viewerId] ?? null,
  };

  function makeViewerFixture(): { world: GameState; attackerId: string; defenderId: string; defenderCityId: string } {
    let state = createNewGame(undefined, 'espionage-viewer-fixture', 'small');
    const attackerId = 'player';
    const defenderId = Object.keys(state.civilizations).find(id => id !== attackerId)!;
    const targetStartPos = fixtureValue(state.units[fixtureValue(fixtureValue(state.civilizations[defenderId]).units[0])]).position;
    const targetCity = foundCity(defenderId, targetStartPos, state.map, state.idCounters);
    state = {
      ...state,
      cities: { ...state.cities, [targetCity.id]: targetCity },
      civilizations: {
        ...state.civilizations,
        [defenderId]: {
          ...fixtureValue(state.civilizations[defenderId]),
          cities: [...fixtureValue(state.civilizations[defenderId]).cities, targetCity.id],
        },
      },
      espionage: {
        ...state.espionage!,
        [attackerId]: {
          ...fixtureValue(state.espionage![attackerId]),
          spies: {
            ...fixtureValue(state.espionage![attackerId]).spies,
            'spy-viewer': makeTestSpy('spy-viewer', attackerId, {
              status: 'stationed', targetCivId: defenderId, targetCityId: targetCity.id,
            }),
          },
        },
      },
    };
    return { world: state, attackerId, defenderId, defenderCityId: targetCity.id };
  }

  it('the defender cannot observe attacker-only facts, but does observe its own earned detection', () => {
    const { world, attackerId, defenderId, defenderCityId } = makeViewerFixture();
    expectViewerSafety(defenderEspionageSurface, {
      world,
      viewerId: defenderId,
      hidden: [{
        label: 'the watcher renames its spy and raises its experience (unearned by the defender)',
        apply: (w) => {
          const spy = owned(w.espionage, attackerId).spies['spy-viewer']!;
          spy.name = 'Renamed Watcher';
          spy.experience = 99;
        },
      }],
      earned: [{
        label: 'the defender records a detected threat in its own city',
        apply: (w) => {
          const esp = owned(w.espionage, defenderId);
          esp.detectedThreats = {
            ...(esp.detectedThreats ?? {}),
            'detected-1': { cityId: defenderCityId, foreignCivId: attackerId, detectedTurn: w.turn, expiresOnTurn: w.turn + 5 },
          };
        },
      }],
    });
  });
});

describe('missions', () => {
  beforeEach(() => {
  });

  describe('getAvailableMissions', () => {
    it('returns stage 1 missions when only espionage-scouting tech completed', () => {
      const completedTechs = ['espionage-scouting'];
      const missions = getAvailableMissions(completedTechs);
      expect(missions).toContain('scout_area');
      expect(missions).toContain('monitor_troops');
      expect(missions).not.toContain('gather_intel');
    });

    it('returns stage 1 + 2 missions when espionage-informants tech completed', () => {
      const completedTechs = ['espionage-scouting', 'espionage-informants'];
      const missions = getAvailableMissions(completedTechs);
      expect(missions).toContain('scout_area');
      expect(missions).toContain('gather_intel');
      expect(missions).toContain('identify_resources');
      expect(missions).toContain('monitor_diplomacy');
    });

    it('returns empty array with no espionage tech', () => {
      const missions = getAvailableMissions([]);
      expect(missions).toEqual([]);
    });

    it('digital-surveillance alone does not unlock any former Stage-5 missions', () => {
      const missions = getAvailableMissions(['digital-surveillance']);
      expect(missions).not.toContain('cyber_attack');
      expect(missions).not.toContain('misinformation_campaign');
      expect(missions).not.toContain('election_interference');
      expect(missions).not.toContain('satellite_surveillance');
    });

    it('cold-war-networks unlocks misinformation and election_interference only', () => {
      const missions = getAvailableMissions(['cold-war-networks']);
      expect(missions).toContain('misinformation_campaign');
      expect(missions).toContain('election_interference');
      expect(missions).not.toContain('satellite_surveillance');
      expect(missions).not.toContain('cyber_attack');
    });

    it('satellite-surveillance tech unlocks satellite_surveillance mission only', () => {
      const missions = getAvailableMissions(['satellite-surveillance']);
      expect(missions).toContain('satellite_surveillance');
      expect(missions).not.toContain('cyber_attack');
      expect(missions).not.toContain('misinformation_campaign');
    });

    it('cyber-intelligence unlocks cyber_attack only', () => {
      const missions = getAvailableMissions(['cyber-intelligence']);
      expect(missions).toContain('cyber_attack');
      expect(missions).not.toContain('misinformation_campaign');
      expect(missions).not.toContain('satellite_surveillance');
    });

    it('full era-10+ tech ladder unlocks all missions', () => {
      const missions = getAvailableMissions([
        'espionage-scouting', 'espionage-informants', 'spy-networks',
        'cryptography', 'cold-war-networks', 'satellite-surveillance', 'cyber-intelligence',
      ]);
      expect(missions).toContain('cyber_attack');
      expect(missions).toContain('misinformation_campaign');
      expect(missions).toContain('election_interference');
      expect(missions).toContain('satellite_surveillance');
    });
  });

  describe('startMission', () => {
    it('starts a mission on a stationed spy', () => {
      const spy = makeTestSpy('spy-1', 'player', {
        status: 'stationed', targetCivId: 'ai-egypt', targetCityId: 'city-1', position: { q: 5, r: 3 },
      });
      const s2 = addSpy(createEspionageCivState(), spy);
      const s3 = startMissionState(s2, spy.id, 'gather_intel');
      const missionSpy = s3.spies[spy.id];
      expect(fixtureValue(missionSpy).status).toBe('on_mission');
      expect(fixtureValue(missionSpy).currentMission).toMatchObject({ type: 'gather_intel' });
      expect(fixtureValue(missionSpy).currentMission!.type).toBe('gather_intel');
      expect(fixtureValue(missionSpy).currentMission!.turnsRemaining).toBe(3);
      expect(fixtureValue(missionSpy).currentMission!.turnsTotal).toBe(3);
    });

    it('refuses mission on idle spy', () => {
      const spy = makeTestSpy('spy-1', 'player');
      const s1 = addSpy(createEspionageCivState(), spy);
      expect(startMission(s1, spy.id, 'gather_intel')).toEqual({ ok: false, state: s1, reason: 'spy-not-stationed' });
    });

    it('allows remote cyber missions (cyber_attack) from an idle spy when a target is supplied', () => {
      const spy = makeTestSpy('spy-1', 'player');
      const s1 = addSpy(createEspionageCivState(), spy);

      const s2 = startMissionState(s1, spy.id, 'cyber_attack', undefined, 'ai-egypt', 'city-egypt-1');

      expect(fixtureValue(s2.spies[spy.id]).status).toBe('on_mission');
      expect(fixtureValue(s2.spies[spy.id]).currentMission?.type).toBe('cyber_attack');
      expect(fixtureValue(s2.spies[spy.id]).currentMission?.targetCivId).toBe('ai-egypt');
      expect(fixtureValue(s2.spies[spy.id]).currentMission?.targetCityId).toBe('city-egypt-1');
    });

    it('requires a target when starting a remote mission from an idle spy', () => {
      const spy = makeTestSpy('spy-1', 'player');
      const s1 = addSpy(createEspionageCivState(), spy);
      expect(startMission(s1, spy.id, 'cyber_attack')).toEqual({ ok: false, state: s1, reason: 'target-missing' });
    });
  });

  describe('getMissionDuration', () => {
    it('scout_area takes 1 turn', () => {
      expect(getMissionDuration('scout_area')).toBe(1);
    });

    it('identify_resources takes 4 turns', () => {
      expect(getMissionDuration('identify_resources')).toBe(4);
    });
  });

  describe('processSpyTurn', () => {
    it('decrements mission turns remaining', () => {
      const spy = makeTestSpy('spy-1', 'player', {
        status: 'stationed', targetCivId: 'ai-egypt', targetCityId: 'city-1', position: { q: 5, r: 3 },
      });
      const s2 = addSpy(createEspionageCivState(), spy);
      const s3 = startMissionState(s2, spy.id, 'gather_intel'); // 3 turns
      const { state: s4 } = processSpyTurn(s3, 'turn-seed-1');
      expect(fixtureValue(s4.spies[spy.id]).currentMission!.turnsRemaining).toBe(2);
      expect(fixtureValue(s4.spies[spy.id]).status).toBe('on_mission');
    });

    it('resolves mission when turns reach 0', () => {
      const spy = makeTestSpy('spy-1', 'player', {
        status: 'stationed', targetCivId: 'ai-egypt', targetCityId: 'city-1', position: { q: 5, r: 3 },
      });
      const s2 = addSpy(createEspionageCivState(), spy);
      const s3 = startMissionState(s2, spy.id, 'scout_area'); // 1 turn
      const changedAssignment = addSpy(s3, {
        ...fixtureValue(s3.spies[spy.id]), targetCivId: 'other-civ', targetCityId: 'other-city',
      });
      const { state: s4, events } = processSpyTurn(changedAssignment, 'turn-seed-1');
      expect(fixtureValue(s4.spies[spy.id])).toMatchObject({
        status: 'stationed', currentMission: null, targetCivId: 'ai-egypt', targetCityId: 'city-1',
      });
      expect(events).toEqual([{
        type: 'mission_succeeded', spyId: spy.id,
        mission: { type: 'scout_area', targetCivId: 'ai-egypt', targetCityId: 'city-1', turnsRemaining: 0, turnsTotal: 1 },
      }]);
      expect(processSpyTurn(s4, 'turn-seed-2').events).toEqual([]);
    });

    it('grants experience on successful mission', () => {
      const spy = makeTestSpy('spy-1', 'player', {
        status: 'stationed', targetCivId: 'ai-egypt', targetCityId: 'city-1', position: { q: 5, r: 3 },
      });
      const s2 = addSpy(createEspionageCivState(), spy);
      const s3 = startMissionState(s2, spy.id, 'scout_area');
      const { state: s4, events } = processSpyTurn(s3, 'success-seed');
      expect(events.map(e => e.type)).toContain('mission_succeeded');
      expect(fixtureValue(s4.spies[spy.id]).experience).toBeGreaterThan(0);
    });

    it('decrements cooldown on cooldown spies', () => {
      const spy = makeTestSpy('spy-1', 'player', { status: 'cooldown', cooldownTurns: 3 });
      const s1 = addSpy(createEspionageCivState(), spy);
      const { state: s2 } = processSpyTurn(s1, 'turn-seed');
      expect(fixtureValue(s2.spies[spy.id]).cooldownTurns).toBe(2);
    });

    it('transitions cooldown to idle when cooldown reaches 0', () => {
      const spy = makeTestSpy('spy-1', 'player', { status: 'cooldown', cooldownTurns: 1 });
      const s1 = addSpy(createEspionageCivState(), spy);
      const { state: s2 } = processSpyTurn(s1, 'turn-seed');
      expect(fixtureValue(s2.spies[spy.id]).status).toBe('idle');
      expect(fixtureValue(s2.spies[spy.id]).cooldownTurns).toBe(0);
    });

    it('does nothing for captured spies', () => {
      const spy = makeTestSpy('spy-1', 'player', { status: 'captured' });
      const s1 = addSpy(createEspionageCivState(), spy);
      const { state: s2 } = processSpyTurn(s1, 'turn-seed');
      expect(fixtureValue(s2.spies[spy.id]).status).toBe('captured');
    });

    it('reads target civ counter-intelligence from modifierContext and clears infiltration fields on expulsion', () => {
      const spy = makeTestSpy('spy-1', 'player', {
        status: 'stationed', targetCivId: 'ai-egypt', targetCityId: 'city-1',
        infiltrationCityId: 'city-1', cityVisionTurnsLeft: 5, position: { q: 5, r: 3 },
      });
      const attackerEsp = startMissionState(addSpy(createEspionageCivState(), spy), spy.id, 'scout_area');
      const makeCtx = (targetCi: number) => ({
        civId: 'player',
        gameState: {
          turn: 5,
          civilizations: {
            player: { id: 'player', cities: [], units: [], techState: { completed: [] } },
            'ai-egypt': { id: 'ai-egypt', cities: ['city-1'], units: [], techState: { completed: [] } },
          },
          cities: {
            'city-1': { id: 'city-1', owner: 'ai-egypt', position: { q: 5, r: 3 }, buildings: [] },
          },
          espionage: {
            player: attackerEsp,
            'ai-egypt': { ...createEspionageCivState(), counterIntelligence: { 'city-1': targetCi } },
          },
        } as unknown as GameState,
      });

      let zeroCiSuccesses = 0;
      let maxCiSuccesses = 0;
      let expelledSpy: ReturnType<typeof makeTestSpy> | null = null;
      for (let i = 0; i < 60; i++) {
        const low = processSpyTurn(attackerEsp, `ci-seed-${i}`, 1, makeCtx(0));
        if (low.events.some(e => e.type === 'mission_succeeded')) zeroCiSuccesses++;
        const high = processSpyTurn(attackerEsp, `ci-seed-${i}`, 1, makeCtx(100));
        if (high.events.some(e => e.type === 'mission_succeeded')) maxCiSuccesses++;
        if (!expelledSpy && high.events.some(e => e.type === 'spy_expelled')) {
          expelledSpy = fixtureValue(high.state.spies[spy.id]);
        }
      }

      expect(maxCiSuccesses).toBeLessThan(zeroCiSuccesses);
      expect(expelledSpy).toMatchObject({
        status: 'cooldown',
        targetCivId: null,
        targetCityId: null,
        infiltrationCityId: null,
        cityVisionTurnsLeft: 0,
      });
    });
  });
});

describe('resolveMissionResult', () => {
  function makeTestGameState(): WorkingState {
    return {
      turn: 10,
      era: 2,
      currentPlayer: 'player',
      gameOver: false,
      winner: null,
      map: { width: 10, height: 10, tiles: {}, wrapsHorizontally: false, rivers: [] },
      units: {},
      cities: {
        'city-egypt-1': {
          id: 'city-egypt-1', name: 'Thebes', owner: 'ai-egypt',
          position: { q: 5, r: 3 }, population: 5, food: 0, foodNeeded: 20,
          buildings: ['granary'], productionQueue: ['warrior'],
          productionProgress: 10, ownedTiles: [{ q: 5, r: 3 }, { q: 5, r: 4 }, { q: 6, r: 3 }],
          workedTiles: [], focus: 'balanced', maturity: 'outpost',
          grid: [[null]], gridSize: 3,
          unrestLevel: 0, unrestTurns: 0, spyUnrestBonus: 0,
        },
      },
      civilizations: {
        'ai-egypt': {
          id: 'ai-egypt', name: 'Egypt', color: '#c4a94d',
          isHuman: false, civType: 'egypt',
          cities: ['city-egypt-1'], units: ['unit-1'],
          techState: {
            completed: ['agriculture-farming', 'science-writing'],
            currentResearch: 'military-bronze-working',
            researchProgress: 30,
            researchQueue: [],
            trackPriorities: {} as any,
          },
          gold: 150,
          visibility: { tiles: {} },
          score: 100,
          diplomacy: {
            relationships: { player: -10 },
            treaties: [{ type: 'trade_agreement', civA: 'ai-egypt', civB: 'ai-rome', turnsRemaining: 5 }],
            events: [],
            atWarWith: [],
            treacheryScore: 0,
            vassalage: { overlord: null, vassals: [], protectionScore: 100, protectionTimers: [], peakCities: 0, peakMilitary: 0 },
          },
        },
      },
      barbarianCamps: {},
      minorCivs: {},
      tutorial: { active: false, currentStep: 'complete', completedSteps: [] },
      settings: { mapSize: 'small', soundEnabled: false, musicEnabled: false, musicVolume: 0, sfxVolume: 0, tutorialEnabled: false, advisorsEnabled: {} as any, councilTalkLevel: 'normal' },
      tribalVillages: {},
      discoveredWonders: {},
      wonderDiscoverers: {},
      embargoes: [],
      defensiveLeagues: [],
      idCounters: { nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 },
    } as WorkingState;
  }

  it('gather_intel reveals tech, gold, and treaties', () => {
    const gameState = makeTestGameState();
    const result = resolveMissionResult('gather_intel', 'ai-egypt', 'city-egypt-1', gameState, 'player', 'spy-1');
    expect(result.techProgress).toMatchObject({ currentResearch: 'military-bronze-working' });
    expect(result.techProgress!.completed).toContain('agriculture-farming');
    expect(result.techProgress!.currentResearch).toBe('military-bronze-working');
    expect(result.treasury).toBe(150);
    expect(result.treaties).toHaveLength(1);
  });

  it('identify_resources reveals resources in city territory', () => {
    const gameState = makeTestGameState();
    owned(gameState, 'map').tiles['5,4'] = {
      coord: { q: 5, r: 4 }, terrain: 'plains', elevation: 'lowland',
      resource: 'iron', improvement: 'none', owner: 'ai-egypt',
      improvementTurnsLeft: 0, hasRiver: false, wonder: null,
    };
    const result = resolveMissionResult('identify_resources', 'ai-egypt', 'city-egypt-1', gameState, 'player', 'spy-1');
    expect(result.resources).toEqual(['iron']);
  });

  it('monitor_diplomacy reveals relationships and trade partners', () => {
    const gameState = makeTestGameState();
    const result = resolveMissionResult('monitor_diplomacy', 'ai-egypt', 'city-egypt-1', gameState, 'player', 'spy-1');
    expect(result.relationships).toMatchObject({ player: -10 });
    expect(result.relationships!['player']).toBe(-10);
    expect(result.tradePartners).toEqual(['ai-rome']);
  });

  it('scout_area returns list of tiles to reveal', () => {
    const gameState = makeTestGameState();
    // Add some tiles near city
    owned(gameState, 'map').tiles['5,3'] = { coord: { q: 5, r: 3 }, terrain: 'plains', elevation: 'lowland', resource: null, improvement: 'none', owner: 'ai-egypt', improvementTurnsLeft: 0, hasRiver: false, wonder: null };
    owned(gameState, 'map').tiles['5,4'] = { coord: { q: 5, r: 4 }, terrain: 'plains', elevation: 'lowland', resource: null, improvement: 'none', owner: 'ai-egypt', improvementTurnsLeft: 0, hasRiver: false, wonder: null };
    const result = resolveMissionResult('scout_area', 'ai-egypt', 'city-egypt-1', gameState, 'player', 'spy-1');
    expect(result.tilesToReveal).toHaveLength(2);
  });

  it('monitor_troops returns units near the city', () => {
    const gameState = makeTestGameState();
    gameState.units['unit-1'] = {
      id: 'unit-1', type: 'warrior', owner: 'ai-egypt',
      position: { q: 5, r: 3 }, movementPointsLeft: 2,
      health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false,
    };
    const result = resolveMissionResult('monitor_troops', 'ai-egypt', 'city-egypt-1', gameState, 'player', 'spy-1');
    expect(result.nearbyUnits).toHaveLength(1);
    expect(fixtureValue(result.nearbyUnits![0]).type).toBe('warrior');
  });

  it('cyber_attack returns a production shutdown timer', () => {
    const gameState = makeTestGameState();
    const result = resolveMissionResult('cyber_attack', 'ai-egypt', 'city-egypt-1', gameState, 'player', 'spy-1');
    expect(result.productionDisabledTurns).toBe(3);
  });

  it('misinformation_campaign returns a bounded research penalty window', () => {
    const gameState = makeTestGameState();
    const result = resolveMissionResult('misinformation_campaign', 'ai-egypt', 'city-egypt-1', gameState, 'player', 'spy-1');
    expect(result.researchPenaltyTurns).toBe(10);
    expect(result.researchPenaltyMultiplier).toBe(0.2);
  });

  it('election_interference uses the approved stability-penalty simplification', () => {
    const gameState = makeTestGameState();
    const result = resolveMissionResult('election_interference', 'ai-egypt', 'city-egypt-1', gameState, 'player', 'spy-1');
    expect(result.stabilityPenaltyTurns).toBe(15);
    expect(result.unrestInjected).toBe(20);
  });

  it('satellite_surveillance grants territory vision instead of mutating target state directly', () => {
    const gameState = makeTestGameState();
    const result = resolveMissionResult('satellite_surveillance', 'ai-egypt', 'city-egypt-1', gameState, 'player', 'spy-1');
    expect(result.grantTerritoryVision).toBe(true);
  });

  describe('flip_loyalty (#524 MR2a)', () => {
    it('never flips a capital city (city-egypt-1 is ai-egypt.cities[0])', () => {
      const gameState = makeTestGameState();
      const result = resolveMissionResult('flip_loyalty', 'ai-egypt', 'city-egypt-1', gameState, 'player', 'spy-1');
      expect(result.flippedCityId).toBeUndefined();
      expect(result.flippedFromCivId).toBeUndefined();
    });

    it('flips a non-capital foreign city', () => {
      const gameState = makeTestGameState();
      gameState.cities['city-egypt-2'] = {
        ...fixtureValue(gameState.cities['city-egypt-1']),
        id: 'city-egypt-2', name: 'Memphis', position: { q: 8, r: 3 },
      };
      owned(gameState.civilizations, 'ai-egypt').cities = ['city-egypt-1', 'city-egypt-2'];
      const result = resolveMissionResult('flip_loyalty', 'ai-egypt', 'city-egypt-2', gameState, 'player', 'spy-1');
      expect(result.flippedCityId).toBe('city-egypt-2');
      expect(result.flippedFromCivId).toBe('ai-egypt');
    });

    it('does not fire against a city that already changed owner this turn', () => {
      const gameState = makeTestGameState();
      gameState.cities['city-egypt-2'] = {
        ...fixtureValue(gameState.cities['city-egypt-1']),
        id: 'city-egypt-2', name: 'Memphis', position: { q: 8, r: 3 }, owner: 'player',
      };
      owned(gameState.civilizations, 'ai-egypt').cities = ['city-egypt-1', 'city-egypt-2'];
      const result = resolveMissionResult('flip_loyalty', 'ai-egypt', 'city-egypt-2', gameState, 'player', 'spy-1');
      expect(result.flippedCityId).toBeUndefined();
    });

    // Review fix: a minor civ's only city has no state.civilizations entry (minor civs
    // live in state.minorCivs with a single cityId), so getCapitalCityId silently
    // returns null for it and the capital guard alone never blocked this. Without the
    // explicit civilizations-membership check, this would let flip_loyalty permanently
    // annex a minor civ's sole city and leave its MinorCivState dangling.
    it('never fires against a city owned by a non-civilizations owner (e.g. a minor civ)', () => {
      const gameState = makeTestGameState();
      gameState.cities['city-minor-1'] = {
        ...fixtureValue(gameState.cities['city-egypt-1']),
        id: 'city-minor-1', name: 'Petra', position: { q: 9, r: 3 }, owner: 'minor-nabatea',
      };
      const result = resolveMissionResult('flip_loyalty', 'minor-nabatea', 'city-minor-1', gameState, 'player', 'spy-1');
      expect(result.flippedCityId).toBeUndefined();
      expect(result.flippedFromCivId).toBeUndefined();
    });
  });
});

describe('flip_loyalty gating and end-to-end resolution (#524 MR2a)', () => {
  function makeFlipLoyaltyFixture() {
    let state = createNewGame(undefined, 'flip-loyalty-fixture', 'small');
    const targetCivId = Object.keys(state.civilizations).find(id => id !== 'player')!;
    const capitalStartPos = fixtureValue(state.units[fixtureValue(fixtureValue(state.civilizations[targetCivId]).units[0])]).position;
    const capital = foundCity(targetCivId, capitalStartPos, state.map, state.idCounters);
    const nonCapital = foundCity(
      targetCivId,
      { q: capitalStartPos.q + 6, r: capitalStartPos.r },
      state.map,
      state.idCounters,
    );
    state = {
      ...state,
      cities: { ...state.cities, [capital.id]: capital, [nonCapital.id]: nonCapital },
      civilizations: {
        ...state.civilizations,
        player: {
          ...fixtureValue(state.civilizations.player),
          techState: { ...fixtureValue(state.civilizations.player).techState, completed: ['propaganda'] },
        },
        [targetCivId]: {
          ...fixtureValue(state.civilizations[targetCivId]),
          cities: [capital.id, nonCapital.id],
        },
      },
      espionage: {
        player: {
          ...createEspionageCivState(),
          spies: {
            'spy-1': makeTestSpy('spy-1', 'player', {
              status: 'stationed', targetCivId, targetCityId: nonCapital.id,
              position: nonCapital.position,
            }),
          },
        },
        [targetCivId]: createEspionageCivState(),
      },
    };
    return { state, targetCivId, capitalId: capital.id, nonCapitalId: nonCapital.id };
  }

  it('propaganda gates flip_loyalty (unavailable without the tech, available with it)', () => {
    expect(getAvailableMissions([])).not.toContain('flip_loyalty');
    expect(getAvailableMissions(['propaganda'])).toContain('flip_loyalty');
  });

  it('flip_loyalty requires a placed (stationed) spy', () => {
    expect(missionRequiresPlacedSpy('flip_loyalty')).toBe(true);
  });

  it('a completed flip_loyalty mission transfers the non-capital city and records a bilateral grievance', () => {
    const { state: baseState, targetCivId, nonCapitalId } = makeFlipLoyaltyFixture();
    let succeeded = false;
    for (let turn = 1; turn <= 200 && !succeeded; turn++) {
      const state: GameState = {
        ...baseState,
        turn,
        espionage: {
          ...baseState.espionage!,
          player: {
            ...fixtureValue(baseState.espionage!.player),
            spies: {
              'spy-1': fixtureValue(startMissionState(fixtureValue(baseState.espionage!.player), 'spy-1', 'flip_loyalty').spies['spy-1']),
            },
          },
        },
      };
      // force resolution this turn by setting turnsRemaining to 1
      fixtureValue(owned(state.espionage, 'player').spies['spy-1']).currentMission!.turnsRemaining = 1;

      // Mirrors turn-manager.ts: espionage-system.ts cannot import
      // transferCapturedCityOwnership directly (import cycle through the cities context),
      // so the caller subscribes to 'espionage:city-flipped' and applies the transfer
      // immediately after processEspionageTurn returns.
      const bus = new EventBus();
      const pendingFlips: Array<{ civId: string; victimCivId: string; cityId: string }> = [];
      bus.on('espionage:city-flipped', evt => pendingFlips.push(evt));
      let result = published(bus, processEspionageTurn(state, transferCapturedCityOwnership));
      for (const flip of pendingFlips) {
        if (result.cities[flip.cityId]?.owner === flip.victimCivId) {
          result = transferCapturedCityOwnership(result, flip.cityId, flip.civId, result.turn);
        }
      }

      if (fixtureValue(result.cities[nonCapitalId]).owner === 'player') {
        succeeded = true;
        expect(pendingFlips).toHaveLength(1);
        expect(fixtureValue(result.civilizations.player).diplomacy.relationships[targetCivId]).toBeLessThanOrEqual(-30);
        expect(fixtureValue(result.civilizations[targetCivId]).diplomacy.relationships.player).toBeLessThanOrEqual(-30);
        expect(fixtureValue(result.civilizations.player).cities).toContain(nonCapitalId);
        expect(fixtureValue(result.civilizations[targetCivId]).cities).not.toContain(nonCapitalId);
      }
    }
    expect(succeeded).toBe(true);
  });

  it('never flips the target civ\'s capital, even across many resolution attempts', () => {
    const { state: baseState, capitalId } = makeFlipLoyaltyFixture();
    const stationed = fixtureValue(owned(baseState.espionage, 'player').spies['spy-1']);
    stationed.targetCityId = capitalId;
    stationed.infiltrationCityId = capitalId;
    stationed.position = fixtureValue(baseState.cities[capitalId]).position;
    for (let turn = 1; turn <= 200; turn++) {
      const state: GameState = {
        ...baseState,
        turn,
        espionage: {
          ...baseState.espionage!,
          player: {
            ...fixtureValue(baseState.espionage!.player),
            spies: {
              'spy-1': fixtureValue(startMissionState(fixtureValue(baseState.espionage!.player), 'spy-1', 'flip_loyalty').spies['spy-1']),
            },
          },
        },
      };
      fixtureValue(owned(state.espionage, 'player').spies['spy-1']).currentMission!.turnsRemaining = 1;

      const bus = new EventBus();
      const pendingFlips: Array<{ civId: string; victimCivId: string; cityId: string }> = [];
      bus.on('espionage:city-flipped', evt => pendingFlips.push(evt));
      const result = published(bus, processEspionageTurn(state));
      expect(pendingFlips).toHaveLength(0);
      expect(fixtureValue(result.cities[capitalId]).owner).not.toBe('player');
    }
  });

  it('owns the transfer itself: processEspionageTurn flips the city with no caller glue (#1201)', () => {
    // #1201: before this, the flip event was data and turn-manager.ts had to remember
    // to call transferCapturedCityOwnership afterwards. A caller that only ran the
    // espionage turn produced an event claiming a flip that never happened.
    const { state: baseState, nonCapitalId } = makeFlipLoyaltyFixture();
    let flippedByTurn = false;
    for (let turn = 1; turn <= 200 && !flippedByTurn; turn++) {
      const state: GameState = {
        ...baseState,
        turn,
        espionage: {
          ...baseState.espionage!,
          player: {
            ...fixtureValue(baseState.espionage!.player),
            spies: {
              'spy-1': fixtureValue(startMissionState(fixtureValue(baseState.espionage!.player), 'spy-1', 'flip_loyalty').spies['spy-1']),
            },
          },
        },
      };
      fixtureValue(owned(state.espionage, 'player').spies['spy-1']).currentMission!.turnsRemaining = 1;

      // Deliberately no caller-applied post-event glue: the espionage turn invokes
      // its injected transfer handler before emitting the city-flipped event.
      const result = processEspionageTurn(state, transferCapturedCityOwnership).state;
      if (fixtureValue(result.cities[nonCapitalId]).owner === 'player') flippedByTurn = true;
    }
    expect(flippedByTurn).toBe(true);
  });
});

describe('era 5 missions — intercept_courier and bribe_official (#442 MR1)', () => {
  it('black-chambers gates intercept_courier (unavailable without the tech, available with it)', () => {
    expect(getAvailableMissions([])).not.toContain('intercept_courier');
    expect(getAvailableMissions(['black-chambers'])).toContain('intercept_courier');
  });

  it('diplomatic-networks gates bribe_official (unavailable without the tech, available with it)', () => {
    expect(getAvailableMissions([])).not.toContain('bribe_official');
    expect(getAvailableMissions(['diplomatic-networks'])).toContain('bribe_official');
  });

  it('intercept_courier and bribe_official each require a placed (stationed) spy', () => {
    expect(missionRequiresPlacedSpy('intercept_courier')).toBe(true);
    expect(missionRequiresPlacedSpy('bribe_official')).toBe(true);
  });

  describe('resolveMissionResult — intercept_courier', () => {
    function makeRouteState(): GameState {
      let state = createNewGame(undefined, 'intercept-courier-fixture', 'small');
      const targetCivId = Object.keys(state.civilizations).find(id => id !== 'player')!;
      const startPos = fixtureValue(state.units[fixtureValue(fixtureValue(state.civilizations[targetCivId]).units[0])]).position;
      const city = foundCity(targetCivId, startPos, state.map, state.idCounters);
      const otherCity = foundCity(targetCivId, { q: startPos.q + 6, r: startPos.r }, state.map, state.idCounters);
      state = {
        ...state,
        cities: { ...state.cities, [city.id]: city, [otherCity.id]: otherCity },
        civilizations: {
          ...state.civilizations,
          [targetCivId]: { ...fixtureValue(state.civilizations[targetCivId]), cities: [city.id, otherCity.id] },
        },
        marketplace: {
          ...state.marketplace!,
          tradeRoutes: [
            { id: 'route-low', fromCityId: city.id, toCityId: otherCity.id, goldPerTrip: 20, turnsPerTrip: 4 },
            { id: 'route-high', fromCityId: otherCity.id, toCityId: city.id, goldPerTrip: 80, turnsPerTrip: 4 },
            { id: 'route-unrelated', fromCityId: otherCity.id, toCityId: otherCity.id, goldPerTrip: 999, turnsPerTrip: 4 },
          ],
        },
      };
      return { state, targetCivId, cityId: city.id, otherCityId: otherCity.id } as unknown as GameState & {
        targetCivId: string; cityId: string; otherCityId: string;
      };
    }

    it('picks the highest-value route touching the target city, ignoring unrelated routes', () => {
      const fixture = makeRouteState() as any;
      const result = resolveMissionResult(
        'intercept_courier', fixture.targetCivId, fixture.cityId, fixture.state, 'player', 'spy-1',
      );
      expect(result.interceptedRouteId).toBe('route-high');
      expect(result.interceptedFromCityId).toBe(fixture.otherCityId);
      expect(result.interceptedToCityId).toBe(fixture.cityId);
    });

    it('has no effect when the target city has no active trade route', () => {
      const fixture = makeRouteState() as any;
      fixture.state.marketplace.tradeRoutes = [];
      const result = resolveMissionResult(
        'intercept_courier', fixture.targetCivId, fixture.cityId, fixture.state, 'player', 'spy-1',
      );
      expect(result.interceptedRouteId).toBeUndefined();
    });

    it('has no effect when the target city no longer belongs to the named target civ', () => {
      const fixture = makeRouteState() as any;
      const result = resolveMissionResult(
        'intercept_courier', 'someone-else', fixture.cityId, fixture.state, 'player', 'spy-1',
      );
      expect(result.interceptedRouteId).toBeUndefined();
    });
  });

  describe('resolveMissionResult — bribe_official', () => {
    it('steals 15% of the target treasury, uncapped case', () => {
      const state = { civilizations: { rival: { gold: 100 } }, cities: {} } as unknown as GameState;
      const result = resolveMissionResult('bribe_official', 'rival', 'city-x', state, 'player', 'spy-1');
      expect(result.bribedGoldAmount).toBe(15);
    });

    it('caps the theft at 200 gold regardless of a larger treasury', () => {
      const state = { civilizations: { rival: { gold: 100000 } }, cities: {} } as unknown as GameState;
      const result = resolveMissionResult('bribe_official', 'rival', 'city-x', state, 'player', 'spy-1');
      expect(result.bribedGoldAmount).toBe(200);
    });

    it('has no effect against a civ with no gold', () => {
      const state = { civilizations: { rival: { gold: 0 } }, cities: {} } as unknown as GameState;
      const result = resolveMissionResult('bribe_official', 'rival', 'city-x', state, 'player', 'spy-1');
      expect(result.bribedGoldAmount).toBeUndefined();
    });
  });

  describe('intercept_courier end-to-end resolution', () => {
    function makeCourierFixture() {
      let state = createNewGame(undefined, 'intercept-courier-e2e', 'small');
      const targetCivId = Object.keys(state.civilizations).find(id => id !== 'player')!;
      const startPos = fixtureValue(state.units[fixtureValue(fixtureValue(state.civilizations[targetCivId]).units[0])]).position;
      const city = foundCity(targetCivId, startPos, state.map, state.idCounters);
      const otherCity = foundCity(targetCivId, { q: startPos.q + 6, r: startPos.r }, state.map, state.idCounters);
      state = {
        ...state,
        cities: { ...state.cities, [city.id]: city, [otherCity.id]: otherCity },
        civilizations: {
          ...state.civilizations,
          [targetCivId]: { ...fixtureValue(state.civilizations[targetCivId]), cities: [city.id, otherCity.id] },
        },
        marketplace: {
          ...state.marketplace!,
          tradeRoutes: [
            { id: 'route-only', fromCityId: city.id, toCityId: otherCity.id, goldPerTrip: 40, turnsPerTrip: 4 },
          ],
        },
        espionage: {
          player: {
            ...createEspionageCivState(),
            spies: {
              'spy-1': makeTestSpy('spy-1', 'player', {
                status: 'stationed', targetCivId, targetCityId: city.id, position: city.position,
              }),
            },
          },
          [targetCivId]: createEspionageCivState(),
        },
      };
      return { state, targetCivId, cityId: city.id };
    }

    it('emits espionage:courier-intercepted with the severed route on success, mirroring the turn-manager removal glue', () => {
      const { state: baseState, targetCivId } = makeCourierFixture();
      let succeeded = false;
      for (let turn = 1; turn <= 200 && !succeeded; turn++) {
        const state: GameState = {
          ...baseState,
          turn,
          espionage: {
            ...baseState.espionage!,
            player: {
              ...fixtureValue(baseState.espionage!.player),
              spies: {
                'spy-1': fixtureValue(startMissionState(fixtureValue(baseState.espionage!.player), 'spy-1', 'intercept_courier').spies['spy-1']),
              },
            },
          },
        };
        fixtureValue(owned(state.espionage, 'player').spies['spy-1']).currentMission!.turnsRemaining = 1;

        const bus = new EventBus();
        const pendingIntercepts: Array<{ civId: string; targetCivId: string; routeId: string }> = [];
        bus.on('espionage:courier-intercepted', evt => pendingIntercepts.push(evt));
        let result = published(bus, processEspionageTurn(state, transferCapturedCityOwnership));
        // Mirrors turn-manager.ts's removeRouteById glue (same import-cycle reason as
        // flip_loyalty's transferCapturedCityOwnership above).
        for (const intercept of pendingIntercepts) {
          result = {
            ...result,
            marketplace: {
              ...result.marketplace!,
              tradeRoutes: result.marketplace!.tradeRoutes.filter(r => r.id !== intercept.routeId),
            },
          };
        }

        if (pendingIntercepts.length > 0) {
          succeeded = true;
          expect(pendingIntercepts).toHaveLength(1);
          expect(fixtureValue(pendingIntercepts[0]).targetCivId).toBe(targetCivId);
          expect(fixtureValue(pendingIntercepts[0]).civId).toBe('player');
          expect(result.marketplace!.tradeRoutes.find(r => r.id === 'route-only')).toBeUndefined();
        }
      }
      expect(succeeded).toBe(true);
    });

    it('owns the route removal itself: processEspionageTurn severs the route with no caller glue (#1201)', () => {
      const { state: baseState } = makeCourierFixture();
      let removedByTurn = false;
      for (let turn = 1; turn <= 200 && !removedByTurn; turn++) {
        const state: GameState = {
          ...baseState,
          turn,
          espionage: {
            ...baseState.espionage!,
            player: {
              ...fixtureValue(baseState.espionage!.player),
              spies: {
                'spy-1': fixtureValue(startMissionState(fixtureValue(baseState.espionage!.player), 'spy-1', 'intercept_courier').spies['spy-1']),
              },
            },
          },
        };
        fixtureValue(owned(state.espionage, 'player').spies['spy-1']).currentMission!.turnsRemaining = 1;

        // No caller-applied removeRouteById here: the espionage turn owns the removal.
        const result = processEspionageTurn(state).state;
        if (!result.marketplace!.tradeRoutes.some(r => r.id === 'route-only')) removedByTurn = true;
      }
      expect(removedByTurn).toBe(true);
    });
  });

  describe('bribe_official end-to-end resolution', () => {
    function makeBribeFixture() {
      let state = createNewGame(undefined, 'bribe-official-e2e', 'small');
      const targetCivId = Object.keys(state.civilizations).find(id => id !== 'player')!;
      const startPos = fixtureValue(state.units[fixtureValue(fixtureValue(state.civilizations[targetCivId]).units[0])]).position;
      const city = foundCity(targetCivId, startPos, state.map, state.idCounters);
      state = {
        ...state,
        cities: { ...state.cities, [city.id]: city },
        civilizations: {
          ...state.civilizations,
          player: { ...fixtureValue(state.civilizations.player), gold: 0 },
          [targetCivId]: { ...fixtureValue(state.civilizations[targetCivId]), cities: [city.id], gold: 100 },
        },
        espionage: {
          player: {
            ...createEspionageCivState(),
            spies: {
              'spy-1': makeTestSpy('spy-1', 'player', {
                status: 'stationed', targetCivId, targetCityId: city.id, position: city.position,
              }),
            },
          },
          [targetCivId]: createEspionageCivState(),
        },
      };
      return { state, targetCivId };
    }

    it('transfers 15% of the target treasury to the acting civ on success', () => {
      const { state: baseState, targetCivId } = makeBribeFixture();
      let succeeded = false;
      for (let turn = 1; turn <= 200 && !succeeded; turn++) {
        const state: GameState = {
          ...baseState,
          turn,
          espionage: {
            ...baseState.espionage!,
            player: {
              ...fixtureValue(baseState.espionage!.player),
              spies: {
                'spy-1': fixtureValue(startMissionState(fixtureValue(baseState.espionage!.player), 'spy-1', 'bribe_official').spies['spy-1']),
              },
            },
          },
        };
        fixtureValue(owned(state.espionage, 'player').spies['spy-1']).currentMission!.turnsRemaining = 1;

        const bus = new EventBus();
        const result = published(bus, processEspionageTurn(state));

        if (fixtureValue(result.civilizations.player).gold > 0) {
          succeeded = true;
          expect(fixtureValue(result.civilizations.player).gold).toBe(15);
          expect(fixtureValue(result.civilizations[targetCivId]).gold).toBe(85);
        }
      }
      expect(succeeded).toBe(true);
    });
  });
});

describe('era 8-9 missions — expose_scandal and signals_intercept (#442 MR2)', () => {
  it('disinformation-bureau gates expose_scandal (unavailable without the tech, available with it)', () => {
    expect(getAvailableMissions([])).not.toContain('expose_scandal');
    expect(getAvailableMissions(['disinformation-bureau'])).toContain('expose_scandal');
  });

  it('counterintelligence gates signals_intercept (unavailable without the tech, available with it)', () => {
    expect(getAvailableMissions([])).not.toContain('signals_intercept');
    expect(getAvailableMissions(['counterintelligence'])).toContain('signals_intercept');
  });

  it('expose_scandal requires a placed (stationed) spy; signals_intercept is remote-capable', () => {
    expect(missionRequiresPlacedSpy('expose_scandal')).toBe(true);
    expect(missionRequiresPlacedSpy('signals_intercept')).toBe(false);
  });

  describe('resolveMissionResult — expose_scandal', () => {
    function makeTreatyState(): GameState {
      return {
        civilizations: {
          rome: {
            gold: 0,
            diplomacy: {
              treaties: [
                { type: 'alliance', civA: 'rome', civB: 'carthage', turnsRemaining: -1 },
                { type: 'trade_agreement', civA: 'egypt', civB: 'rome', turnsRemaining: -1 },
                { type: 'non_aggression_pact', civA: 'rome', civB: 'player', turnsRemaining: -1 },
              ],
            },
          },
          carthage: {},
          egypt: {},
          player: {},
        },
        cities: {},
      } as unknown as GameState;
    }

    it('exposes every other civ with an active treaty against the target', () => {
      const state = makeTreatyState();
      const result = resolveMissionResult('expose_scandal', 'rome', 'city-x', state, 'player', 'spy-1');
      expect(result.exposedPartnerCivIds).toEqual(['carthage', 'egypt']);
    });

    it('excludes the spying civ itself from the exposed partner list', () => {
      const state = makeTreatyState();
      const result = resolveMissionResult('expose_scandal', 'rome', 'city-x', state, 'player', 'spy-1');
      expect(result.exposedPartnerCivIds).not.toContain('player');
    });

    it('has no effect against a civ with no treaties (other than with the spying civ)', () => {
      const state = makeTreatyState();
      ownedDiplomacy(owned(state.civilizations, 'rome')).treaties = [
        { type: 'non_aggression_pact', civA: 'rome', civB: 'player', turnsRemaining: -1 },
      ];
      const result = resolveMissionResult('expose_scandal', 'rome', 'city-x', state, 'player', 'spy-1');
      expect(result.exposedPartnerCivIds).toBeUndefined();
    });

    it('caps the exposed partner list at 4', () => {
      const state = makeTreatyState();
      ownedDiplomacy(owned(state.civilizations, 'rome')).treaties = ['a', 'b', 'c', 'd', 'e', 'f'].map(id => ({
        type: 'non_aggression_pact' as const, civA: 'rome', civB: id, turnsRemaining: -1,
      }));
      for (const id of ['a', 'b', 'c', 'd', 'e', 'f']) {
        (state.civilizations as any)[id] = {};
      }
      const result = resolveMissionResult('expose_scandal', 'rome', 'city-x', state, 'player', 'spy-1');
      expect(result.exposedPartnerCivIds).toHaveLength(4);
    });

    it('ignores treaty partners that are not real civilizations (e.g. minor civs)', () => {
      const state = makeTreatyState();
      ownedDiplomacy(owned(state.civilizations, 'rome')).treaties = [
        { type: 'non_aggression_pact', civA: 'rome', civB: 'minor-nabatea', turnsRemaining: -1 },
      ];
      const result = resolveMissionResult('expose_scandal', 'rome', 'city-x', state, 'player', 'spy-1');
      expect(result.exposedPartnerCivIds).toBeUndefined();
    });

    it('excludes eliminated treaty partners and eliminated culprits from scandal partner selection', () => {
      const state = makeTreatyState();
      (state.civilizations as any).carthage = { isEliminated: true };
      const partial = resolveMissionResult('expose_scandal', 'rome', 'city-x', state, 'player', 'spy-1');
      expect(partial.exposedPartnerCivIds).toEqual(['egypt']);

      (state.civilizations as any).rome = { ...state.civilizations.rome, isEliminated: true };
      const deadCulprit = resolveMissionResult('expose_scandal', 'rome', 'city-x', state, 'player', 'spy-1');
      expect(deadCulprit.exposedPartnerCivIds).toBeUndefined();
    });
  });

  describe('resolveMissionResult — signals_intercept', () => {
    it('reports every unit owned by the target civ, empire-wide, ignoring distance', () => {
      const state = {
        civilizations: { rome: {} },
        units: {
          'u1': { type: 'warrior', owner: 'rome', position: { q: 0, r: 0 }, health: 100 },
          'u2': { type: 'archer', owner: 'rome', position: { q: 40, r: 40 }, health: 60 },
          'u3': { type: 'warrior', owner: 'player', position: { q: 1, r: 1 }, health: 100 },
        },
        cities: {},
      } as unknown as GameState;
      const result = resolveMissionResult('signals_intercept', 'rome', 'city-x', state, 'player', 'spy-1');
      expect(result.nearbyUnits).toHaveLength(2);
      expect(result.nearbyUnits!.map(u => u.type).sort()).toEqual(['archer', 'warrior']);
    });

    it('has no effect against a civ that does not exist', () => {
      const state = { civilizations: {}, units: {}, cities: {} } as unknown as GameState;
      const result = resolveMissionResult('signals_intercept', 'nobody', 'city-x', state, 'player', 'spy-1');
      expect(result.nearbyUnits).toBeUndefined();
    });
  });

  describe('expose_scandal end-to-end resolution', () => {
    function makeScandalFixture() {
      let state = createNewGame(undefined, 'expose-scandal-e2e', 'small');
      const targetCivId = Object.keys(state.civilizations).find(id => id !== 'player')!;
      const startPos = fixtureValue(state.units[fixtureValue(fixtureValue(state.civilizations[targetCivId]).units[0])]).position;
      const city = foundCity(targetCivId, startPos, state.map, state.idCounters);
      state = {
        ...state,
        cities: { ...state.cities, [city.id]: city },
        civilizations: {
          ...state.civilizations,
          [targetCivId]: {
            ...fixtureValue(state.civilizations[targetCivId]),
            cities: [city.id],
            diplomacy: {
              ...fixtureValue(state.civilizations[targetCivId]).diplomacy,
              treaties: [
                { type: 'trade_agreement' as const, civA: targetCivId, civB: 'third-civ', turnsRemaining: -1 },
              ],
            },
          },
          'third-civ': {
            ...fixtureValue(state.civilizations.player),
            id: 'third-civ',
            name: 'Third Civ',
            diplomacy: { ...createDiplomacyState([targetCivId, 'third-civ', 'player'], 'third-civ') },
          },
        },
        espionage: {
          player: {
            ...createEspionageCivState(),
            spies: {
              'spy-1': makeTestSpy('spy-1', 'player', {
                status: 'stationed', targetCivId, targetCityId: city.id, position: city.position,
              }),
            },
          },
          [targetCivId]: createEspionageCivState(),
          'third-civ': createEspionageCivState(),
        },
      };
      return { state, targetCivId };
    }

    it('applies the bilateral relationship penalty between the target and each exposed partner', () => {
      const { state: baseState, targetCivId } = makeScandalFixture();
      const beforeRelationship = fixtureValue(baseState.civilizations[targetCivId]).diplomacy.relationships['third-civ'] ?? 0;
      let succeeded = false;
      for (let turn = 1; turn <= 200 && !succeeded; turn++) {
        const state: GameState = {
          ...baseState,
          turn,
          espionage: {
            ...baseState.espionage!,
            player: {
              ...fixtureValue(baseState.espionage!.player),
              spies: {
                'spy-1': fixtureValue(startMissionState(fixtureValue(baseState.espionage!.player), 'spy-1', 'expose_scandal').spies['spy-1']),
              },
            },
          },
        };
        fixtureValue(owned(state.espionage, 'player').spies['spy-1']).currentMission!.turnsRemaining = 1;

        const bus = new EventBus();
        const pendingExposures: Array<{ civId: string; targetCivId: string; partnerCivIds: string[] }> = [];
        bus.on('espionage:scandal-exposed', evt => pendingExposures.push(evt));
        const result = published(bus, processEspionageTurn(state));

        if (pendingExposures.length > 0) {
          succeeded = true;
          expect(fixtureValue(pendingExposures[0]).partnerCivIds).toContain('third-civ');
          expect(fixtureValue(result.civilizations[targetCivId]).diplomacy.relationships['third-civ']).toBeLessThan(beforeRelationship);
          expect(fixtureValue(result.civilizations['third-civ']).diplomacy.relationships[targetCivId]).toBeLessThan(0);
        }
      }
      expect(succeeded).toBe(true);
    });
  });

  describe('signals_intercept end-to-end resolution', () => {
    function makeSignalsFixture() {
      let state = createNewGame(undefined, 'signals-intercept-e2e', 'small');
      const targetCivId = Object.keys(state.civilizations).find(id => id !== 'player')!;
      const targetUnitId = fixtureValue(state.civilizations[targetCivId]).units[0];
      const startPos = fixtureValue(state.units[fixtureValue(targetUnitId)]).position;
      const city = foundCity(targetCivId, startPos, state.map, state.idCounters);
      state = {
        ...state,
        cities: { ...state.cities, [city.id]: city },
        civilizations: {
          ...state.civilizations,
          [targetCivId]: { ...fixtureValue(state.civilizations[targetCivId]), cities: [city.id] },
        },
      };
      return {
        state: {
          ...state,
          espionage: {
            player: {
              ...createEspionageCivState(),
              spies: {
                'spy-1': makeTestSpy('spy-1', 'player', {
                  status: 'idle', targetCivId, targetCityId: null,
                }),
              },
            },
            [targetCivId]: createEspionageCivState(),
          },
        },
        targetCivId,
        targetUnitId,
      };
    }

    it('persists the latest snapshot on the acting civ\'s own EspionageCivState (so it can be rendered)', () => {
      const { state: baseState, targetCivId } = makeSignalsFixture();
      // signals_intercept is remote-capable, so 'stationed' isn't required — but
      // startMission still needs an explicit target since spy.targetCivId/targetCityId
      // are both null on this idle spy.
      const capitalCityId = Object.keys(baseState.cities).find(id => fixtureValue(baseState.cities[id]).owner === targetCivId)!;
      let succeeded = false;
      for (let turn = 1; turn <= 200 && !succeeded; turn++) {
        const state: GameState = {
          ...baseState,
          turn,
          espionage: {
            ...baseState.espionage!,
            player: {
              ...baseState.espionage!.player,
              spies: {
                'spy-1': fixtureValue(startMissionState(
                  baseState.espionage!.player, 'spy-1', 'signals_intercept', undefined, targetCivId, capitalCityId,
                ).spies['spy-1']),
              },
            },
          },
        };
        fixtureValue(owned(state.espionage, 'player').spies['spy-1']).currentMission!.turnsRemaining = 1;

        const bus = new EventBus();
        const result = published(bus, processEspionageTurn(state));
        const snapshot = fixtureValue(result.espionage!.player).signalsIntelligence?.[targetCivId];

        if (snapshot) {
          succeeded = true;
          expect(snapshot.turn).toBe(turn);
          expect(snapshot.units.length).toBeGreaterThan(0);
        }
      }
      expect(succeeded).toBe(true);
    });
  });
});

// Post-#442 audit fix: monitor_troops/gather_intel/identify_resources/monitor_diplomacy
// already computed a real MissionResult in resolveMissionResult (see the fixed-shape
// unit tests above), but the result was discarded after espionage:mission-succeeded
// fired — no handler anywhere ever read it. This block mirrors the "signals_intercept
// end-to-end resolution" pattern above (same 200-turn success-hunting loop, since
// success is a genuine probabilistic roll) for the four missions that were fixed to
// match.
describe('informational mission report persistence (post-#442 audit fix)', () => {
  function makeInformationalMissionFixture() {
    let state = createNewGame(undefined, 'informational-mission-e2e', 'small');
    const targetCivId = Object.keys(state.civilizations).find(id => id !== 'player')!;
    const targetUnitId = fixtureValue(state.civilizations[targetCivId]).units[0];
    const startPos = fixtureValue(state.units[fixtureValue(targetUnitId)]).position;
    const city = foundCity(targetCivId, startPos, state.map, state.idCounters);
    const resourceTileKey = `${startPos.q},${startPos.r}`;
    const existingTile = state.map.tiles[resourceTileKey];
    state = {
      ...state,
      map: {
        ...state.map,
        tiles: {
          ...state.map.tiles,
          [resourceTileKey]: {
            ...(existingTile ?? {
              coord: startPos, terrain: 'plains', elevation: 'lowland', improvement: 'none',
              owner: targetCivId, improvementTurnsLeft: 0, hasRiver: false, wonder: null,
            }),
            resource: 'iron',
          },
        },
      },
      cities: {
        ...state.cities,
        [city.id]: { ...city, ownedTiles: [startPos] },
      },
      civilizations: {
        ...state.civilizations,
        [targetCivId]: {
          ...fixtureValue(state.civilizations[targetCivId]),
          cities: [city.id],
          gold: 250,
          diplomacy: {
            ...fixtureValue(state.civilizations[targetCivId]).diplomacy,
            treaties: [
              { type: 'trade_agreement' as const, civA: targetCivId, civB: 'third-civ', turnsRemaining: -1 },
            ],
          },
        },
        'third-civ': {
          ...fixtureValue(state.civilizations.player),
          id: 'third-civ',
          name: 'Third Civ',
          diplomacy: { ...createDiplomacyState([targetCivId, 'third-civ', 'player'], 'third-civ') },
        },
      },
      espionage: {
        player: {
          ...createEspionageCivState(),
          spies: {
            'spy-1': makeTestSpy('spy-1', 'player', {
              status: 'stationed', targetCivId, targetCityId: city.id, position: city.position,
            }),
          },
        },
        [targetCivId]: createEspionageCivState(),
        'third-civ': createEspionageCivState(),
      },
    };
    return { state, targetCivId, cityId: city.id };
  }

  type Acquired = { civId: string; spyId: string; missionType: SpyMissionType; targetCivId: string };

  function runUntil(
    baseState: GameState,
    missionType: SpyMissionType,
    wants: (acquired: Acquired[], failed: boolean) => boolean,
  ): { state: GameState; acquired: Acquired[]; failed: boolean } | null {
    for (let turn = 1; turn <= 200; turn++) {
      const state: GameState = {
        ...baseState,
        turn,
        espionage: {
          ...baseState.espionage!,
          player: {
            ...fixtureValue(baseState.espionage!.player),
            spies: {
              'spy-1': fixtureValue(startMissionState(fixtureValue(baseState.espionage!.player), 'spy-1', missionType).spies['spy-1']),
            },
          },
        },
      };
      fixtureValue(owned(state.espionage, 'player').spies['spy-1']).currentMission!.turnsRemaining = 1;

      const bus = new EventBus();
      const acquired: Acquired[] = [];
      let failed = false;
      bus.on('espionage:intel-report-acquired', evt => acquired.push(evt));
      bus.on('espionage:spy-captured', () => { failed = true; });
      bus.on('espionage:spy-expelled', () => { failed = true; });
      const result = published(bus, processEspionageTurn(state));
      if (wants(acquired, failed)) return { state: result, acquired, failed };
    }
    return null;
  }

  it('monitor_troops persists a troop report on the attacker only and notifies the attacker', () => {
    const { state: baseState, targetCivId, cityId } = makeInformationalMissionFixture();
    const outcome = runUntil(baseState, 'monitor_troops', acquired => acquired.length > 0);
    expect(outcome?.acquired).toHaveLength(1);
    const report = fixtureValue(outcome!.state.espionage!.player).troopObservations?.[cityId];
    expect(report?.targetCivId).toBe(targetCivId);
    expect(report!.units.length).toBeGreaterThan(0);
    expect(outcome!.acquired).toEqual([
      { civId: 'player', spyId: 'spy-1', missionType: 'monitor_troops', targetCivId },
    ]);
    // Privacy: the target civ's own EspionageCivState must never receive a copy of the
    // attacker's report -- it belongs exclusively to the spying civ.
    expect(fixtureValue(outcome!.state.espionage![targetCivId]).troopObservations ?? {}).toEqual({});
  });

  it('gather_intel persists a civ intelligence report on the attacker only', () => {
    const { state: baseState, targetCivId } = makeInformationalMissionFixture();
    const outcome = runUntil(baseState, 'gather_intel', acquired => acquired.length > 0);
    expect(outcome?.acquired).toHaveLength(1);
    const report = fixtureValue(outcome!.state.espionage!.player).intelReports?.[targetCivId];
    expect(report?.treasury).toBe(250);
    expect(report!.treaties).toHaveLength(1);
    expect(report!.completedTechCount).toBe(
      fixtureValue(outcome!.state.civilizations[targetCivId]).techState.completed.length,
    );
    expect(fixtureValue(outcome!.state.espionage![targetCivId]).intelReports ?? {}).toEqual({});
  });

  it('records the filtered Domination political snapshot before notifying gather_intel success', () => {
    const { state: baseState, targetCivId } = makeInformationalMissionFixture();
    owned(baseState.civilizations, 'player').knownCivilizations = [targetCivId];
    owned(baseState.civilizations, targetCivId).knownCivilizations = ['player'];
    const outcome = runUntil(baseState, 'gather_intel', acquired => acquired.length > 0);

    expect(outcome?.acquired).toHaveLength(1);
    expect(outcome!.state.dominationIntel?.player?.reportsByContenderId[targetCivId]).toMatchObject({
      contenderId: targetCivId,
      observedTurn: outcome!.state.turn,
    });
    expect(outcome!.state.dominationIntel?.[targetCivId]).toBeUndefined();
  });

  it('identify_resources persists a resource report on the attacker only', () => {
    const { state: baseState, targetCivId, cityId } = makeInformationalMissionFixture();
    const outcome = runUntil(baseState, 'identify_resources', acquired => acquired.length > 0);
    expect(outcome?.acquired).toHaveLength(1);
    const report = fixtureValue(outcome!.state.espionage!.player).resourceReports?.[cityId];
    expect(report?.targetCivId).toBe(targetCivId);
    expect(report!.resources).toContain('iron');
    expect(fixtureValue(outcome!.state.espionage![targetCivId]).resourceReports ?? {}).toEqual({});
  });

  it('monitor_diplomacy persists a diplomacy report on the attacker only', () => {
    const { state: baseState, targetCivId } = makeInformationalMissionFixture();
    const outcome = runUntil(baseState, 'monitor_diplomacy', acquired => acquired.length > 0);
    expect(outcome?.acquired).toHaveLength(1);
    const report = fixtureValue(outcome!.state.espionage!.player).diplomacyReports?.[targetCivId];
    expect(report?.tradePartners).toContain('third-civ');
    expect(fixtureValue(outcome!.state.espionage![targetCivId]).diplomacyReports ?? {}).toEqual({});
  });

  it('a failed mission never creates a report or fires the intel-acquired notification', () => {
    const { state: baseState, cityId } = makeInformationalMissionFixture();
    const outcome = runUntil(baseState, 'monitor_troops', (acquired, failed) => failed && acquired.length === 0);
    expect(outcome?.failed).toBe(true);
    expect(fixtureValue(outcome!.state.espionage!.player).troopObservations?.[cityId]).toBeUndefined();
    expect(outcome!.acquired).toHaveLength(0);
  });

  // Regression guard (see end-to-end-wiring.md "Espionage informational missions"): this
  // is the exact bug class this MR fixed — resolveMissionResult computing a real payload
  // that only ever reached the unlistened espionage:mission-succeeded event and was then
  // discarded. Every currently-known informational mission must observably persist a
  // report on the acting civ's own EspionageCivState. If a future mission is added to
  // this list without wiring persistence, this test fails loudly instead of shipping a
  // silent dead end.
  const INFORMATIONAL_MISSION_REPORT_FIELD = {
    monitor_troops: 'troopObservations',
    gather_intel: 'intelReports',
    identify_resources: 'resourceReports',
    monitor_diplomacy: 'diplomacyReports',
    signals_intercept: 'signalsIntelligence',
  } as const satisfies Partial<Record<SpyMissionType, keyof EspionageCivState>>;

  it.each(Object.entries(INFORMATIONAL_MISSION_REPORT_FIELD))(
    '%s: a successful resolution is observably persisted on the acting civ\'s EspionageCivState (not silently discarded)',
    (missionType, reportField) => {
      const { state: baseState } = makeInformationalMissionFixture();
      let found: Record<string, unknown> | undefined;
      for (let turn = 1; turn <= 200 && !found; turn++) {
        const state: GameState = {
          ...baseState,
          turn,
          espionage: {
            ...baseState.espionage!,
            player: {
              ...fixtureValue(baseState.espionage!.player),
              spies: {
                'spy-1': fixtureValue(startMissionState(fixtureValue(baseState.espionage!.player), 'spy-1', missionType as SpyMissionType).spies['spy-1']),
              },
            },
          },
        };
        fixtureValue(owned(state.espionage, 'player').spies['spy-1']).currentMission!.turnsRemaining = 1;
        const result = processEspionageTurn(state).state;
        const report = fixtureValue(result.espionage!.player)[reportField as keyof EspionageCivState] as Record<string, unknown> | undefined;
        if (report && Object.keys(report).length > 0) found = report;
      }
      expect(Object.keys(found ?? {}).length).toBeGreaterThan(0);
    },
  );

  // Stronger completeness guard, added after being pressed on "does this actually
  // prevent a *future* mission from repeating this bug": the it.each above only proves
  // the 5 currently-known informational missions stay wired — it says nothing about a
  // brand-new 6th one, because it only iterates a manually-maintained list. This test
  // closes that gap using a genuinely zero-maintenance enumeration: MISSION_BASE_SUCCESS
  // is a real `: Record<OffensiveMissionType, number> =` type annotation (not an `as`
  // cast, which does NOT force exhaustiveness -- converting these tables surfaced a real
  // pre-existing gap, see that export's comment), so TypeScript itself refuses to compile
  // if a new SpyMissionType is added without an entry there. Object.keys(...) is
  // therefore guaranteed to include every mission that will ever exist, automatically,
  // forever -- no one has to remember to update this test's inputs, only its
  // classification. A new mission lands in neither list below until a human explicitly
  // decides which one it belongs in.
  const HANDLED_WITHOUT_A_REPORT: SpyMissionType[] = [
    'scout_area', 'steal_tech', 'sabotage_production', 'incite_unrest',
    'assassinate_advisor', 'forge_documents', 'fund_rebels', 'arms_smuggling',
    'flip_loyalty', 'cyber_attack', 'misinformation_campaign', 'election_interference',
    'satellite_surveillance', 'sabotage_relief', 'intercept_courier', 'bribe_official',
    'expose_scandal',
  ];

  it('every mission that flows through the offensive resolution pipeline is explicitly classified', () => {
    const allOffensiveMissions = Object.keys(MISSION_BASE_SUCCESS) as SpyMissionType[];
    const persistsReport = Object.keys(INFORMATIONAL_MISSION_REPORT_FIELD) as SpyMissionType[];

    const overlap = persistsReport.filter(m => HANDLED_WITHOUT_A_REPORT.includes(m));
    expect(overlap).toEqual([]);

    const classified = new Set([...persistsReport, ...HANDLED_WITHOUT_A_REPORT]);
    const unclassified = allOffensiveMissions.filter(m => !classified.has(m));
    expect(unclassified).toEqual([]);

    // And the reverse: nothing in either list should be a name that no longer exists
    // (e.g. after a mission is renamed or removed), which would silently hide a real gap.
    const stale = [...classified].filter(m => !allOffensiveMissions.includes(m));
    expect(stale).toEqual([]);
  });
});

describe('espionage diplomatic consequences', () => {
  describe('handleSpyExpelled', () => {
    it('reduces relationship between spy owner and detecting civ', () => {
      const dipState = createDiplomacyState(['player', 'ai-egypt'], 'ai-egypt');
      const updated = handleSpyExpelled(dipState, 'player', 10);
      expect(updated.relationships['player']).toBeLessThan(0);
    });

    it('adds a diplomatic event for expulsion', () => {
      const dipState = createDiplomacyState(['player', 'ai-egypt'], 'ai-egypt');
      const updated = handleSpyExpelled(dipState, 'player', 10);
      expect(updated.events.length).toBe(1);
      expect(fixtureValue(updated.events[0]).type).toBe('spy_expelled');
    });
  });

  describe('handleSpyCaptured', () => {
    it('reduces relationship more severely than expulsion', () => {
      const dipState = createDiplomacyState(['player', 'ai-egypt'], 'ai-egypt');
      const expelled = handleSpyExpelled(dipState, 'player', 10);
      const captured = handleSpyCaptured(
        createDiplomacyState(['player', 'ai-egypt'], 'ai-egypt'),
        'player', 10,
      );
      expect(captured.relationships['player']).toBeLessThan(fixtureValue(expelled.relationships['player']));
    });

    it('adds a diplomatic event for capture', () => {
      const dipState = createDiplomacyState(['player', 'ai-egypt'], 'ai-egypt');
      const updated = handleSpyCaptured(dipState, 'player', 10);
      expect(updated.events.some(e => e.type === 'spy_captured')).toBe(true);
    });
  });

  describe('counter-intelligence', () => {
    it('setCounterIntelligence updates city CI score', () => {
      let state: EspionageCivState = createEspionageCivState();
      state = setCounterIntelligence(state, 'city-1', 50);
      expect(state.counterIntelligence['city-1']).toBe(50);
    });

    it('CI score clamps to 0-100', () => {
      let state: EspionageCivState = createEspionageCivState();
      state = setCounterIntelligence(state, 'city-1', 150);
      expect(state.counterIntelligence['city-1']).toBe(100);
      state = setCounterIntelligence(state, 'city-1', -10);
      expect(state.counterIntelligence['city-1']).toBe(0);
    });

    it('security-bureau CI fade triggers on signals-intelligence, not cyber-warfare', () => {
      const base = createEspionageCivState();
      const city = { buildings: ['security-bureau'] };

      // Currently: cyber-warfare triggers the fade → gives 15. After fix: should give 30.
      const withCyberWarfare = applyBuildingCI('city-1', city, base, ['cyber-warfare']);
      // Currently: signals-intelligence does NOT trigger fade → gives 30. After fix: should give 15.
      const withSignalsIntel = applyBuildingCI('city-1', city, base, ['signals-intelligence']);
      // Neither tech: always full bonus (unchanged).
      const withNeither = applyBuildingCI('city-1', city, base, []);

      expect(withCyberWarfare.counterIntelligence['city-1']).toBe(30);   // fails until Task 4
      expect(withSignalsIntel.counterIntelligence['city-1']).toBe(15);   // fails until Task 4
      expect(withNeither.counterIntelligence['city-1']).toBe(30);
    });
  });

  describe('double agents', () => {
    it('turns a captured spy into a false-intel asset for the captor', () => {
      const spy = makeTestSpy('spy-1', 'player', { status: 'captured' });
      const espionage = {
        player: addSpy(createEspionageCivState(), spy),
        'ai-egypt': createEspionageCivState(),
      };

      const turned = turnCapturedSpy(espionage, { captorId: 'ai-egypt', spyOwner: 'player', spyId: spy.id });

      expect(fixtureValue(fixtureValue(turned.player).spies[spy.id]).turnedBy).toBe('ai-egypt');
      expect(fixtureValue(fixtureValue(turned.player).spies[spy.id]).feedsFalseIntel).toBe(true);
      expect(fixtureValue(fixtureValue(turned.player).spies[spy.id]).status).toBe('stationed');
    });

    it('a debrief that exposes a turned spy clears its false-intel state', () => {
      const spy = makeTestSpy('spy-1', 'player', { status: 'stationed', turnedBy: 'ai-egypt', feedsFalseIntel: true, debriefUntilTurn: 5 });
      const updated = addSpy(createEspionageCivState(), spy);

      const verified = finishDebrief(updated, spy.id, 5, 0).state;

      expect(fixtureValue(verified.spies[spy.id]).turnedBy).toBeUndefined();
      expect(fixtureValue(verified.spies[spy.id]).feedsFalseIntel).toBe(false);
    });

    it('records detected threat intel for the captor when a spy is turned', () => {
      const spy = makeTestSpy('spy-1', 'player', {
        status: 'captured', targetCivId: 'ai-egypt', targetCityId: 'city-egypt-1',
      });
      const espionage = {
        player: addSpy(createEspionageCivState(), spy),
        'ai-egypt': createEspionageCivState(),
      };

      const turned = turnCapturedSpy(espionage, { captorId: 'ai-egypt', spyOwner: 'player', spyId: spy.id, turn: 12 });

      expect(fixtureValue(turned['ai-egypt']).detectedThreats?.[spy.id]).toEqual({
        cityId: 'city-egypt-1',
        foreignCivId: 'player',
        detectedTurn: 12,
        expiresOnTurn: 17,
      });
    });

    it('type level: turn-captured command names its roles and requires captor (#1022)', () => {
      // @ts-expect-error captorId/spyOwner/spyId must be named, not positional (#1022)
      const positional: TurnCapturedSpyCommand = ['ai-egypt', 'player', 'spy-1'];
      // @ts-expect-error captorId is required (#1022)
      const missingCaptor: TurnCapturedSpyCommand = { spyOwner: 'player', spyId: 'spy-1' };
      expect(positional).toEqual(['ai-egypt', 'player', 'spy-1']);
      expect(missingCaptor).toEqual({ spyOwner: 'player', spyId: 'spy-1' });
    });
  });

  it('wakanda gains faster spy growth from successful operations compared to a non-wakanda civ', () => {
    function makeEspionageFixture(playerCivType: string): WorkingState {
      return {
        turn: 12,
        era: 2,
        currentPlayer: 'player',
        gameOver: false,
        winner: null,
        map: { width: 4, height: 4, tiles: {}, wrapsHorizontally: false, rivers: [] },
        units: {},
        cities: {
          'city-player-1': {
            id: 'city-player-1', name: 'Capital', owner: 'player', position: { q: 0, r: 0 }, population: 4,
            food: 0, foodNeeded: 20, buildings: [], productionQueue: [], productionProgress: 0,
            ownedTiles: [{ q: 0, r: 0 }], workedTiles: [], focus: 'balanced', maturity: 'outpost', grid: [[null]], gridSize: 3, unrestLevel: 0, unrestTurns: 0, spyUnrestBonus: 0,
          },
          'city-rival-1': {
            id: 'city-rival-1', name: 'Rival City', owner: 'rival', position: { q: 1, r: 1 }, population: 4,
            food: 0, foodNeeded: 20, buildings: [], productionQueue: [], productionProgress: 0,
            ownedTiles: [{ q: 1, r: 1 }], workedTiles: [], focus: 'balanced', maturity: 'outpost', grid: [[null]], gridSize: 3, unrestLevel: 0, unrestTurns: 0, spyUnrestBonus: 0,
          },
        },
        civilizations: {
          player: {
            id: 'player', name: 'Player', color: '#4a90d9', isHuman: true, civType: playerCivType,
            cities: ['city-player-1'], units: [],
            techState: { completed: ['spy-networks'], currentResearch: null, researchProgress: 0, researchQueue: [], trackPriorities: {} as any },
            gold: 0, visibility: { tiles: {} }, knownCivilizations: ['rival'], score: 0,
            diplomacy: createDiplomacyState(['player', 'rival'], 'player'),
          },
          rival: {
            id: 'rival', name: 'Rival', color: '#d94a4a', isHuman: false, civType: 'rome',
            cities: ['city-rival-1'], units: [],
            techState: { completed: [], currentResearch: null, researchProgress: 0, researchQueue: [], trackPriorities: {} as any },
            gold: 0, visibility: { tiles: {} }, knownCivilizations: ['player'], score: 0,
            diplomacy: createDiplomacyState(['player', 'rival'], 'rival'),
          },
        },
        barbarianCamps: {},
        minorCivs: {},
        tutorial: { active: false, currentStep: 'complete', completedSteps: [] },
        settings: { mapSize: 'small', soundEnabled: false, musicEnabled: false, musicVolume: 0, sfxVolume: 0, tutorialEnabled: false, advisorsEnabled: {} as any, councilTalkLevel: 'normal', customCivilizations: [] },
        tribalVillages: {},
        discoveredWonders: {},
        wonderDiscoverers: {},
        embargoes: [],
        defensiveLeagues: [],
        idCounters: { nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 },
        espionage: {
          player: {
            spies: {
              'spy-1': {
                id: 'spy-1',
                owner: 'player',
                name: 'Agent Echo',
                unitType: 'spy_scout',
                targetCivId: 'rival',
                targetCityId: 'city-rival-1',
                position: { q: 1, r: 1 },
                status: 'on_mission',
                experience: 50,
                currentMission: {
                  type: 'monitor_diplomacy',
                  turnsRemaining: 1,
                  turnsTotal: 1,
                  targetCivId: 'rival',
                  targetCityId: 'city-rival-1',
                },
                cooldownTurns: 0,
                promotion: 'handler',
                promotionAvailable: false,
                feedsFalseIntel: false,
              },
            },
            maxSpies: 1,
            counterIntelligence: {},
          },
          rival: createEspionageCivState(),
        },
      } as WorkingState;
    }

    let baselineResult: GameState | null = null;
    let wakandaResult: GameState | null = null;

    for (let turn = 12; turn < 40; turn++) {
      const baselineState = makeEspionageFixture('rome');
      const wakandaState = makeEspionageFixture('wakanda');
      baselineState.turn = turn;
      wakandaState.turn = turn;
      const baselineAttempt = processEspionageTurn(baselineState).state;
      const wakandaAttempt = processEspionageTurn(wakandaState).state;
      const baselineSpy = fixtureValue(baselineAttempt.espionage?.player).spies['spy-1'];
      const wakandaSpy = fixtureValue(wakandaAttempt.espionage?.player).spies['spy-1'];
      if (baselineSpy?.status === 'stationed' && wakandaSpy?.status === 'stationed') {
        baselineResult = baselineAttempt;
        wakandaResult = wakandaAttempt;
        break;
      }
    }

    expect(fixtureValue(fixtureValue(baselineResult?.espionage?.player).spies['spy-1']).status).toBe('stationed');
    expect(fixtureValue(fixtureValue(wakandaResult?.espionage?.player).spies['spy-1']).status).toBe('stationed');

    const baselineGain = fixtureValue(fixtureValue(baselineResult!.espionage!.player).spies['spy-1']).experience - 50;
    const wakandaGain = fixtureValue(fixtureValue(wakandaResult!.espionage!.player).spies['spy-1']).experience - 50;

    expect(wakandaGain).toBeGreaterThan(baselineGain);
    expect(wakandaGain - baselineGain).toBe(10);
  });
});

describe('core type additions MR1', () => {
  it('spy_scout is a valid UnitType', () => {
    const t: import('@/core/types').UnitType = 'spy_scout';
    expect(t).toBe('spy_scout');
  });

  it('SpyStatus does not include traveling (movement is now physical)', () => {
    const validStatuses: import('@/core/types').SpyStatus[] = ['idle','stationed','embedded','on_mission','cooldown','captured','interrogated'];
    expect(validStatuses).not.toContain('traveling');
  });

  it('DisguiseType union is defined', () => {
    const d: import('@/core/types').DisguiseType = 'barbarian';
    expect(d).toBe('barbarian');
  });
});

describe('spy unit definitions', () => {
  const SPY_TYPES = ['spy_scout','spy_informant','spy_agent','spy_operative','spy_intelligence_officer','spy_station_chief','spy_hacker'] as const;

  for (const t of SPY_TYPES) {
    it(`UNIT_DEFINITIONS has entry for ${t}`, async () => {
      const { UNIT_DEFINITIONS } = await import('@/domain/roster/unit-definitions.catalog');
      expect(UNIT_DEFINITIONS[t].type).toBe(t);
    });
    it(`UNIT_DESCRIPTIONS has entry for ${t}`, async () => {
      const { UNIT_DESCRIPTIONS } = await import('@/domain/roster/unit-descriptions.catalog');
      expect(UNIT_DESCRIPTIONS[t]).toMatch(/\S/);
    });
  }

  it('spy_scout is in TRAINABLE_UNITS with espionage-scouting', async () => {
    const { TRAINABLE_UNITS } = await import('@/domain/production/trainable-units.catalog');
    const e = TRAINABLE_UNITS.find(u => u.type === 'spy_scout')!;
    expect(e.techRequired).toBe('espionage-scouting');
    expect(e.obsoletedByTech).toBe('espionage-informants');
  });

  it('spy_informant is obsoleted by spy-networks', async () => {
    const { TRAINABLE_UNITS } = await import('@/domain/production/trainable-units.catalog');
    const e = TRAINABLE_UNITS.find(u => u.type === 'spy_informant')!;
    expect(e.obsoletedByTech).toBe('spy-networks');
  });

  it('getTrainableUnitsForCiv hides spy_scout when espionage-informants researched', async () => {
    const { getTrainableUnitsForCiv } = await import('@/domain/cities');
    const visible = getTrainableUnitsForCiv(['espionage-scouting','espionage-informants']);
    const types = visible.map(u => u.type);
    expect(types).not.toContain('spy_scout');
    expect(types).toContain('spy_informant');
  });
});

interface Fixture { base: WorkingState; attackerId: string; targetId: string; cityId: string }

/** A stationed spy of `player` inside a city of another civ. Nobody is at war: that is the point of the characterization test. */
function makeFixture(seed: string, queue: string[] = ['warrior']): Fixture {
  let state = createNewGame(undefined, seed, 'small');
  const attackerId = 'player';
  const targetId = Object.keys(state.civilizations).find(id => id !== attackerId)!;
  const startPos = fixtureValue(state.units[fixtureValue(fixtureValue(state.civilizations[targetId]).units[0])]).position;
  const city = { ...foundCity(targetId, startPos, state.map, state.idCounters), productionQueue: queue };
  state = {
    ...state,
    cities: { ...state.cities, [city.id]: city },
    civilizations: {
      ...state.civilizations,
      [targetId]: { ...fixtureValue(state.civilizations[targetId]), cities: [city.id], gold: 200 },
    },
    espionage: {
      ...state.espionage,
      [attackerId]: {
        ...createEspionageCivState(),
        spies: { 'spy-1': makeTestSpy('spy-1', attackerId, { status: 'stationed', targetCivId: targetId, targetCityId: city.id, position: city.position }) },
      },
      [targetId]: createEspionageCivState(),
    },
  };
  return { base: workingStateOf(state), attackerId, targetId, cityId: city.id };
}

function withMission(fixture: Fixture, mission: SpyMissionType, turn: number): GameState {
  const esp = draftOf(startMissionState(fixtureValue(fixture.base.espionage![fixture.attackerId]), 'spy-1', mission));
  fixtureValue(esp.spies['spy-1']).currentMission!.turnsRemaining = 1;
  return { ...fixture.base, turn, espionage: { ...fixture.base.espionage, [fixture.attackerId]: esp } };
}

/** Runs the real espionage turn across seeds until the mission lands; returns the result and every operation event it emitted. */
function runUntilLanded(fixture: Fixture, mission: SpyMissionType) {
  for (let turn = 1; turn <= 300; turn++) {
    const bus = new EventBus();
    const landed: OperationLandedEvent[] = [];
    bus.on('espionage:operation-landed', e => landed.push(e));
    const state = published(bus, processEspionageTurn(withMission(fixture, mission, turn)));
    if (landed.length > 0) return { state, landed, turn };
  }
  return null;
}

describe('hostile operation notices (#419)', () => {
  it('restores an infiltrated agent to its original station after remote success', () => {
    const fixture = makeFixture('remote-restore');
    const spy = fixtureValue(owned(fixture.base.espionage, fixture.attackerId).spies['spy-1']);
    const target = fixtureValue(fixture.base.cities[fixture.cityId]);
    const station = { ...target, id: 'original-station' };
    fixture.base.cities[station.id] = station;
    owned(fixture.base.civilizations, fixture.targetId).cities.push(station.id);
    spy.infiltrationCityId = station.id;
    const outcome = runUntilLanded(fixture, 'cyber_attack');
    expect(outcome?.state.cities[fixture.cityId]?.productionDisabledTurns).toBe(3);
    expect(outcome?.state.espionage?.[fixture.attackerId]?.spies['spy-1']).toMatchObject({
      status: 'stationed', targetCityId: station.id, targetCivId: station.owner,
    });
  });

  it('a successful remote operation does not station the agent in the attacked city', () => {
    const fixture = makeFixture('remote-no-infiltration');
    const spy = fixtureValue(owned(fixture.base.espionage, fixture.attackerId).spies['spy-1']);
    spy.status = 'idle';
    spy.position = null;
    const outcome = runUntilLanded(fixture, 'cyber_attack');
    expect(outcome?.state.cities[fixture.cityId]?.productionDisabledTurns).toBe(3);
    expect(outcome?.state.espionage?.[fixture.attackerId]?.spies['spy-1']).toMatchObject({
      status: 'idle', targetCityId: null, targetCivId: null, currentMission: null,
    });
  });

  it('characterization: a hostile mission lands with no war and no relationship requirement', () => {
    const fixture = makeFixture('incident-no-war');
    expect(fixtureValue(fixture.base.civilizations[fixture.attackerId]).diplomacy.atWarWith).toEqual([]);
    const outcome = runUntilLanded(fixture, 'cyber_attack');
    expect(outcome?.state.cities[fixture.cityId]?.productionDisabledTurns).toBe(3);
  });

  it('cyber_attack announces the real lockout exactly once and only after it is applied', () => {
    const fixture = makeFixture('incident-cyber');
    const outcome = runUntilLanded(fixture, 'cyber_attack')!;
    expect(outcome.landed).toHaveLength(1);
    expect(outcome.landed[0]).toEqual({
      civId: fixture.attackerId, targetCivId: fixture.targetId, missionType: 'cyber_attack',
      cityId: fixture.cityId, effect: { kind: 'production-lockout', turns: 3 },
    });
    expect(fixtureValue(outcome.state.cities[fixture.cityId]).productionDisabledTurns).toBe(3);
  });

  it('misinformation_campaign states the real research penalty and is not city-scoped', () => {
    const fixture = makeFixture('incident-misinfo');
    const outcome = runUntilLanded(fixture, 'misinformation_campaign')!;
    expect(outcome.landed[0]!.cityId).toBeNull();
    expect(outcome.landed[0]!.effect).toEqual({ kind: 'research-penalty', turns: 10, percent: 20 });
    expect(fixtureValue(outcome.state.civilizations[fixture.targetId]).researchPenaltyTurns).toBe(10);
  });

  it('announces nothing when the operation changed nothing (sabotage on an empty queue)', () => {
    const fixture = makeFixture('incident-empty', []);
    const bus = new EventBus();
    const landed: unknown[] = [];
    bus.on('espionage:operation-landed', e => landed.push(e));
    for (let turn = 1; turn <= 120; turn++) published(bus, processEspionageTurn(withMission(fixture, 'sabotage_production', turn)));
    expect(landed).toEqual([]);
  });

  it('does not announce a failed attempt', () => {
    const fixture = makeFixture('incident-fail');
    let sawFailure = false;
    for (let turn = 1; turn <= 300; turn++) {
      const bus = new EventBus();
      const landed: unknown[] = [];
      bus.on('espionage:operation-landed', e => landed.push(e));
      const result = published(bus, processEspionageTurn(withMission(fixture, 'cyber_attack', turn)));
      // A failed mission ends in capture or expulsion; the spy is no longer simply 'stationed'.
      const status = fixtureValue(result.espionage![fixture.attackerId]).spies['spy-1']?.status;
      if (status === 'captured' || status === 'cooldown') { sawFailure = true; expect(landed).toEqual([]); }
    }
    expect(sawFailure).toBe(true);
  });

  it('adds no state: the notice is an event only, so the resulting game state is identical with or without a listener (no save change)', () => {
    const fixture = makeFixture('incident-no-state');
    for (let turn = 1; turn <= 60; turn++) {
      const quiet = processEspionageTurn(withMission(fixture, 'cyber_attack', turn)).state;
      const heard = new EventBus();
      heard.on('espionage:operation-landed', () => {});
      const listened = published(heard, processEspionageTurn(withMission(fixture, 'cyber_attack', turn)));
      assertSimulationEquivalent(listened, quiet);
    }
  });

  it('only the five disruption missions are announced; intel missions are not', () => {
    expect(['cyber_attack', 'misinformation_campaign', 'sabotage_production', 'steal_tech', 'incite_unrest'].every(m => isOperationMission(m as SpyMissionType))).toBe(true);
    expect(isOperationMission('gather_intel')).toBe(false);
    expect(isOperationMission('expose_scandal')).toBe(false);
    expect(buildOperationEffect('steal_tech', {})).toBeNull();
    expect(buildOperationEffect('cyber_attack', {})).toBeNull();
  });
});

describe('attribution tiers (#419)', () => {
  function attrFixture() {
    const fixture = makeFixture('incident-attr');
    const event = { civId: fixture.attackerId, targetCivId: fixture.targetId, cityId: fixture.cityId };
    return { ...fixture, event };
  }

  it('is unknown with no evidence', () => {
    const { base, event, targetId } = attrFixture();
    expect(getOperationAttribution(base, targetId, event)).toBe('unknown');
  });

  it('is suspected with an embedded counter-spy in the struck city', () => {
    const { base, event, targetId, cityId } = attrFixture();
    const state: GameState = {
      ...base,
      espionage: { ...base.espionage, [targetId]: { ...createEspionageCivState(), spies: { 'cs-1': makeTestSpy('cs-1', targetId, { status: 'embedded', targetCityId: cityId }) } } },
    };
    expect(getOperationAttribution(state, targetId, event)).toBe('suspected');
  });

  it('is confirmed by a detected threat, and by a captured spy, but not by an expired threat or another city', () => {
    const { base, event, targetId, attackerId, cityId } = attrFixture();
    const withThreat = (cid: string, expires: number): GameState => ({
      ...base,
      espionage: { ...base.espionage, [targetId]: { ...createEspionageCivState(), detectedThreats: { t1: { cityId: cid, foreignCivId: attackerId, detectedTurn: 1, expiresOnTurn: expires } } } },
    });
    expect(getOperationAttribution(withThreat(cityId, base.turn + 5), targetId, event)).toBe('confirmed');
    expect(getOperationAttribution(withThreat(cityId, base.turn - 1), targetId, event)).toBe('unknown');
    expect(getOperationAttribution(withThreat('some-other-city', base.turn + 5), targetId, event)).toBe('unknown');
    const captured: GameState = {
      ...base,
      espionage: { ...fixtureValue(base.espionage), [attackerId]: { ...fixtureValue(base.espionage![attackerId]), spies: { 'spy-1': makeTestSpy('spy-1', attackerId, { status: 'captured', targetCivId: targetId, targetCityId: cityId }) } } },
    };
    expect(getOperationAttribution(captured, targetId, event)).toBe('confirmed');
  });

  it('does not confirm from the attacker\'s captured spy in a different city', () => {
    const { base, event, targetId, attackerId } = attrFixture();
    const state: GameState = {
      ...base,
      espionage: {
        ...fixtureValue(base.espionage),
        [attackerId]: {
          ...fixtureValue(base.espionage![attackerId]),
          spies: {
            'spy-1': makeTestSpy('spy-1', attackerId, {
              status: 'captured',
              targetCivId: targetId,
              targetCityId: 'different-city',
            }),
          },
        },
      },
    };
    expect(getOperationAttribution(state, targetId, event)).toBe('unknown');
  });

  it('a third civ and the attacker itself earn nothing', () => {
    const { base, event, targetId, attackerId } = attrFixture();
    const state: GameState = {
      ...base,
      espionage: { ...base.espionage, [targetId]: { ...createEspionageCivState(), detectedThreats: { t1: { cityId: event.cityId, foreignCivId: attackerId, detectedTurn: 1, expiresOnTurn: base.turn + 5 } } } },
    };
    const third = Object.keys(state.civilizations).find(id => id !== attackerId && id !== targetId) ?? 'third-civ';
    expect(getOperationAttribution(state, third, event)).toBe('unknown');
    expect(getOperationAttribution(state, attackerId, event)).toBe('unknown');
  });
});

describe('notices as delivered (#419)', () => {
  function deliver(state: GameState, event: OperationLandedEvent) {
    const calls: Array<{ civId: string; message: string; type: string }> = [];
    routeOperationLanded(state, event, (civId, message, type) => { calls.push({ civId, message, type }); });
    return calls;
  }

  it('tells the attacker it worked and the victim what happened, each exactly once', () => {
    const { base, attackerId, targetId, cityId } = makeFixture('incident-copy');
    const event: OperationLandedEvent = { civId: attackerId, targetCivId: targetId, missionType: 'cyber_attack', cityId, effect: { kind: 'production-lockout', turns: 3 } };
    const calls = deliver(base, event);
    expect(calls.map(c => c.civId).sort()).toEqual([attackerId, targetId].sort());
    const actor = calls.find(c => c.civId === attackerId)!;
    const victim = calls.find(c => c.civId === targetId)!;
    expect(actor.type).toBe('success');
    expect(actor.message).toMatch(/cannot build for 3 turns/);
    expect(victim.type).toBe('warning');
    expect(victim.message).toMatch(/cannot build for 3 turns/);
  });

  it('the victim is not told who it was without evidence, and is with it', () => {
    const { base, attackerId, targetId, cityId } = makeFixture('incident-who');
    const attackerName = fixtureValue(base.civilizations[attackerId]).name;
    const event: OperationLandedEvent = { civId: attackerId, targetCivId: targetId, missionType: 'misinformation_campaign', cityId: null, effect: { kind: 'research-penalty', turns: 10, percent: 20 } };
    const blind = deliver(base, event).find(c => c.civId === targetId)!.message;
    expect(blind).toMatch(/^A hostile operator struck\./);
    expect(blind).not.toContain(attackerName);
    const proven: GameState = {
      ...base,
      espionage: { ...base.espionage, [targetId]: { ...createEspionageCivState(), detectedThreats: { t1: { cityId, foreignCivId: attackerId, detectedTurn: 1, expiresOnTurn: base.turn + 5 } } } },
    };
    const named = deliver(proven, { ...event, cityId }).find(c => c.civId === targetId)!.message;
    expect(named).toContain(attackerName);
    expect(named).toMatch(/caught red-handed/);
  });

  it('a lockout alert quotes the live rush-buy price, equal to getRushBuyQuote', async () => {
    const { getRushBuyQuote } = await import('@/domain/economy/economy.queries');
    const { base, attackerId, targetId, cityId } = makeFixture('incident-hint');
    const state: GameState = { ...base, cities: { ...base.cities, [cityId]: { ...fixtureValue(base.cities[cityId]), productionDisabledTurns: 3 } } };
    const event: OperationLandedEvent = { civId: attackerId, targetCivId: targetId, missionType: 'cyber_attack', cityId, effect: { kind: 'production-lockout', turns: 3 } };
    const quote = getRushBuyQuote(state, targetId, cityId);
    const message = deliver(state, event).find(c => c.civId === targetId)!.message;
    if (quote.available) expect(message).toContain(`${quote.cost} gold`);
    else expect(message).toContain(`Rush-buy is not available: ${quote.message}`);
    expect(message).toMatch(/rush-buy/i);
  });

  it('a wonder in progress gets the refusal, not a price', () => {
    const { base, attackerId, targetId, cityId } = makeFixture('incident-wonder', ['legendary:some-wonder']);
    const event: OperationLandedEvent = { civId: attackerId, targetCivId: targetId, missionType: 'cyber_attack', cityId, effect: { kind: 'production-lockout', turns: 3 } };
    expect(deliver(base, event).find(c => c.civId === targetId)!.message).toMatch(/Wonders cannot be bought/);
  });

  it('no counter hint for effects that have none', () => {
    const { base, attackerId, targetId, cityId } = makeFixture('incident-nohint');
    const event: OperationLandedEvent = { civId: attackerId, targetCivId: targetId, missionType: 'misinformation_campaign', cityId, effect: { kind: 'research-penalty', turns: 10, percent: 20 } };
    expect(deliver(base, event).find(c => c.civId === targetId)!.message).not.toMatch(/rush-buy/i);
  });
});

const noticeSurface = (event: OperationLandedEvent): ViewerSurface<WorkingState, unknown> => ({
  name: 'operation notice as delivered to the victim',
  project: (world, viewerId) => {
    const calls: string[] = [];
    routeOperationLanded(world, event, (civId, message) => { if (civId === viewerId) calls.push(message); });
    return calls;
  },
});

describe('notice viewer safety (#419)', () => {
  it('hot seat: evidence only the victim earned reaches the victim and never the attacker seat', () => {
    const { base, attackerId, targetId, cityId } = makeFixture('incident-hotseat');
    const event: OperationLandedEvent = { civId: attackerId, targetCivId: targetId, missionType: 'cyber_attack', cityId, effect: { kind: 'production-lockout', turns: 3 } };
    expectHotSeatDifferential(noticeSurface(event), {
      world: base,
      viewers: [targetId, attackerId],
      knownOnlyTo: targetId,
      mutation: {
        label: 'the victim detects the attacker\'s spy in the struck city',
        apply: (w) => {
          owned(w.espionage, targetId).detectedThreats = { t1: { cityId, foreignCivId: attackerId, detectedTurn: w.turn, expiresOnTurn: w.turn + 5 } };
        },
      },
    });
  });

  it('the victim cannot read attacker-only facts, and does read its own earned evidence', () => {
    const { base, attackerId, targetId, cityId } = makeFixture('incident-safety');
    const event: OperationLandedEvent = { civId: attackerId, targetCivId: targetId, missionType: 'misinformation_campaign', cityId: null, effect: { kind: 'research-penalty', turns: 10, percent: 20 } };
    expectViewerSafety(noticeSurface({ ...event, cityId }), {
      world: base,
      viewerId: targetId,
      hidden: [{
        label: 'the attacker renames its spy and gains experience (unearned by the victim)',
        apply: (w) => {
          const spy = owned(w.espionage, attackerId).spies['spy-1']!;
          spy.name = 'Renamed';
          spy.experience = 90;
        },
      }],
      earned: [{
        label: 'the victim detects a spy of the attacker in the struck city',
        apply: (w) => {
          const esp = owned(w.espionage, targetId);
          esp.detectedThreats = { t1: { cityId, foreignCivId: attackerId, detectedTurn: w.turn, expiresOnTurn: w.turn + 5 } };
        },
      }],
    });
  });
});

describe('Caught in the Act: reveal and Go public (#419 PR 2)', () => {
  function withPartners(state: GameState, culpritId: string, count: number): { state: GameState; partnerIds: string[] } {
    const partnerIds = Array.from({ length: count }, (_, i) => `partner-${i}`);
    const civilizations = { ...state.civilizations };
    for (const id of partnerIds) {
      civilizations[id] = { ...fixtureValue(state.civilizations[culpritId]), id, name: id, diplomacy: createDiplomacyState([culpritId, id], id) };
    }
    civilizations[culpritId] = {
      ...fixtureValue(civilizations[culpritId]),
      diplomacy: {
        ...fixtureValue(civilizations[culpritId]).diplomacy,
        treaties: partnerIds.map(id => ({ type: 'trade_agreement' as const, civA: culpritId, civB: id, turnsRemaining: -1 })),
      },
    };
    return { state: { ...state, civilizations }, partnerIds };
  }

  /** A world where the attacker's cyber attack has landed and been recorded on the victim, with no evidence yet. */
  function landedWorld(seed: string, partners = 2) {
    const fixture = makeFixture(seed);
    const outcome = runUntilLanded(fixture, 'cyber_attack')!;
    const { state, partnerIds } = withPartners(outcome.state, fixture.attackerId, partners);
    return { ...fixture, state, partnerIds, landedTurn: outcome.turn };
  }

  function capturedSpyEvidence(w: ReturnType<typeof landedWorld>): GameState {
    return {
      ...w.state,
      espionage: {
        ...fixtureValue(w.state.espionage),
        [w.attackerId]: {
          ...fixtureValue(w.state.espionage![w.attackerId]),
          spies: { 'spy-9': makeTestSpy('spy-9', w.attackerId, { status: 'captured', targetCivId: w.targetId, targetCityId: w.cityId }) },
        },
      },
    };
  }

  function incidentIdOf(state: GameState, victimId: string): string {
    return fixtureValue(Object.keys(fixtureValue(state.espionage![victimId]).attributedIncidents!)[0]);
  }

  it('auto-exposes a traced incident through the canonical executor', () => {
    const w = landedWorld('go-public-auto-helper');
    const traced = traceOperationIncidents(capturedSpyEvidence(w), w.targetId);
    const result = autoExposeConfirmedIncidents(traced.state, w.targetId);

    expect(result.exposures).toEqual([{
      civId: w.targetId,
      culpritCivId: w.attackerId,
      partnerCivIds: w.partnerIds,
      missionType: 'cyber_attack',
    }]);
    const incident = Object.values(fixtureValue(result.state.espionage![w.targetId]).attributedIncidents!)[0];
    expect(fixtureValue(incident).usedTurn).toBe(traced.state.turn);
    const rel = (s: GameState, a: string, b: string) => fixtureValue(s.civilizations[a]).diplomacy.relationships[b] ?? 0;
    expect(rel(result.state, w.attackerId, w.partnerIds[0]!))
      .toBe(rel(traced.state, w.attackerId, w.partnerIds[0]!) + EXPOSE_SCANDAL_PENALTY);
  });

  it('auto-exposes every traced incident and skips any the executor refuses', () => {
    const w = landedWorld('go-public-auto-multi', 1);
    const secondEvent: OperationLandedEvent = {
      civId: w.attackerId,
      targetCivId: w.targetId,
      cityId: w.cityId,
      missionType: 'misinformation_campaign',
      effect: { kind: 'research-penalty', turns: 10, percent: 20 },
    };
    const seeded = recordOperationIncident({ ...w.state, turn: w.state.turn + 1 }, secondEvent);
    const traced = traceOperationIncidents(capturedSpyEvidence({ ...w, state: seeded }), w.targetId);
    expect(traced.traced).toHaveLength(2);

    const result = autoExposeConfirmedIncidents(traced.state, w.targetId);

    expect(result.exposures).toHaveLength(2);
    expect(result.exposures.map(e => e.missionType).sort())
      .toEqual(['cyber_attack', 'misinformation_campaign']);
  });

  it('leaves a no-partner incident unresolved', () => {
    const w = landedWorld('go-public-auto-no-partners', 0);
    const traced = traceOperationIncidents(capturedSpyEvidence(w), w.targetId);

    const result = autoExposeConfirmedIncidents(traced.state, w.targetId);

    expect(result.exposures).toEqual([]);
    expect(result.state).toBe(traced.state);
    const incident = Object.values(fixtureValue(result.state.espionage![w.targetId]).attributedIncidents!)[0];
    expect(fixtureValue(incident).usedTurn).toBeUndefined();
    expect(getGoPublicDenial(result.state, w.targetId, fixtureValue(incident).id)).toBe('no-partners');
  });

  it('automatically exposes a human victim during the espionage turn', () => {
    const w = landedWorld('go-public-auto-turn');
    const state: GameState = {
      ...capturedSpyEvidence(w),
      currentPlayer: w.targetId,
      civilizations: {
        ...w.state.civilizations,
        [w.targetId]: { ...fixtureValue(w.state.civilizations[w.targetId]), isHuman: true },
      },
    };
    const bus = new EventBus();
    const events: Array<{ civId: string; culpritCivId: string }> = [];
    bus.on('espionage:went-public', event => events.push(event));

    const after = published(bus, processEspionageTurn(state));
    const incident = Object.values(fixtureValue(after.espionage![w.targetId]).attributedIncidents!)[0];

    expect(fixtureValue(incident).tracedTurn).toBe(after.turn);
    expect(fixtureValue(incident).usedTurn).toBe(after.turn);
    expect(events).toEqual([{
      civId: w.targetId,
      culpritCivId: w.attackerId,
      partnerCivIds: w.partnerIds,
      missionType: 'cyber_attack',
    }]);
  });

  it('does not auto-expose an AI victim', () => {
    const w = landedWorld('go-public-auto-ai');
    const state: GameState = { ...capturedSpyEvidence(w), currentPlayer: w.targetId };
    const bus = new EventBus();
    const events: unknown[] = [];
    bus.on('espionage:went-public', event => events.push(event));

    const after = published(bus, processEspionageTurn(state));
    const incident = Object.values(fixtureValue(after.espionage![w.targetId]).attributedIncidents!)[0];

    expect(fixtureValue(incident).tracedTurn).toBe(after.turn);
    expect(fixtureValue(incident).usedTurn).toBeUndefined();
    expect(events).toEqual([]);
  });

  it('does not auto-expose an eliminated human victim', () => {
    const w = landedWorld('go-public-auto-eliminated');
    const state: GameState = {
      ...capturedSpyEvidence(w),
      currentPlayer: w.targetId,
      civilizations: {
        ...w.state.civilizations,
        [w.targetId]: { ...fixtureValue(w.state.civilizations[w.targetId]), isHuman: true, isEliminated: true },
      },
    };
    const bus = new EventBus();
    const events: unknown[] = [];
    bus.on('espionage:went-public', event => events.push(event));

    const after = published(bus, processEspionageTurn(state));
    const incident = Object.values(fixtureValue(after.espionage![w.targetId]).attributedIncidents!)[0];

    expect(fixtureValue(incident).tracedTurn).toBe(after.turn);
    expect(fixtureValue(incident).usedTurn).toBeUndefined();
    expect(events).toEqual([]);
  });

  it('auto-exposes an incident that was already confirmed when it landed', () => {
    const w = landedWorld('go-public-auto-landed-confirmed', 1);
    const evidence = capturedSpyEvidence(w);
    const seeded = recordOperationIncident(
      { ...evidence, currentPlayer: w.targetId, civilizations: {
        ...evidence.civilizations,
        [w.targetId]: { ...fixtureValue(evidence.civilizations[w.targetId]), isHuman: true },
      } },
      {
        civId: w.attackerId,
        targetCivId: w.targetId,
        cityId: w.cityId,
        missionType: 'misinformation_campaign',
        effect: { kind: 'research-penalty', turns: 10, percent: 20 },
      },
    );
    const bus = new EventBus();
    const events: Array<{ missionType: string }> = [];
    bus.on('espionage:went-public', event => events.push(event));

    const after = published(bus, processEspionageTurn({ ...seeded, turn: seeded.turn + 1 }));
    const incident = Object.values(fixtureValue(after.espionage![w.targetId]).attributedIncidents!)
      .find(i => i.missionType === 'misinformation_campaign');

    expect(incident?.tracedTurn).toBe(seeded.turn);
    expect(incident?.usedTurn).toBe(after.turn);
    expect(events.map(e => e.missionType).sort()).toEqual(['cyber_attack', 'misinformation_campaign']);
  });

  it('records a landed operation on the victim only, unconfirmed and unused', () => {
    const w = landedWorld('go-public-record');
    const incidents = Object.values(fixtureValue(w.state.espionage![w.targetId]).attributedIncidents ?? {});
    expect(incidents).toHaveLength(1);
    expect(incidents[0]).toMatchObject({ actorCivId: w.attackerId, targetCivId: w.targetId, cityId: w.cityId, missionType: 'cyber_attack' });
    expect(fixtureValue(incidents[0]).tracedTurn).toBeUndefined();
    expect(fixtureValue(w.state.espionage![w.attackerId]).attributedIncidents).toBeUndefined();
  });

  it('the panel data never names the actor until evidence exists, then reports the automatic exposure', () => {
    const w = landedWorld('go-public-panel');
    const asVictim = (s: GameState): GameState => ({ ...s, currentPlayer: w.targetId });
    expect(getEspionagePanelData(asVictim(w.state)).tracedIncidents).toEqual([]);
    const traced = traceOperationIncidents(capturedSpyEvidence(w), w.targetId);
    const auto = autoExposeConfirmedIncidents(traced.state, w.targetId);
    const rows = getEspionagePanelData(asVictim(auto.state)).tracedIncidents;
    expect(rows).toHaveLength(1);
    expect(fixtureValue(rows[0]).actorName).toBe(fixtureValue(w.state.civilizations[w.attackerId]).name);
    expect(fixtureValue(rows[0]).resolution).toBe('exposed');
    expect(fixtureValue(rows[0]).exposedTurn).toBe(auto.state.turn);
  });

  it('reveals once: the trace fires when evidence first arrives and never again', () => {
    const w = landedWorld('go-public-trace-once');
    expect(traceOperationIncidents(w.state, w.targetId).traced).toEqual([]);
    const first = traceOperationIncidents(capturedSpyEvidence(w), w.targetId);
    expect(first.traced).toHaveLength(1);
    expect(first.traced[0]).toMatchObject({ civId: w.targetId, actorCivId: w.attackerId, missionType: 'cyber_attack' });
    expect(traceOperationIncidents(first.state, w.targetId).traced).toEqual([]);
  });

  it('refuses before proof, for a third civ, and for an unknown incident', () => {
    const w = landedWorld('go-public-denials');
    const id = incidentIdOf(w.state, w.targetId);
    expect(getGoPublicDenial(w.state, w.targetId, id)).toBe('not-confirmed');
    const proven = traceOperationIncidents(capturedSpyEvidence(w), w.targetId).state;
    expect(getGoPublicDenial(proven, w.attackerId, id)).toBe('not-found');
    expect(getGoPublicDenial(proven, w.targetId, 'nope')).toBe('not-found');
    expect(goPublicAboutIncident(w.state, w.targetId, id)).toEqual({ ok: false, reason: 'not-confirmed' });
  });

  it('fires once, applies expose_scandal\'s exact penalty both ways, and never twice', () => {
    const w = landedWorld('go-public-fire');
    const proven = traceOperationIncidents(capturedSpyEvidence(w), w.targetId).state;
    const id = incidentIdOf(proven, w.targetId);
    const rel = (s: GameState, a: string, b: string) => fixtureValue(s.civilizations[a]).diplomacy.relationships[b] ?? 0;
    const beforeCulprit = rel(proven, w.attackerId, fixtureValue(w.partnerIds[0]));
    const beforePartner = rel(proven, fixtureValue(w.partnerIds[0]), w.attackerId);
    const result = goPublicAboutIncident(proven, w.targetId, id);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.partnerCivIds).toEqual(w.partnerIds);
    expect(rel(result.state, w.attackerId, fixtureValue(w.partnerIds[0]))).toBe(beforeCulprit + EXPOSE_SCANDAL_PENALTY);
    expect(rel(result.state, fixtureValue(w.partnerIds[0]), w.attackerId)).toBe(beforePartner + EXPOSE_SCANDAL_PENALTY);
    expect(goPublicAboutIncident(result.state, w.targetId, id)).toEqual({ ok: false, reason: 'already-used' });
    // The input state was not modified.
    expect(rel(proven, w.attackerId, fixtureValue(w.partnerIds[0]))).toBe(beforeCulprit);
  });

  it('caps the affected partners at four, like the mission', () => {
    const w = landedWorld('go-public-cap', 6);
    const proven = traceOperationIncidents(capturedSpyEvidence(w), w.targetId).state;
    const result = goPublicAboutIncident(proven, w.targetId, incidentIdOf(proven, w.targetId));
    expect(result.ok && result.partnerCivIds).toEqual(w.partnerIds.slice(0, 4));
  });

  it('is a decision, not a stockpile: available through the next turn, then expired', () => {
    const w = landedWorld('go-public-expiry');
    const traced = traceOperationIncidents(capturedSpyEvidence(w), w.targetId).state;
    const id = incidentIdOf(traced, w.targetId);
    expect(getGoPublicDenial({ ...traced, turn: traced.turn + 1 }, w.targetId, id)).toBeNull();
    expect(getGoPublicDenial({ ...traced, turn: traced.turn + 2 }, w.targetId, id)).toBe('expired');
  });

  it('lets the victim expose separate incidents from the same attacker, and the penalties compound', () => {
    const w = landedWorld('go-public-repeat', 2);
    const firstTraced = traceOperationIncidents(capturedSpyEvidence(w), w.targetId).state;
    const secondEvent: OperationLandedEvent = {
      civId: w.attackerId,
      targetCivId: w.targetId,
      cityId: w.cityId,
      missionType: 'misinformation_campaign',
      effect: { kind: 'research-penalty', turns: 10, percent: 20 },
    };
    const withSecond = recordOperationIncident({ ...firstTraced, turn: firstTraced.turn + 1 }, secondEvent);
    const traced = traceOperationIncidents(withSecond, w.targetId).state;
    const ids = Object.keys(fixtureValue(traced.espionage![w.targetId]).attributedIncidents!).sort();
    const rel = (s: GameState, a: string, b: string) => fixtureValue(s.civilizations[a]).diplomacy.relationships[b] ?? 0;
    const before = rel(traced, w.attackerId, fixtureValue(w.partnerIds[0]));

    expect(ids).toHaveLength(2);
    const first = goPublicAboutIncident(traced, w.targetId, ids[0]!);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(getGoPublicDenial(first.state, w.targetId, ids[1]!)).toBeNull();

    const second = goPublicAboutIncident(first.state, w.targetId, ids[1]!);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(rel(second.state, w.attackerId, w.partnerIds[0]!)).toBe(before + EXPOSE_SCANDAL_PENALTY * 2);
  });

  it('keeps only the eight newest incidents for a victim', () => {
    const fixture = makeFixture('go-public-ledger');
    let state: GameState = fixture.base;
    for (let turn = 1; turn <= 9; turn++) {
      state = recordOperationIncident(
        { ...state, turn },
        {
          civId: fixture.attackerId,
          targetCivId: fixture.targetId,
          cityId: fixture.cityId,
          missionType: 'cyber_attack',
          effect: { kind: 'production-lockout', turns: 3 },
        },
      );
    }

    const incidents = Object.values(fixtureValue(state.espionage![fixture.targetId]).attributedIncidents!);
    expect(incidents).toHaveLength(8);
    expect(Math.min(...incidents.map(incident => incident.landedTurn))).toBe(2);
    expect(Math.max(...incidents.map(incident => incident.landedTurn))).toBe(9);
  });

  it('traces every attacker in the same city without mixing their evidence', () => {
    const w = landedWorld('go-public-multi-attacker', 1);
    const secondActor = 'second-attacker';
    const withActor: GameState = {
      ...w.state,
      civilizations: {
        ...w.state.civilizations,
        [secondActor]: { ...fixtureValue(w.state.civilizations[w.attackerId]), id: secondActor, name: 'Second Attacker' },
      },
    };
    const withSecond = recordOperationIncident(
      { ...withActor, turn: w.state.turn + 1 },
      {
        civId: secondActor,
        targetCivId: w.targetId,
        cityId: w.cityId,
        missionType: 'misinformation_campaign',
        effect: { kind: 'research-penalty', turns: 10, percent: 20 },
      },
    );
    const withThreats: GameState = {
      ...withSecond,
      espionage: {
        ...fixtureValue(withSecond.espionage),
        [w.targetId]: {
          ...fixtureValue(withSecond.espionage![w.targetId]),
          detectedThreats: {
            t1: { cityId: w.cityId, foreignCivId: w.attackerId, detectedTurn: withSecond.turn, expiresOnTurn: withSecond.turn + 5 },
            t2: { cityId: w.cityId, foreignCivId: secondActor, detectedTurn: withSecond.turn, expiresOnTurn: withSecond.turn + 5 },
          },
        },
      },
    };

    const traced = traceOperationIncidents(withThreats, w.targetId);
    expect(traced.traced).toHaveLength(2);
    expect(traced.traced.map(event => event.actorCivId).sort()).toEqual([w.attackerId, secondActor].sort());
  });

  it('starts the response window when evidence arrives, not when the operation landed', () => {
    const w = landedWorld('go-public-late-evidence');
    const late = { ...w, state: { ...w.state, turn: w.state.turn + 5 } };
    const traced = traceOperationIncidents(capturedSpyEvidence(late), w.targetId).state;
    const id = incidentIdOf(traced, w.targetId);
    const incident = fixtureValue(traced.espionage![w.targetId]).attributedIncidents![id]!;

    expect(incident.landedTurn).toBeLessThan(incident.tracedTurn!);
    expect(getGoPublicDenial(traced, w.targetId, id)).toBeNull();
    expect(getGoPublicDenial({ ...traced, turn: traced.turn + 1 }, w.targetId, id)).toBeNull();
    expect(getGoPublicDenial({ ...traced, turn: traced.turn + 2 }, w.targetId, id)).toBe('expired');
  });

  it('a traced incident survives a save-style round trip and can still be exposed', () => {
    const w = landedWorld('go-public-roundtrip');
    const traced = traceOperationIncidents(capturedSpyEvidence(w), w.targetId).state;
    const reloaded = structuredClone(traced);
    const id = incidentIdOf(reloaded, w.targetId);

    expect(getGoPublicDenial(reloaded, w.targetId, id)).toBeNull();
    expect(goPublicAboutIncident(reloaded, w.targetId, id).ok).toBe(true);
  });

  it('offers nothing when the culprit has no partners to turn (no dead button)', () => {
    const w = landedWorld('go-public-no-partners', 0);
    const traced = traceOperationIncidents(capturedSpyEvidence(w), w.targetId).state;
    expect(getGoPublicDenial(traced, w.targetId, incidentIdOf(traced, w.targetId))).toBe('no-partners');
  });

  it('a hot-seat viewer who is not the victim sees none of the incidents', () => {
    const w = landedWorld('go-public-hotseat');
    const traced = traceOperationIncidents(capturedSpyEvidence(w), w.targetId).state;
    expect(getEspionagePanelData({ ...traced, currentPlayer: w.attackerId }).tracedIncidents).toEqual([]);
  });

  it('the notices reach only the intended parties', () => {
    const w = landedWorld('go-public-notices');
    const calls: Array<{ civId: string; message: string }> = [];
    const sink = (civId: string, message: string) => { calls.push({ civId, message }); };
    routeIncidentTraced(w.state, { civId: w.targetId, incidentId: 'x', actorCivId: w.attackerId, missionType: 'cyber_attack', cityId: w.cityId }, sink);
    expect(calls.map(c => c.civId)).toEqual([w.targetId]);
    calls.length = 0;
    routeWentPublic(w.state, { civId: w.targetId, culpritCivId: w.attackerId, partnerCivIds: w.partnerIds, missionType: 'cyber_attack' }, sink);
    expect(calls.map(c => c.civId).sort()).toEqual([w.targetId, w.attackerId, ...w.partnerIds].sort());
  });

  it('a save from before the field loads and plays a turn unchanged (additive, no migration)', () => {
    const fixture = makeFixture('go-public-old-save');
    expect(fixtureValue(fixture.base.espionage![fixture.targetId]).attributedIncidents).toBeUndefined();
    const next = processEspionageTurn({ ...fixture.base, turn: 3 }).state;
    expect(fixtureValue(next.espionage![fixture.targetId]).attributedIncidents).toBeUndefined();
  });

  it('preserves active interrogations on duplicate start, skips cooldown spies on sweep, clears debrief on expel, and clears position on unembed', async () => {
    const { startInterrogation } = await import('@/systems/espionage-interrogation');
    const { attemptSweep, expelSpy } = await import('@/systems/espionage-counterintel');
    const { createSpyFromUnit, unembedSpy } = await import('@/systems/espionage-spy-lifecycle');

    const fixture = makeFixture('espionage-round9-fixes');
    const baseEsp = fixtureValue(fixture.base.espionage![fixture.targetId]);
    const attackerEsp = fixtureValue(fixture.base.espionage![fixture.attackerId]);

    const started = startInterrogation(baseEsp, 'spy-1', fixture.attackerId);
    const progressed: typeof started = {
      ...started,
      activeInterrogations: {
        'interro-spy-1': {
          ...fixtureValue(started.activeInterrogations?.['interro-spy-1']),
          turnsRemaining: 2,
          extractedIntel: [{ type: 'tech_hint', data: { techId: 'writing' } }],
        },
      },
    };
    const duplicate = startInterrogation(progressed, 'spy-1', fixture.attackerId);
    expect(duplicate).toBe(progressed);
    expect(duplicate.activeInterrogations?.['interro-spy-1']?.turnsRemaining).toBe(2);

    const cooldownSpy = {
      ...createSpyFromUnit(attackerEsp, 'spy-cd', fixture.attackerId, 'spy_agent', 'seed-cd').spy,
      status: 'cooldown' as const,
      infiltrationCityId: 'city-1',
      cooldownTurns: 5,
      debriefUntilTurn: 12,
    };
    const embeddedSpy = {
      ...createSpyFromUnit(baseEsp, 'spy-emb', fixture.targetId, 'spy_agent', 'seed-emb').spy,
      status: 'embedded' as const,
      experience: 100,
      targetCityId: 'city-1',
      position: { q: 1, r: 1 },
    };
    const sweepState: GameState = {
      ...fixture.base,
      espionage: {
        ...fixture.base.espionage,
        [fixture.attackerId]: { ...attackerEsp, spies: { 'spy-cd': cooldownSpy } },
        [fixture.targetId]: { ...baseEsp, spies: { 'spy-emb': embeddedSpy } },
      },
    };
    const sweep = attemptSweep(fixtureValue(sweepState.espionage![fixture.targetId]), 'spy-emb', 'seed-sweep', sweepState);
    expect(sweep.detectedSpyIds).toEqual([]);

    const expelled = expelSpy(fixtureValue(sweepState.espionage![fixture.attackerId]), 'spy-cd', 10);
    expect(expelled.spies['spy-cd']?.debriefUntilTurn).toBeUndefined();

    const unembedded = unembedSpy(fixtureValue(sweepState.espionage![fixture.targetId]), 'spy-emb');
    expect(unembedded.spies['spy-emb']?.status).toBe('cooldown');
    expect(unembedded.spies['spy-emb']?.position).toBeNull();

    const stationedEnemySpy = { ...cooldownSpy, id: 'spy-stat', status: 'stationed' as const };
    const elimSweepState: GameState = {
      ...sweepState,
      civilizations: {
        ...sweepState.civilizations,
        [fixture.attackerId]: { ...fixtureValue(sweepState.civilizations[fixture.attackerId]), isEliminated: true },
      },
      espionage: {
        ...sweepState.espionage,
        [fixture.attackerId]: { ...attackerEsp, spies: { 'spy-stat': stationedEnemySpy } },
      },
    };
    expect(attemptSweep(fixtureValue(elimSweepState.espionage![fixture.targetId]), 'spy-emb', 'seed-sweep', elimSweepState).detectedSpyIds).toEqual([]);
    expect(setCounterIntelligence(baseEsp, 'city-1', Number.NaN)).toBe(baseEsp);
    expect(getSpyCaptureRelationshipPenalty(Number.NaN)).toBe(0);
    expect(expelSpy(fixtureValue(sweepState.espionage![fixture.attackerId]), 'spy-cd', Number.NaN).spies['spy-cd']?.cooldownTurns).toBe(15);
    expect(expelSpy(fixtureValue(sweepState.espionage![fixture.attackerId]), 'spy-cd', -5).spies['spy-cd']?.cooldownTurns).toBe(0);
  });

  it('closes active interrogations cleanly when turnsRemaining is non-finite or spyOwner is eliminated', async () => {
    const { startInterrogation, processInterrogation } = await import('@/systems/espionage-interrogation');
    const fixture = makeFixture('espionage-interrogation-round16');
    const baseEsp = fixtureValue(fixture.base.espionage![fixture.targetId]);

    const nanStarted = startInterrogation(baseEsp, 'spy-nan', fixture.attackerId);
    const nanEsp: typeof nanStarted = {
      ...nanStarted,
      activeInterrogations: {
        'interro-spy-nan': {
          ...fixtureValue(nanStarted.activeInterrogations?.['interro-spy-nan']),
          turnsRemaining: Number.NaN,
        },
      },
    };
    const nanRes = processInterrogation(nanEsp, 'interro-spy-nan', fixture.base);
    expect(nanRes.complete).toBe(true);
    expect(nanRes.state.activeInterrogations?.['interro-spy-nan']).toBeUndefined();

    const elimStarted = startInterrogation(baseEsp, 'spy-elim', fixture.attackerId);
    const elimState: GameState = {
      ...fixture.base,
      civilizations: {
        ...fixture.base.civilizations,
        [fixture.attackerId]: { ...fixtureValue(fixture.base.civilizations[fixture.attackerId]), isEliminated: true },
      },
    };
    const elimRes = processInterrogation(elimStarted, 'interro-spy-elim', elimState);
    expect(elimRes.complete).toBe(true);
    expect(elimRes.state.activeInterrogations?.['interro-spy-elim']).toBeUndefined();
  });

  it('guards espionage probabilities, captured-city defense modifiers, debrief turn, and falsified figures', async () => {
    const { getSpySuccessChance, getInfiltrationSuccessChance, getEspionageModifierBreakdown } = await import('@/systems/espionage-probability');
    const { startDebrief, falsifyFigure, createSpyFromUnit } = await import('@/systems/espionage-spy-lifecycle');

    expect(Number.isFinite(getSpySuccessChance(Number.NaN, Number.NaN, 'gather_intel', undefined, Number.NaN))).toBe(true);
    expect(Number.isFinite(getInfiltrationSuccessChance('spy_agent', Number.NaN, Number.NaN))).toBe(true);
    expect(falsifyFigure(Number.NaN, () => 0.25)).toBe(0);

    const fixture = makeFixture('espionage-prob-round17');
    const capturedCityState: GameState = {
      ...fixture.base,
      cities: {
        ...fixture.base.cities,
        [fixture.cityId]: {
          ...fixtureValue(fixture.base.cities[fixture.cityId]),
          owner: fixture.attackerId,
          buildings: ['police_station'],
        },
      },
    };
    const breakdown = getEspionageModifierBreakdown(capturedCityState, {
      actingCivId: fixture.attackerId,
      targetCivId: fixture.targetId,
      targetCityId: fixture.cityId,
      missionType: 'steal_tech',
    });
    expect(breakdown.parts.some(p => p.label.toLowerCase().includes('police'))).toBe(false);

    const baseEsp = fixtureValue(fixture.base.espionage![fixture.attackerId]);
    const stationed = {
      ...createSpyFromUnit(baseEsp, 'spy-deb', fixture.attackerId, 'spy_agent', 'seed-deb').spy,
      status: 'stationed' as const,
      targetCivId: fixture.targetId,
      targetCityId: fixture.cityId,
      infiltrationCityId: fixture.cityId,
    };
    const withStationed = { ...baseEsp, spies: { ...baseEsp.spies, 'spy-deb': stationed } };
    expect(startDebrief(withStationed, 'spy-deb', Number.NaN).ok).toBe(false);
  });

  it('ignores unrelated/expired treaties in scandal partners and clamps negative spy XP/CI', async () => {
    const { getScandalPartnerIds } = await import('@/systems/espionage-scandal');
    const { getSpySuccessChance, getInfiltrationSuccessChance } = await import('@/systems/espionage-probability');

    const partners = getScandalPartnerIds({
      civilizations: {
        culprit: {
          diplomacy: {
            treaties: [
              { type: 'trade_agreement', civA: 'culprit', civB: 'expired', turnsRemaining: 0 },
              { type: 'trade_agreement', civA: 'unrelated', civB: 'other', turnsRemaining: -1 },
              { type: 'trade_agreement', civA: 'culprit', civB: 'valid', turnsRemaining: 5 },
            ],
          },
        },
        expired: { diplomacy: { treaties: [] } },
        unrelated: { diplomacy: { treaties: [] } },
        other: { diplomacy: { treaties: [] } },
        valid: { diplomacy: { treaties: [] } },
      },
    }, 'culprit', 'exposer');
    expect(partners).toEqual(['valid']);

    expect(getSpySuccessChance(-50, -50, 'gather_intel')).toBe(getSpySuccessChance(0, 0, 'gather_intel'));
    expect(getInfiltrationSuccessChance('spy_agent', -50, -50)).toBe(getInfiltrationSuccessChance('spy_agent', 0, 0));
  });

  it('sanitizes non-finite existing CI in applyBuildingCI and rejects eliminated victims in getGoPublicDenial', async () => {
    const { applyBuildingCI, getGoPublicDenial } = await import('@/systems/espionage-counterintel');
    const nanCiEsp = { ...createEspionageCivState(), counterIntelligence: { 'city-1': Number.NaN } };
    const updatedCi = applyBuildingCI('city-1', { buildings: ['intelligence-agency'] }, nanCiEsp, []);
    expect(updatedCi.counterIntelligence['city-1']).toBe(20);

    const state = {
      turn: 10,
      civilizations: {
        victim: { isEliminated: true },
        actor: { isEliminated: false },
      },
      espionage: {
        victim: {
          ...createEspionageCivState(),
          detectedThreats: {
            t1: { cityId: 'c1', foreignCivId: 'actor', detectedTurn: 10, expiresOnTurn: 15 },
          },
          attributedIncidents: {
            '10:actor:c1:steal_tech': {
              id: '10:actor:c1:steal_tech',
              actorCivId: 'actor',
              targetCivId: 'victim',
              cityId: 'c1',
              missionType: 'steal_tech',
              landedTurn: 10,
              tracedTurn: 10,
            },
          },
        },
      },
    } as unknown as GameState;
    expect(getGoPublicDenial(state, 'victim', '10:actor:c1:steal_tech')).toBe('not-owner');

    const { getScandalPartnerIds } = await import('@/systems/espionage-scandal');
    expect(getScandalPartnerIds({
      civilizations: {
        culprit: {
          isEliminated: false,
          diplomacy: {
            treaties: [
              { type: 'trade_agreement', civA: 'culprit', civB: 'partner', turnsRemaining: Number.POSITIVE_INFINITY },
            ],
          },
        },
        partner: { isEliminated: false, diplomacy: { treaties: [] } },
      },
    }, 'culprit', 'exposer')).toEqual([]);
  });

  it('guards non-finite gold in bribe_official, dead/non-finite units in signals_intercept, and eliminated civs in forge_documents', () => {
    const nanGoldState = {
      civilizations: {
        player: { id: 'player', isEliminated: false, gold: 100 },
        rival: { id: 'rival', isEliminated: false, gold: Number.NaN },
      },
      cities: {},
      units: {},
    } as unknown as GameState;
    expect(resolveMissionResult('bribe_official', 'rival', 'city-x', nanGoldState, 'player', 'spy-1').bribedGoldAmount).toBeUndefined();

    const deadSignalsState = {
      civilizations: {
        player: { id: 'player', isEliminated: false },
        rival: { id: 'rival', isEliminated: false },
      },
      cities: { 'city-x': { id: 'city-x', owner: 'rival', position: { q: 5, r: 5 } } },
      units: {
        dead: { id: 'dead', owner: 'rival', type: 'warrior', position: { q: 5, r: 5 }, health: 0 },
        nanHp: { id: 'nanHp', owner: 'rival', type: 'warrior', position: { q: 5, r: 5 }, health: Number.NaN },
      },
    } as unknown as GameState;
    expect(resolveMissionResult('signals_intercept', 'rival', 'city-x', deadSignalsState, 'player', 'spy-1').nearbyUnits).toEqual([]);

    const elimForgeState = {
      civilizations: {
        player: { id: 'player', isEliminated: false, diplomacy: { treaties: [] } },
        rival: { id: 'rival', isEliminated: false, diplomacy: { treaties: [] } },
        third: { id: 'third', isEliminated: true, diplomacy: { treaties: [] } },
      },
      cities: { 'city-x': { id: 'city-x', owner: 'rival', position: { q: 5, r: 5 } } },
      units: {},
    } as unknown as GameState;
    expect(resolveMissionResult('forge_documents', 'rival', 'city-x', elimForgeState, 'player', 'spy-1').forgeCivB).toBeUndefined();
  });

  it('returns null from getOperationAttribution when threat expiresOnTurn is non-finite', async () => {
    const { getOperationAttribution } = await import('@/systems/espionage-counterintel');
    const nanAttrState = {
      turn: 5,
      espionage: {
        player: {
          spies: {},
          maxSpies: 2,
          counterIntelligence: {},
          detectedThreats: {
            't-nan': {
              cityId: 'city-x',
              foreignCivId: 'rival',
              detectedTurn: 1,
              expiresOnTurn: Number.NaN,
            },
          },
        },
      },
    } as unknown as GameState;
    expect(getOperationAttribution(nanAttrState, 'player', { cityId: 'city-x', civId: 'rival', targetCivId: 'player' })).toBe('unknown');
  });
});

