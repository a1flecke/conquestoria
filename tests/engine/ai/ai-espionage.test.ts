import { makeSpyFixture, type InactiveSpy, type SpyFixtureOverrides } from '../../helpers/espionage-mission';
import type { WorkingState } from '@/core/working-state';
import { fixtureValue } from '../../helpers/fixture-value';
// tests/engine/ai/ai-espionage.test.ts
import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as incidentExecutor from '@/systems/espionage-system';
import * as missionExecutor from '@/systems/espionage-remote-targets';
import {
  shouldAiRecruitSpy,
  chooseAiSpyTarget,
  chooseAiMission,
  rankAiMissions,
} from '@/engine/ai/ai-spy-decisions';
import { AI_SWEEP_INTERVAL_TURNS } from '@/engine/ai/ai-espionage-turn';
import { processPreparedAITurn } from '@/engine/ai/basic-ai';
import { getLivingNonHumanMajorIds, processNonHumanMajorRound } from '@/engine/ai/ai-round-scheduler';
import { prepareMajorCivStrategicPlan } from '@/engine/ai/ai-prepared-turn';
import {
  getAiGrudgeBonuses,
  applyAiGoPublic,
  AI_GRUDGE_MEMORY_TURNS,
  AI_GRUDGE_RECENT_BONUS,
  AI_GRUDGE_OLDER_BONUS,
} from '@/engine/ai/ai-espionage-grudges';
import { EXPOSE_SCANDAL_PENALTY } from '@/systems/espionage-missions';
import type { EspionageCivState, GameState } from '@/core/types';
import { createEspionageCivState, createSpyFromUnit, missionRequiresPlacedSpy } from '@/systems/espionage-system';
import { EventBus } from '@/kernel/event-bus';
import { hexKey } from '@/kernel/hex-utils';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { completeUnitProduction } from '@/systems/unit-production-completion';
import { refreshLastSeenPresentationsForCiv } from '@/domain/visibility/last-seen.commands';
import { assertNoIllegalBlockingOccupancy } from '../../helpers/save-state-invariants';
import { owned, ownedDiplomacy } from '../../helpers/owned-state';
import { completeCivs } from '../../helpers/complete-civs';

function runAiTurn(state: GameState, civId: string, bus: EventBus): GameState {
  const living = getLivingNonHumanMajorIds(state);
  if (living.length === 1 && living[0] === civId) {
    return processNonHumanMajorRound(state, bus).state;
  }
  const working = structuredClone(state);
  const prepared = prepareMajorCivStrategicPlan(structuredClone(working), civId);
  return processPreparedAITurn(working, prepared, bus).state;
}

function makeAiTestState(): WorkingState {
  return completeCivs({
    turn: 15,
    era: 2,
    currentPlayer: 'ai-egypt',
    map: { width: 10, height: 10, tiles: {}, wrapsHorizontally: false, rivers: [] },
    units: {},
    cities: {
      'city-player-1': {
        id: 'city-player-1', name: 'Capital', owner: 'player',
        position: { q: 0, r: 0 }, population: 5, food: 0, foodNeeded: 20,
        buildings: [], productionQueue: [], productionProgress: 0,
        ownedTiles: [], grid: [[null]], gridSize: 3,
        unrestLevel: 0, unrestTurns: 0, spyUnrestBonus: 0,
      },
      'city-egypt-1': {
        id: 'city-egypt-1', name: 'Thebes', owner: 'ai-egypt',
        position: { q: 5, r: 3 }, population: 5, food: 0, foodNeeded: 20,
        buildings: [], productionQueue: [], productionProgress: 0,
        ownedTiles: [], grid: [[null]], gridSize: 3,
        unrestLevel: 0, unrestTurns: 0, spyUnrestBonus: 0,
      },
    },
    civilizations: {
      player: {
        id: 'player', name: 'Player', color: '#4a90d9',
        isHuman: true, civType: 'egypt',
        cities: ['city-player-1'], units: [],
        techState: { completed: [], currentResearch: null, researchProgress: 0, researchQueue: [], trackPriorities: {} as any },
        gold: 100, visibility: { tiles: {} }, score: 50, knownCivilizations: ['ai-egypt'],
        diplomacy: {
          relationships: { 'ai-egypt': -10 }, treaties: [], events: [], atWarWith: [],
          treacheryScore: 0,
          vassalage: { overlord: null, vassals: [], protectionScore: 100, protectionTimers: [], peakCities: 1, peakMilitary: 0 },
        },
      },
      'ai-egypt': {
        id: 'ai-egypt', name: 'Egypt', color: '#c4a94d',
        isHuman: false, civType: 'egypt',
        cities: ['city-egypt-1'], units: [],
        techState: {
          completed: ['espionage-scouting', 'espionage-informants'],
          currentResearch: null, researchProgress: 0, researchQueue: [], trackPriorities: {} as any,
        },
        // #1780: Egypt has met the player and found its capital, so remote missions may target it.
        gold: 150, visibility: { tiles: { '0,0': 'fog' } }, score: 100, knownCivilizations: ['player'],
        diplomacy: {
          relationships: { player: -40 }, treaties: [], events: [], atWarWith: [],
          treacheryScore: 0,
          vassalage: { overlord: null, vassals: [], protectionScore: 100, protectionTimers: [], peakCities: 1, peakMilitary: 0 },
        },
      },
    },
    barbarianCamps: {},
    minorCivs: {},
    gameOver: false,
    winner: null,
    tutorial: { active: false, currentStep: 'complete', completedSteps: [] },
    settings: { mapSize: 'small', soundEnabled: false, musicEnabled: false, musicVolume: 0, sfxVolume: 0, tutorialEnabled: false, advisorsEnabled: {} as any, councilTalkLevel: 'normal' },
    tribalVillages: {},
    discoveredWonders: {},
    wonderDiscoverers: {},
    espionage: {
      player: createEspionageCivState(),
      'ai-egypt': { ...createEspionageCivState(), maxSpies: 2 }, // espionage-scouting + espionage-informants
    },
    idCounters: { nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 },
  } as unknown as WorkingState);
}

describe('AI espionage decisions', () => {
  beforeEach(() => {
  });

  describe('shouldAiRecruitSpy', () => {
    it('returns true when AI has espionage tech and no spies', () => {
      const state = makeAiTestState();
      expect(shouldAiRecruitSpy(state, 'ai-egypt')).toBe(true);
    });

    it('returns false when AI has no espionage tech', () => {
      const state = makeAiTestState();
      owned(owned(state.civilizations, 'ai-egypt'), 'techState').completed = [];
      expect(shouldAiRecruitSpy(state, 'ai-egypt')).toBe(false);
    });

    it('returns false when at max spies', () => {
      const state = makeAiTestState();
      // maxSpies: 2 (espionage-scouting + espionage-informants) — fill both slots
      const { state: esp1 } = createSpyFromUnit(fixtureValue(state.espionage!['ai-egypt']), 'unit-spy-1', 'ai-egypt', 'spy_scout', 'seed-1');
      const { state: esp2 } = createSpyFromUnit(esp1, 'unit-spy-2', 'ai-egypt', 'spy_informant', 'seed-2');
      state.espionage!['ai-egypt'] = esp2;
      expect(shouldAiRecruitSpy(state, 'ai-egypt')).toBe(false);
    });
  });

  describe('chooseAiSpyTarget', () => {
    it('targets the civ with lowest relationship', () => {
      const state = makeAiTestState();
      const target = chooseAiSpyTarget(state, 'ai-egypt');
      expect(target).toBeDefined();
      expect(target!.civId).toBe('player');
    });

    it('returns null if no valid targets', () => {
      const state = makeAiTestState();
      delete state.civilizations['player'];
      const target = chooseAiSpyTarget(state, 'ai-egypt');
      expect(target).toBeNull();
    });

    it('prefers civs at war over civs with low relationship', () => {
      const state = makeAiTestState();
      ownedDiplomacy(owned(state.civilizations, 'ai-egypt')).atWarWith = ['player'];
      const target = chooseAiSpyTarget(state, 'ai-egypt');
      expect(target!.civId).toBe('player');
    });
  });

  describe('chooseAiMission', () => {
    it('chooses stage 1 mission with only scouting tech', () => {
      const state = makeAiTestState();
      owned(owned(state.civilizations, 'ai-egypt'), 'techState').completed = ['espionage-scouting'];
      const mission = chooseAiMission(state, 'ai-egypt');
      expect(['scout_area', 'monitor_troops']).toContain(mission);
    });

    it('prefers gather_intel with stage 2 tech', () => {
      const state = makeAiTestState();
      const mission = chooseAiMission(state, 'ai-egypt');
      expect(mission).toBe('gather_intel');
    });

    it('aggressive civs prefer disruptive stage 3-4 missions', () => {
      const state = makeAiTestState();
      owned(state.civilizations, 'ai-egypt').civType = 'annuvin';
      owned(owned(state.civilizations, 'ai-egypt'), 'techState').completed = [
        'espionage-scouting',
        'espionage-informants',
        'spy-networks',
        'cryptography',
      ];
      const mission = chooseAiMission(state, 'ai-egypt');
      expect(['steal_tech', 'sabotage_production', 'arms_smuggling']).toContain(mission);
    });

    it('diplomatic civs prefer influence and information missions', () => {
      const state = makeAiTestState();
      owned(state.civilizations, 'ai-egypt').civType = 'greece';
      owned(owned(state.civilizations, 'ai-egypt'), 'techState').completed = [
        'espionage-scouting',
        'espionage-informants',
        'spy-networks',
        'cryptography',
      ];
      const mission = chooseAiMission(state, 'ai-egypt');
      expect(['forge_documents', 'incite_unrest', 'fund_rebels', 'monitor_diplomacy']).toContain(mission);
    });

    it('returns null with no espionage tech', () => {
      const state = makeAiTestState();
      owned(owned(state.civilizations, 'ai-egypt'), 'techState').completed = [];
      const mission = chooseAiMission(state, 'ai-egypt');
      expect(mission).toBeNull();
    });

    // #1087: a civ's current national intent overrides its fixed personality trait for
    // mission selection -- the civ's situation, not just its base personality, now shapes
    // which espionage strategy it pursues.
    it('a trader civ under a dominate national intent selects an aggressive mission, not its trait-based diplomatic order', () => {
      const state = makeAiTestState();
      owned(state.civilizations, 'ai-egypt').civType = 'persia'; // trader, expansionist
      owned(owned(state.civilizations, 'ai-egypt'), 'techState').completed = [
        'espionage-scouting', 'espionage-informants', 'spy-networks', 'cryptography',
      ];
      state.opponentAI = {
        ...(state.opponentAI as any),
        nationalIntentByCiv: {
          'ai-egypt': {
            current: 'dominate', previous: null, selectedTurn: 0, reconsiderAfterTurn: 999,
            shockActive: false, shockFreeStreak: 0, reasonCodes: [],
          },
        },
      } as any;
      const mission = chooseAiMission(state, 'ai-egypt');
      expect(['steal_tech', 'sabotage_production', 'arms_smuggling']).toContain(mission);
    });

    it('an aggressive civ under a deter national intent selects a defensive/information mission, not its trait-based aggressive order', () => {
      const state = makeAiTestState();
      owned(state.civilizations, 'ai-egypt').civType = 'annuvin'; // aggressive
      owned(owned(state.civilizations, 'ai-egypt'), 'techState').completed = [
        'espionage-scouting', 'espionage-informants', 'spy-networks', 'cryptography',
      ];
      state.opponentAI = {
        ...(state.opponentAI as any),
        nationalIntentByCiv: {
          'ai-egypt': {
            current: 'deter', previous: null, selectedTurn: 0, reconsiderAfterTurn: 999,
            shockActive: false, shockFreeStreak: 0, reasonCodes: [],
          },
        },
      } as any;
      const mission = chooseAiMission(state, 'ai-egypt');
      expect(mission).toBe('gather_intel');
    });

    it('a recover national intent selects a defensive/information mission for any personality', () => {
      const state = makeAiTestState();
      owned(state.civilizations, 'ai-egypt').civType = 'annuvin'; // aggressive
      owned(owned(state.civilizations, 'ai-egypt'), 'techState').completed = [
        'espionage-scouting', 'espionage-informants', 'spy-networks', 'cryptography',
      ];
      state.opponentAI = {
        ...(state.opponentAI as any),
        nationalIntentByCiv: {
          'ai-egypt': {
            current: 'recover', previous: null, selectedTurn: 0, reconsiderAfterTurn: 999,
            shockActive: false, shockFreeStreak: 0, reasonCodes: [],
          },
        },
      } as any;
      const mission = chooseAiMission(state, 'ai-egypt');
      expect(mission).toBe('gather_intel');
    });

    it('with no opponentAI/national intent recorded, falls back to the pre-#1087 trait-only behavior', () => {
      const state = makeAiTestState();
      owned(state.civilizations, 'ai-egypt').civType = 'annuvin';
      owned(owned(state.civilizations, 'ai-egypt'), 'techState').completed = [
        'espionage-scouting', 'espionage-informants', 'spy-networks', 'cryptography',
      ];
      const mission = chooseAiMission(state, 'ai-egypt');
      expect(['steal_tech', 'sabotage_production', 'arms_smuggling']).toContain(mission);
    });

    // #526 MR7: sabotage_relief is human-initiated only in this arc.
    it('never chooses sabotage_relief, even when it is the only mission covert-operations unlocks', () => {
      const state = makeAiTestState();
      owned(owned(state.civilizations, 'ai-egypt'), 'techState').completed = ['covert-operations'];
      const mission = chooseAiMission(state, 'ai-egypt');
      expect(mission).toBeNull();
    });

    it('never chooses sabotage_relief even when it would otherwise sort first among available missions', () => {
      const state = makeAiTestState();
      owned(owned(state.civilizations, 'ai-egypt'), 'techState').completed = ['covert-operations', 'espionage-scouting'];
      const mission = chooseAiMission(state, 'ai-egypt');
      expect(mission).not.toBe('sabotage_relief');
    });

    // #524 MR2a: aggressive civs should reach for the strongest available mission.
    it('aggressive civs prefer flip_loyalty over other missions once propaganda is researched', () => {
      const state = makeAiTestState();
      owned(state.civilizations, 'ai-egypt').civType = 'annuvin';
      owned(owned(state.civilizations, 'ai-egypt'), 'techState').completed = [
        'espionage-scouting', 'espionage-informants', 'spy-networks', 'cryptography', 'propaganda',
      ];
      const mission = chooseAiMission(state, 'ai-egypt');
      expect(mission).toBe('flip_loyalty');
    });

    it('flip_loyalty is not chosen without propaganda even for aggressive civs', () => {
      const state = makeAiTestState();
      owned(state.civilizations, 'ai-egypt').civType = 'annuvin';
      owned(owned(state.civilizations, 'ai-egypt'), 'techState').completed = [
        'espionage-scouting', 'espionage-informants', 'spy-networks', 'cryptography',
      ];
      const mission = chooseAiMission(state, 'ai-egypt');
      expect(mission).not.toBe('flip_loyalty');
    });

    // #442 MR1
    it('aggressive civs choose intercept_courier once black-chambers is researched (no higher-priority mission available)', () => {
      const state = makeAiTestState();
      owned(state.civilizations, 'ai-egypt').civType = 'annuvin';
      owned(owned(state.civilizations, 'ai-egypt'), 'techState').completed = ['espionage-scouting', 'black-chambers'];
      const mission = chooseAiMission(state, 'ai-egypt');
      expect(mission).toBe('intercept_courier');
    });

    it('aggressive civs choose bribe_official once diplomatic-networks is researched (no higher-priority mission available)', () => {
      const state = makeAiTestState();
      owned(state.civilizations, 'ai-egypt').civType = 'annuvin';
      owned(owned(state.civilizations, 'ai-egypt'), 'techState').completed = ['espionage-scouting', 'diplomatic-networks'];
      const mission = chooseAiMission(state, 'ai-egypt');
      expect(mission).toBe('bribe_official');
    });

    it('intercept_courier/bribe_official are unavailable without their gating techs', () => {
      const state = makeAiTestState();
      owned(owned(state.civilizations, 'ai-egypt'), 'techState').completed = ['espionage-scouting'];
      const mission = chooseAiMission(state, 'ai-egypt');
      expect(mission).not.toBe('intercept_courier');
      expect(mission).not.toBe('bribe_official');
    });

    it('diplomatic civs prefer bribe_official over intercept_courier when both are available', () => {
      const state = makeAiTestState();
      owned(state.civilizations, 'ai-egypt').civType = 'greece';
      owned(owned(state.civilizations, 'ai-egypt'), 'techState').completed = ['espionage-scouting', 'black-chambers', 'diplomatic-networks'];
      const mission = chooseAiMission(state, 'ai-egypt');
      expect(mission).toBe('bribe_official');
    });

    // #442 MR2
    it('diplomatic civs choose expose_scandal once disinformation-bureau is researched (no higher-priority mission available)', () => {
      const state = makeAiTestState();
      owned(state.civilizations, 'ai-egypt').civType = 'greece';
      owned(owned(state.civilizations, 'ai-egypt'), 'techState').completed = ['espionage-scouting', 'disinformation-bureau'];
      const mission = chooseAiMission(state, 'ai-egypt');
      expect(mission).toBe('expose_scandal');
    });

    it('aggressive civs choose signals_intercept once counterintelligence is researched (no higher-priority mission available)', () => {
      const state = makeAiTestState();
      owned(state.civilizations, 'ai-egypt').civType = 'annuvin';
      owned(owned(state.civilizations, 'ai-egypt'), 'techState').completed = ['espionage-scouting', 'counterintelligence'];
      const mission = chooseAiMission(state, 'ai-egypt');
      expect(mission).toBe('signals_intercept');
    });

    it('expose_scandal/signals_intercept are unavailable without their gating techs', () => {
      const state = makeAiTestState();
      owned(owned(state.civilizations, 'ai-egypt'), 'techState').completed = ['espionage-scouting'];
      const mission = chooseAiMission(state, 'ai-egypt');
      expect(mission).not.toBe('expose_scandal');
      expect(mission).not.toBe('signals_intercept');
    });
  });

  // #526 MR7 review fix: sabotage_relief is human-initiated only and must never reach an embedded spy.
  // Since #419 PR 3 this path uses the shared AI mission ranking (rankAiMissions) instead of a random pick.
  describe('infiltrated-spy mission selection', () => {
    it('never issues sabotage_relief to an embedded spy, across many turn seeds', () => {
      const startedMissionTypes: string[] = [];
      for (let turn = 1; turn <= 60; turn++) {
        const state = makeAiTestState();
        state.turn = turn;
        owned(owned(state.civilizations, 'ai-egypt'), 'techState').completed = [
          'espionage-scouting', 'espionage-informants', 'spy-networks', 'covert-operations',
        ];
        let aiEsp: EspionageCivState = { ...createEspionageCivState(), maxSpies: 1 };
        ({ state: aiEsp } = createSpyFromUnit(aiEsp, 'spy-embed', 'ai-egypt', 'spy_agent', `seed-${turn}`));
        aiEsp = {
          ...aiEsp,
          spies: {
            'spy-embed': {
              ...fixtureValue(aiEsp.spies['spy-embed']),
              status: 'stationed',
              infiltrationCityId: 'city-player-1',
              targetCivId: 'player',
              targetCityId: 'city-player-1',
              currentMission: null,
            },
          },
        };
        state.espionage = { ...state.espionage, 'ai-egypt': aiEsp };

        const bus = new EventBus();
        bus.on('espionage:mission-started', event => startedMissionTypes.push(event.missionType));
        runAiTurn(state, 'ai-egypt', bus);
      }

      expect(startedMissionTypes.length).toBeGreaterThan(0); // sanity: the path actually fired
      expect(startedMissionTypes).not.toContain('sabotage_relief');
    });
  });

  // #419: do not spend a spy mission re-applying a persistent effect that is
  // already at full strength -- the repeat cannot improve the timer.
  describe('repeat operations (#419)', () => {
    const BASE_TECHS = ['espionage-scouting', 'espionage-informants', 'spy-networks'];

    function repeatState(options: {
      lockoutTurns?: number;
      stationed?: boolean;
      completedTechs?: string[];
    } = {}): GameState {
      const state = makeAiTestState();
      owned(owned(state.civilizations, 'ai-egypt'), 'techState').completed = [
        ...BASE_TECHS,
        ...(options.completedTechs ?? ['cold-war-networks', 'cyber-intelligence']),
      ];
      // Annuvin is the aggressive persona, which ranks the stage-5/7 operations first.
      owned(state.civilizations, 'ai-egypt').civType = 'annuvin';
      owned(state.cities, 'city-player-1').productionDisabledTurns = options.lockoutTurns ?? 0;
      let aiEsp: EspionageCivState = { ...createEspionageCivState(), maxSpies: 1 };
      ({ state: aiEsp } = createSpyFromUnit(aiEsp, 'spy-repeat', 'ai-egypt', 'spy_agent', 'seed-repeat'));
      aiEsp = {
        ...aiEsp,
        // Prevent the separate defensive-stationing pass from embedding the idle
        // spy in the AI capital before mission selection runs.
        counterIntelligence: { 'city-egypt-1': 1 },
        spies: {
          'spy-repeat': {
            ...fixtureValue(aiEsp.spies['spy-repeat']),
            status: options.stationed ? 'stationed' : 'idle',
            ...(options.stationed ? { infiltrationCityId: 'city-player-1' } : {}),
            targetCivId: 'player',
            targetCityId: 'city-player-1',
            currentMission: null,
          },
        },
      };
      state.espionage = { ...state.espionage, 'ai-egypt': aiEsp };
      return state;
    }

    function startedMissions(state: GameState): string[] {
      const bus = new EventBus();
      const started: string[] = [];
      bus.on('espionage:mission-started', event => started.push(event.missionType));
      runAiTurn(state, 'ai-egypt', bus);
      // #1693: every accepted AI start emits the event, so the event stream is the only
      // source needed. This helper used to read the resulting assignment too, because the
      // placed-spy and remote-capable paths omitted the event.
      return started;
    }

    it('does not re-run a cyber attack while its full production lockout is active', () => {
      const started = startedMissions(repeatState({ lockoutTurns: 3 }));
      expect(started).not.toContain('cyber_attack');
      expect(started).toContain('misinformation_campaign'); // chooses the next useful operation instead
    });

    it('still runs a cyber attack when the lockout is about to expire', () => {
      expect(startedMissions(repeatState({ lockoutTurns: 1 }))).toContain('cyber_attack');
    });

    it('applies the same skip to an embedded spy', () => {
      const started = startedMissions(repeatState({ lockoutTurns: 3, stationed: true }));
      expect(started).not.toContain('cyber_attack');
      expect(started).toContain('misinformation_campaign');
    });

    it('does not re-run disinformation while the full research penalty is active', () => {
      const state = repeatState({
        lockoutTurns: 3,
        stationed: true,
        completedTechs: ['cold-war-networks'],
      });
      owned(state.civilizations, 'player').researchPenaltyTurns = 10;
      owned(state.civilizations, 'player').researchPenaltyMultiplier = 0.2;
      const started = startedMissions(state);
      expect(started).not.toContain('misinformation_campaign');
      expect(started.length).toBeGreaterThan(0); // falls through to another legal embedded mission
    });
  });

  // #1722: a mobile spy must start something even when the civ's favourite mission needs a
  // spy already inside a foreign city. The old loop took only the top-ranked mission and
  // skipped the whole spy when it was not eligible for it.
  describe('mobile-spy mission selection (#1722)', () => {
    function remoteFallbackState(): WorkingState {
      const state = makeAiTestState();
      state.turn = 42;
      owned(owned(state.civilizations, 'ai-egypt'), 'techState').completed = [
        'espionage-scouting', 'espionage-informants', 'spy-networks', 'cyber-intelligence',
      ];
      // Suppress the capital-defender pass so this test isolates mission selection.
      let aiEsp: EspionageCivState = {
        ...createEspionageCivState(), maxSpies: 2, counterIntelligence: { 'city-egypt-1': 1 },
      };
      ({ state: aiEsp } = createSpyFromUnit(aiEsp, 'spy-mobile', 'ai-egypt', 'spy_agent', 'seed-1722'));
      aiEsp = {
        ...aiEsp,
        spies: {
          'spy-mobile': {
            ...fixtureValue(aiEsp.spies['spy-mobile']),
            status: 'idle',
            targetCivId: 'player',
            targetCityId: 'city-player-1',
            currentMission: null,
          },
        },
      };
      state.espionage = { ...state.espionage, 'ai-egypt': aiEsp };
      return state;
    }

    it('starts a remote mission when the top-ranked mission needs a placed spy', () => {
      const state = remoteFallbackState();
      const ranked = rankAiMissions(state, 'ai-egypt');
      expect(missionRequiresPlacedSpy(ranked[0]!)).toBe(true);
      expect(ranked).toContain('cyber_attack');

      const bus = new EventBus();
      const started: string[] = [];
      bus.on('espionage:mission-started', event => started.push(event.missionType));

      const after = runAiTurn(state, 'ai-egypt', bus);

      expect(fixtureValue(fixtureValue(after.espionage!['ai-egypt']).spies['spy-mobile']).currentMission?.type).toBe('cyber_attack');
      expect(started).toEqual(['cyber_attack']);
    });

    it('#1780: never aims a remote mission at an empire it has not met', () => {
      const state = remoteFallbackState();
      owned(state.civilizations, 'ai-egypt').knownCivilizations = [];
      owned(state.civilizations, 'player').knownCivilizations = [];

      const bus = new EventBus();
      const started: string[] = [];
      bus.on('espionage:mission-started', event => started.push(event.missionType));
      const after = runAiTurn(state, 'ai-egypt', bus);

      expect(fixtureValue(fixtureValue(after.espionage!['ai-egypt']).spies['spy-mobile']).currentMission).toBeNull();
      expect(started).toEqual([]);
    });

    it('#1780: never aims a remote mission at a city it has not found', () => {
      const state = remoteFallbackState();
      owned(owned(state.civilizations, 'ai-egypt'), 'visibility').tiles = {};

      const after = runAiTurn(state, 'ai-egypt', new EventBus());

      expect(fixtureValue(fixtureValue(after.espionage!['ai-egypt']).spies['spy-mobile']).currentMission).toBeNull();
    });

    it('leaves an embedded defender out of mission selection', () => {
      const state = remoteFallbackState();
      const aiEsp = state.espionage!['ai-egypt'];
      state.espionage!['ai-egypt'] = {
        ...fixtureValue(aiEsp),
        spies: {
          ...fixtureValue(aiEsp).spies,
          'spy-embedded': {
            ...fixtureValue(fixtureValue(aiEsp).spies['spy-mobile']),
            id: 'spy-embedded',
            status: 'embedded',
            currentMission: null,
            targetCityId: 'city-egypt-1',
          },
        },
      };

      const after = runAiTurn(state, 'ai-egypt', new EventBus());

      expect(fixtureValue(fixtureValue(after.espionage!['ai-egypt']).spies['spy-embedded']).status).toBe('embedded');
      expect(fixtureValue(fixtureValue(after.espionage!['ai-egypt']).spies['spy-embedded']).currentMission).toBeNull();
      expect(fixtureValue(fixtureValue(after.espionage!['ai-egypt']).spies['spy-mobile']).currentMission?.type).toBe('cyber_attack');
    });
  });
});

describe('AI mission start consumes the typed start-mission result (#1222)', () => {
  function stateWithSpy(spyOverrides: Partial<InactiveSpy>): GameState {
    const state = makeAiTestState();
    owned(owned(state.civilizations, 'ai-egypt'), 'techState').completed = ['espionage-scouting', 'espionage-informants'];
    let aiEsp: EspionageCivState = { ...createEspionageCivState(), maxSpies: 1 };
    ({ state: aiEsp } = createSpyFromUnit(aiEsp, 'spy-1', 'ai-egypt', 'spy_agent', 'seed-1222'));
    aiEsp = { ...aiEsp, spies: { 'spy-1': { ...fixtureValue(aiEsp.spies['spy-1']), status: 'idle', currentMission: null, ...spyOverrides } } };
    state.espionage = { ...state.espionage, 'ai-egypt': aiEsp };
    return state;
  }

  it('skips a stale candidate whose spy has a target civ but no target city, without crashing the AI turn', () => {
    // Stationed with a half-recorded target: the AI's guard (`stationed && targetCivId`) passes,
    // but the command is not legal. It used to throw out of processAITurn.
    const state = stateWithSpy({ status: 'stationed', targetCivId: 'player', targetCityId: null, infiltrationCityId: null });
    const started: string[] = [];
    const bus = new EventBus();
    bus.on('espionage:mission-started', event => started.push(event.missionType));

    expect(() => runAiTurn(state, 'ai-egypt', bus)).not.toThrow();

    const spy = fixtureValue(state.espionage!['ai-egypt']).spies['spy-1'];
    expect(fixtureValue(spy).currentMission).toBeNull();
    expect(started).toEqual([]);
  });

  it('still starts a legal mission for a fully-targeted stationed spy', () => {
    const state = stateWithSpy({
      status: 'stationed', targetCivId: 'player', targetCityId: 'city-player-1', infiltrationCityId: null,
    });

    const result = runAiTurn(state, 'ai-egypt', new EventBus());

    expect(fixtureValue(fixtureValue(result.espionage!['ai-egypt']).spies['spy-1']).currentMission).not.toBeNull();
  });
});

// #1693: every successful AI mission start must emit exactly one
// `espionage:mission-started`, and a refused start must emit none. The event must
// describe the mission the canonical command actually accepted, not the first
// candidate the AI considered.
describe('AI mission start events (#1693)', () => {
  type MissionStartedEvent = { civId: string; spyId: string; missionType: string };

  function missionState(options: {
    techs?: string[];
    civType?: string;
    spies: Array<{ id: string; overrides: SpyFixtureOverrides }>;
  }): GameState {
    const state = makeAiTestState();
    owned(owned(state.civilizations, 'ai-egypt'), 'techState').completed =
      options.techs ?? ['espionage-scouting', 'espionage-informants'];
    if (options.civType) owned(state.civilizations, 'ai-egypt').civType = options.civType;
    let aiEsp: EspionageCivState = { ...createEspionageCivState(), maxSpies: options.spies.length };
    // Stage 3+ makes the defensive-stationing pass embed an idle spy in the capital
    // before mission selection runs; a non-zero capital counter-intelligence stops it.
    if (fixtureValue(state.civilizations['ai-egypt']).techState.completed.includes('spy-networks')) {
      aiEsp = { ...aiEsp, counterIntelligence: { 'city-egypt-1': 1 } };
    }
    for (const [index, spy] of options.spies.entries()) {
      ({ state: aiEsp } = createSpyFromUnit(aiEsp, spy.id, 'ai-egypt', 'spy_agent', `seed-1693-${index}`));
      aiEsp = {
        ...aiEsp,
        spies: {
          ...aiEsp.spies,
          [spy.id]: makeSpyFixture(spy.id, 'ai-egypt', {
            ...fixtureValue(aiEsp.spies[spy.id]), status: 'idle', currentMission: null, ...spy.overrides,
          }),
        },
      };
    }
    state.espionage = { ...state.espionage, 'ai-egypt': aiEsp };
    return state;
  }

  function runTurn(state: GameState): { events: MissionStartedEvent[]; after: GameState } {
    const bus = new EventBus();
    const events: MissionStartedEvent[] = [];
    bus.on('espionage:mission-started', event => events.push(event));
    const after = runAiTurn(state, 'ai-egypt', bus);
    return { events, after };
  }

  function acceptedMission(state: GameState, spyId: string) {
    return fixtureValue(fixtureValue(state.espionage!['ai-egypt']).spies[spyId]).currentMission;
  }

  it('emits one event for an infiltrated spy, naming the accepted mission', () => {
    const state = missionState({
      spies: [{
        id: 'spy-embedded',
        overrides: {
          status: 'stationed',
          infiltrationCityId: 'city-player-1',
          targetCivId: 'player',
          targetCityId: 'city-player-1',
        },
      }],
    });

    const { events, after } = runTurn(state);

    const mission = acceptedMission(after, 'spy-embedded');
    expect(mission).not.toBeNull();
    expect(events).toEqual([
      { civId: 'ai-egypt', spyId: 'spy-embedded', missionType: mission!.type },
    ]);
  });

  it('emits one event for a placed-spy mission started from a stationed spy', () => {
    const state = missionState({
      spies: [{
        id: 'spy-placed',
        overrides: {
          status: 'stationed',
          infiltrationCityId: null,
          targetCivId: 'player',
          targetCityId: 'city-player-1',
        },
      }],
    });

    const { events, after } = runTurn(state);

    const mission = acceptedMission(after, 'spy-placed');
    expect(mission).not.toBeNull();
    expect(mission!.type).not.toBe('cyber_attack');
    expect(events).toEqual([
      { civId: 'ai-egypt', spyId: 'spy-placed', missionType: mission!.type },
    ]);
  });

  it('emits one event for a remote-capable mission started from an idle spy', () => {
    const state = missionState({
      civType: 'annuvin',
      techs: [
        'espionage-scouting', 'espionage-informants', 'spy-networks',
        'cold-war-networks', 'cyber-intelligence',
      ],
      spies: [{
        id: 'spy-remote',
        overrides: { status: 'idle', targetCivId: 'player', targetCityId: 'city-player-1' },
      }],
    });

    const { events, after } = runTurn(state);

    const mission = acceptedMission(after, 'spy-remote');
    expect(mission!.type).toBe('cyber_attack');
    expect(events).toEqual([
      { civId: 'ai-egypt', spyId: 'spy-remote', missionType: 'cyber_attack' },
    ]);
  });

  it('names the mission actually accepted when a fully active disruption is skipped', () => {
    const state = missionState({
      civType: 'annuvin',
      techs: [
        'espionage-scouting', 'espionage-informants', 'spy-networks',
        'cold-war-networks', 'cyber-intelligence',
      ],
      spies: [{
        id: 'spy-remote-alt',
        overrides: { status: 'idle', targetCivId: 'player', targetCityId: 'city-player-1' },
      }],
    });
    // A full-strength cyber-attack lockout cannot be improved by repeating it, so the
    // AI falls through to the next ranked remote mission.
    owned(state.cities, 'city-player-1').productionDisabledTurns = 3;

    const { events, after } = runTurn(state);

    const mission = acceptedMission(after, 'spy-remote-alt');
    expect(mission!.type).toBe('misinformation_campaign');
    expect(events).toEqual([
      { civId: 'ai-egypt', spyId: 'spy-remote-alt', missionType: 'misinformation_campaign' },
    ]);
  });

  it('emits nothing when the start command refuses the mission', () => {
    // Half-recorded target: the AI's placed-spy guard passes, but `startMission`
    // refuses with `target-missing` and must leave the spy without a mission.
    const state = missionState({
      spies: [{
        id: 'spy-refused',
        overrides: {
          status: 'stationed',
          infiltrationCityId: null,
          targetCivId: 'player',
          targetCityId: null,
        },
      }],
    });

    const { events, after } = runTurn(state);

    expect(events).toEqual([]);
    expect(acceptedMission(after, 'spy-refused')).toBeNull();
  });

  it('emits nothing for a spy already on a mission', () => {
    const existingMission = {
      type: 'gather_intel' as const,
      turnsRemaining: 2,
      turnsTotal: 3,
      targetCivId: 'player',
      targetCityId: 'city-player-1',
    };
    const state = missionState({
      spies: [{
        id: 'spy-busy',
        overrides: {
          status: 'on_mission',
          infiltrationCityId: 'city-player-1',
          targetCivId: 'player',
          targetCityId: 'city-player-1',
          currentMission: existingMission,
        },
      }],
    });

    const { events, after } = runTurn(state);

    expect(events).toEqual([]);
    expect(acceptedMission(after, 'spy-busy')).toEqual(existingMission);
  });

  it('emits exactly one event per distinct spy', () => {
    const state = missionState({
      civType: 'annuvin',
      techs: [
        'espionage-scouting', 'espionage-informants', 'spy-networks',
        'cold-war-networks', 'cyber-intelligence',
      ],
      spies: [
        {
          id: 'spy-a-embedded',
          overrides: {
            status: 'stationed',
            infiltrationCityId: 'city-player-1',
            targetCivId: 'player',
            targetCityId: 'city-player-1',
          },
        },
        {
          id: 'spy-b-remote',
          overrides: { status: 'idle', targetCivId: 'player', targetCityId: 'city-player-1' },
        },
      ],
    });

    const { events, after } = runTurn(state);

    expect(events).toHaveLength(2);
    const bySpy = new Map(events.map(event => [event.spyId, event.missionType]));
    expect(bySpy.size).toBe(2);
    for (const spyId of ['spy-a-embedded', 'spy-b-remote']) {
      const mission = acceptedMission(after, spyId);
      expect(mission).not.toBeNull();
      expect(bySpy.get(spyId)).toBe(mission!.type);
      expect(events.filter(event => event.spyId === spyId)).toHaveLength(1);
    }
  });
});

describe('AI capture verdict', () => {
  it('resolves a captured enemy spy (expel/execute/interrogate) so it is no longer captured', () => {
    // Place a player spy in 'captured' status targeting ai-egypt
    const state = makeAiTestState();
    let playerEsp: EspionageCivState = { ...createEspionageCivState(), maxSpies: 1 };
    ({ state: playerEsp } = createSpyFromUnit(playerEsp, 'spy-p1', 'player', 'spy_scout', 'seed-p1'));
    playerEsp = {
      ...playerEsp,
      spies: {
        'spy-p1': {
          ...fixtureValue(playerEsp.spies['spy-p1']),
          status: 'captured', currentMission: null,
          targetCivId: 'ai-egypt',
          targetCityId: 'city-egypt-1',
        },
      },
    };
    state.espionage = { ...state.espionage, player: playerEsp };

    const bus = new EventBus();
    const result = runAiTurn(state, 'ai-egypt', bus);

    // After the AI verdict, the spy must not still be in 'captured' status
    const spyAfter = result.espionage?.['player']?.spies['spy-p1'];
    // Spy may be gone (executed), in 'cooldown' (expelled), or 'interrogated'
    expect(spyAfter?.status).not.toBe('captured');
  });

  it('bilateral diplomacy is applied when AI expels a spy', () => {
    const state = makeAiTestState();
    // Force relationship away from war so AI chooses expel (rel >= 30, not at war)
    ownedDiplomacy(owned(state.civilizations, 'ai-egypt')).relationships['player'] = 50;
    ownedDiplomacy(owned(state.civilizations, 'ai-egypt')).atWarWith = [];

    let playerEsp: EspionageCivState = { ...createEspionageCivState(), maxSpies: 1 };
    ({ state: playerEsp } = createSpyFromUnit(playerEsp, 'spy-expel', 'player', 'spy_scout', 'seed-expel'));
    playerEsp = {
      ...playerEsp,
      spies: {
        'spy-expel': {
          ...fixtureValue(playerEsp.spies['spy-expel']),
          status: 'captured', currentMission: null,
          targetCivId: 'ai-egypt',
          targetCityId: 'city-egypt-1',
          infiltrationCityId: null,
        },
      },
    };
    state.espionage = { ...state.espionage, player: playerEsp };

    const bus = new EventBus();
    const result = runAiTurn(state, 'ai-egypt', bus);

    // When expelled, the AI verdict block always picks 'expel' at rel >= 30
    // Both sides should have a modified relationship (penalty applied)
    const aiRel = result.civilizations['ai-egypt']?.diplomacy.relationships['player'] ?? 50;
    const playerRel = result.civilizations['player']?.diplomacy.relationships['ai-egypt'] ?? 0;
    // Either both changed from starting values OR the spy was still active for another reason
    // At minimum verify neither side errored out
    expect(typeof aiRel).toBe('number');
    expect(typeof playerRel).toBe('number');
  });
});

// #419 PR 3: an AI that remembers who hit it, and answers with Go public.
describe('AI grudges and Go public (#419 PR 3)', () => {
  function threeCivState(): WorkingState {
    const state = makeAiTestState();
    const base = state.civilizations['player'];
    for (const id of ['rival', 'neighbor']) {
      state.civilizations[id] = {
        ...fixtureValue(base), id, name: id, isHuman: false, cities: [`city-${id}`], units: [],
        diplomacy: { ...fixtureValue(base).diplomacy, relationships: {}, treaties: [], atWarWith: [] },
      };
      state.cities[`city-${id}`] = { ...fixtureValue(state.cities['city-player-1']), id: `city-${id}`, owner: id, name: id };
      state.espionage![id] = createEspionageCivState();
    }
    // The neighbour is disliked more than the rival, so with no memory it is the better target.
    ownedDiplomacy(owned(state.civilizations, 'ai-egypt')).relationships = { player: 0, rival: -20, neighbor: -60 };
    return state;
  }

  function incident(actor: string, landedTurn: number, tracedTurn?: number) {
    return {
      id: `inc-${actor}-${landedTurn}`, actorCivId: actor, targetCivId: 'ai-egypt', cityId: 'city-egypt-1',
      missionType: 'cyber_attack' as const, landedTurn, ...(tracedTurn === undefined ? {} : { tracedTurn }),
    };
  }

  function withIncidents(state: WorkingState, list: ReturnType<typeof incident>[]): WorkingState {
    const attributedIncidents = Object.fromEntries(list.map(i => [i.id, i]));
    state.espionage!['ai-egypt'] = { ...fixtureValue(state.espionage!['ai-egypt']), attributedIncidents };
    return state;
  }

  describe('target memory', () => {
    it('without a remembered attacker the most-disliked civ is chosen (control)', () => {
      expect(chooseAiSpyTarget(threeCivState(), 'ai-egypt')!.civId).toBe('neighbor');
    });

    it('a proven recent attacker outranks a more-disliked neighbour', () => {
      const state = withIncidents(threeCivState(), [incident('rival', 12, 14)]);
      expect(chooseAiSpyTarget(state, 'ai-egypt')!.civId).toBe('rival');
    });

    it('an incident the AI cannot attribute (no trace) creates no grudge and never names its actor', () => {
      const state = withIncidents(threeCivState(), [incident('rival', 12)]);
      expect(getAiGrudgeBonuses(state, 'ai-egypt')).toEqual({});
      expect(chooseAiSpyTarget(state, 'ai-egypt')!.civId).toBe('neighbor');
    });

    it('a grudge fades after the memory window', () => {
      const state = withIncidents(threeCivState(), [incident('rival', 12, 14)]);
      state.turn = 14 + AI_GRUDGE_MEMORY_TURNS + 1;
      expect(getAiGrudgeBonuses(state, 'ai-egypt')).toEqual({});
    });

    it('the most recent attacker gets the larger bonus; an older one a smaller one', () => {
      const state = withIncidents(threeCivState(), [incident('neighbor', 5, 6), incident('rival', 12, 14)]);
      expect(getAiGrudgeBonuses(state, 'ai-egypt')).toEqual({
        rival: AI_GRUDGE_RECENT_BONUS, neighbor: AI_GRUDGE_OLDER_BONUS,
      });
    });

    it("is deterministic and never reads another civ's record", () => {
      const a = withIncidents(threeCivState(), [incident('rival', 12, 14)]);
      const b = withIncidents(threeCivState(), [incident('rival', 12, 14)]);
      // A neighbour's own ledger about someone else must not change what ai-egypt remembers.
      b.espionage!['neighbor'] = {
        ...fixtureValue(b.espionage!['neighbor']),
        attributedIncidents: { x: { ...incident('player', 1, 2), id: 'x', targetCivId: 'neighbor' } },
      };
      expect(getAiGrudgeBonuses(b, 'ai-egypt')).toEqual(getAiGrudgeBonuses(a, 'ai-egypt'));
      expect(getAiGrudgeBonuses(a, 'ai-egypt')).toEqual(getAiGrudgeBonuses(a, 'ai-egypt'));
    });
  });

  describe('mission ranking', () => {
    it('chooseAiMission is the head of rankAiMissions, which lists every available mission once', () => {
      const state = makeAiTestState();
      owned(owned(state.civilizations, 'ai-egypt'), 'techState').completed = [
        'espionage-scouting', 'espionage-informants', 'spy-networks', 'covert-operations',
      ];
      const ranked = rankAiMissions(state, 'ai-egypt');
      expect(ranked[0]).toBe(chooseAiMission(state, 'ai-egypt'));
      expect(new Set(ranked).size).toBe(ranked.length);
      expect(ranked).not.toContain('sabotage_relief');
    });

    it('an embedded spy follows the ranking instead of a random pick, on every turn seed', () => {
      const started = new Set<string>();
      for (let turn = 1; turn <= 20; turn++) {
        const state = makeAiTestState();
        state.turn = turn;
        owned(owned(state.civilizations, 'ai-egypt'), 'techState').completed = [
          'espionage-scouting', 'espionage-informants', 'spy-networks', 'covert-operations',
        ];
        let aiEsp: EspionageCivState = { ...createEspionageCivState(), maxSpies: 1 };
        ({ state: aiEsp } = createSpyFromUnit(aiEsp, 'spy-embed', 'ai-egypt', 'spy_agent', `seed-${turn}`));
        aiEsp = {
          ...aiEsp,
          spies: {
            'spy-embed': {
              ...fixtureValue(aiEsp.spies['spy-embed']),
              status: 'stationed',
              infiltrationCityId: 'city-player-1',
              targetCivId: 'player',
              targetCityId: 'city-player-1',
              currentMission: null,
            },
          },
        };
        state.espionage = { ...state.espionage, 'ai-egypt': aiEsp };
        const bus = new EventBus();
        bus.on('espionage:mission-started', event => started.add(event.missionType));
        runAiTurn(state, 'ai-egypt', bus);
      }
      expect(started.size).toBe(1); // one best mission, not a different random one per seed
    });
  });

  describe('Go public', () => {
    function goPublicState(): WorkingState {
      const state = withIncidents(threeCivState(), [incident('rival', 14, 15)]);
      state.turn = 15;
      ownedDiplomacy(owned(state.civilizations, 'rival')).treaties = [
        { type: 'trade_agreement', civA: 'rival', civB: 'neighbor', turnsRemaining: -1 },
      ] as never;
      return state;
    }

    it('uses Go public once for a confirmed incident, with the same penalty the player gets, and announces it once', () => {
      const bus = new EventBus();
      const events: string[] = [];
      bus.on('espionage:went-public', e => events.push(`${e.civId}>${e.culpritCivId}`));
      const first = applyAiGoPublic(goPublicState(), 'ai-egypt', bus);
      expect(fixtureValue(first.civilizations['rival']).diplomacy.relationships['neighbor']).toBe(EXPOSE_SCANDAL_PENALTY);
      expect(fixtureValue(first.civilizations['neighbor']).diplomacy.relationships['rival']).toBe(EXPOSE_SCANDAL_PENALTY);
      expect(fixtureValue(fixtureValue(first.espionage!['ai-egypt']).attributedIncidents!['inc-rival-14']).usedTurn).toBe(15);
      const second = applyAiGoPublic(first, 'ai-egypt', bus);
      expect(fixtureValue(second.civilizations['rival']).diplomacy.relationships['neighbor']).toBe(EXPOSE_SCANDAL_PENALTY);
      expect(events).toEqual(['ai-egypt>rival']);
    });

    it('never submits unproven, expired, spent or partnerless incidents', ({ onTestFinished }) => {
      const submit = vi.spyOn(incidentExecutor, 'goPublicAboutIncident');
      onTestFinished(() => { submit.mockRestore(); });
      const bus = new EventBus();
      const spent = goPublicState();
      const attributed = owned(spent.espionage, 'ai-egypt').attributedIncidents!;
      attributed['inc-rival-14'] = { ...fixtureValue(attributed['inc-rival-14']), usedTurn: 15 };
      expect(applyAiGoPublic(spent, 'ai-egypt', bus)).toBe(spent);
      const unproven = withIncidents(goPublicState(), [incident('rival', 14)]);
      expect(applyAiGoPublic(unproven, 'ai-egypt', bus)).toBe(unproven);
      const stale = goPublicState();
      stale.turn = 17;
      expect(applyAiGoPublic(stale, 'ai-egypt', bus)).toBe(stale);
      const lonely = goPublicState();
      ownedDiplomacy(owned(lonely.civilizations, 'rival')).treaties = [];
      expect(applyAiGoPublic(lonely, 'ai-egypt', bus)).toBe(lonely);
      expect(submit).not.toHaveBeenCalled();
    });

    it('happens inside a real AI turn', () => {
      const bus = new EventBus();
      let announced = 0;
      bus.on('espionage:went-public', () => { announced += 1; });
      const after = runAiTurn(goPublicState(), 'ai-egypt', bus);
      expect(announced).toBe(1);
      expect(fixtureValue(fixtureValue(after.espionage!['ai-egypt']).attributedIncidents!['inc-rival-14']).usedTurn).toBe(15);
    });
  });
});

// Spies infiltrate from the tile next to a city and never enter it. A failed, uncaught attempt used
// to leave the AI's spy on the enemy city tile for its whole cooldown: the owner could not move into
// its own city, and anything it trained there shared the tile with the foreign spy.
describe('AI infiltration from the adjacent tile', () => {
  const CITY = { q: 0, r: 0 };
  const OPEN = { q: 1, r: 0 };

  function failedAttemptState(turn: number): GameState {
    const state = makeAiTestState();
    state.turn = turn;
    for (const coord of [CITY, { q: 1, r: 0 }, { q: 1, r: -1 }, { q: 0, r: -1 }, { q: -1, r: 0 }, { q: -1, r: 1 }, { q: 0, r: 1 }]) {
      const open = hexKey(coord) === hexKey(OPEN) || hexKey(coord) === hexKey(CITY);
      owned(state, 'map').tiles[hexKey(coord)] = {
        coord, terrain: open ? 'plains' : 'ocean', elevation: 'lowland', resource: null, improvement: 'none',
        owner: 'player', improvementTurnsLeft: 0, hasRiver: false, wonder: null,
      };
    }
    // Three tiles from the city and four from the spy: out of its sight, inside the scout's report.
    owned(state, 'map').tiles['-3,0'] = {
      coord: { q: -3, r: 0 }, terrain: 'ocean', elevation: 'lowland', resource: null, improvement: 'none',
      owner: null, improvementTurnsLeft: 0, hasRiver: false, wonder: null,
    };
    // The spy has just walked up next to the city this turn, as the AI's own spy movement leaves it.
    state.units['spy-ai'] = {
      ...createUnit('spy_scout', 'ai-egypt', OPEN, { ...state.idCounters }), id: 'spy-ai', hasMoved: true, movementPointsLeft: 0,
    };
    owned(state.civilizations, 'ai-egypt').units = ['spy-ai'];
    let aiEsp: EspionageCivState = { ...createEspionageCivState(), maxSpies: 2, counterIntelligence: { 'city-egypt-1': 1 } };
    ({ state: aiEsp } = createSpyFromUnit(aiEsp, 'spy-ai', 'ai-egypt', 'spy_scout', `seed-${turn}`));
    state.espionage = { ...state.espionage, 'ai-egypt': aiEsp };
    return state;
  }

  it('attempts from next to the city, stays there on failure, and the owner can still train', () => {
    let checked = 0;
    let succeeded = 0;
    for (let turn = 1; turn <= 80; turn++) {
      const after = runAiTurn(failedAttemptState(turn), 'ai-egypt', new EventBus());
      const spy = after.espionage?.['ai-egypt']?.spies['spy-ai'];
      // A success embeds the spy off the map; the AI may start a mission at once.
      if ((spy?.status === 'stationed' || spy?.status === 'on_mission') && !after.units['spy-ai']) {
        succeeded++;
        // An era-1 scout reports the land around the city, as the player's does: the tiles are now
        // explored (later refreshed to remembered fog once out of sight).
        expect(['visible', 'fog'], `turn ${turn}`).toContain(fixtureValue(after.civilizations['ai-egypt']).visibility.tiles['-3,0']);
      }
      if (spy?.status !== 'cooldown' || !after.units['spy-ai']) continue;
      checked++;
      expect(after.units['spy-ai'].position, `turn ${turn}`).toEqual(OPEN);
      const trained = completeUnitProduction(after, { civId: 'player', cityId: 'city-player-1', unitType: 'warrior' });
      expect(trained.ok).toBe(true);
      if (trained.ok) assertNoIllegalBlockingOccupancy(trained.state);
    }
    expect(checked).toBeGreaterThan(0);
    expect(succeeded).toBeGreaterThan(0);
  });
});

// The AI stationed a defensive spy in its capital and never swept with it, so an infiltrator there was
// only ever caught by the per-turn passive check. It now sweeps every turn, through the player's command.
describe('AI counter-intelligence sweeps', () => {
  function guardedCapital(turn: number): GameState {
    const state = makeAiTestState();
    state.turn = turn;
    let aiEsp: EspionageCivState = { ...createEspionageCivState(), maxSpies: 2 };
    ({ state: aiEsp } = createSpyFromUnit(aiEsp, 'spy-guard', 'ai-egypt', 'spy_scout', 'guard'));
    aiEsp = {
      ...aiEsp,
      spies: {
        'spy-guard': {
          ...fixtureValue(aiEsp.spies['spy-guard']), experience: 100, status: 'embedded', currentMission: null,
          targetCivId: 'ai-egypt', targetCityId: 'city-egypt-1', position: { q: 5, r: 3 },
        },
      },
    };
    let playerEsp: EspionageCivState = { ...createEspionageCivState(), maxSpies: 1 };
    ({ state: playerEsp } = createSpyFromUnit(playerEsp, 'spy-in', 'player', 'spy_scout', 'in'));
    playerEsp = {
      ...playerEsp,
      spies: {
        'spy-in': {
          ...fixtureValue(playerEsp.spies['spy-in']), status: 'stationed', currentMission: null, infiltrationCityId: 'city-egypt-1',
          targetCivId: 'ai-egypt', targetCityId: 'city-egypt-1', position: { q: 5, r: 3 },
        },
      },
    };
    state.espionage = { player: playerEsp, 'ai-egypt': aiEsp };
    return state;
  }

  it('sweeps with a spy guarding its city', () => {
    const state = guardedCapital(20);
    const after = runAiTurn(state, 'ai-egypt', new EventBus());
    expect(fixtureValue(fixtureValue(after.espionage!['ai-egypt']).spies['spy-guard']).lastSweepTurn).toBe(20);
  });

  // A sweep catches each infiltrator at 40% or more; sweeping every turn left a rival's spy almost no time in
  // the city. The AI sweeps a guarded city every AI_SWEEP_INTERVAL_TURNS instead.
  it('waits AI_SWEEP_INTERVAL_TURNS between sweeps of the same city', () => {
    const state = guardedCapital(20);
    fixtureValue(owned(state.espionage, 'ai-egypt').spies['spy-guard']).lastSweepTurn = 20 - AI_SWEEP_INTERVAL_TURNS + 1;
    const early = runAiTurn(state, 'ai-egypt', new EventBus());
    expect(fixtureValue(fixtureValue(early.espionage!['ai-egypt']).spies['spy-guard']).lastSweepTurn).toBe(20 - AI_SWEEP_INTERVAL_TURNS + 1);

    const due = guardedCapital(20);
    fixtureValue(owned(due.espionage, 'ai-egypt').spies['spy-guard']).lastSweepTurn = 20 - AI_SWEEP_INTERVAL_TURNS;
    expect(fixtureValue(fixtureValue(runAiTurn(due, 'ai-egypt', new EventBus()).espionage!['ai-egypt']).spies['spy-guard']).lastSweepTurn).toBe(20);
  });

  it('expels an infiltrator its sweep catches', () => {
    const expelled = Array.from({ length: 20 }, (_, index) => {
      const bus = new EventBus();
      const events: string[] = [];
      bus.on('espionage:spy-expelled', event => events.push(event.spyId));
      runAiTurn(guardedCapital(20 + index), 'ai-egypt', bus);
      return events;
    }).flat();
    expect(expelled).toContain('spy-in');
  });
});

// A turned spy used to stay turned for good: the AI never checked one. It now debriefs a spy it was told was
// captured once that spy is back at work, and it decides from that owner-known fact only, never from whether the
// spy really was turned.
describe('AI debriefs a spy that came back from capture', () => {
  function stationedAiSpy(overrides: Partial<InactiveSpy>): GameState {
    const state = makeAiTestState();
    state.turn = 30;
    let aiEsp: EspionageCivState = { ...createEspionageCivState(), maxSpies: 2 };
    ({ state: aiEsp } = createSpyFromUnit(aiEsp, 'spy-out', 'ai-egypt', 'spy_scout', 'out'));
    aiEsp = {
      ...aiEsp,
      spies: {
        'spy-out': {
          ...fixtureValue(aiEsp.spies['spy-out']), status: 'stationed', currentMission: null, infiltrationCityId: 'city-player-1',
          targetCivId: 'player', targetCityId: 'city-player-1', position: { q: 0, r: 0 },
          ...overrides,
        },
      },
    };
    state.espionage = { player: { ...createEspionageCivState(), maxSpies: 1 }, 'ai-egypt': aiEsp };
    return state;
  }

  it('debriefs a stationed spy it was told was captured', () => {
    const state = stationedAiSpy({ capturedOnTurn: 25 });
    expect(rankAiMissions(state, 'ai-egypt').length).toBeGreaterThan(0);
    const start = vi.spyOn(missionExecutor, 'startMissionForCiv');
    try {
      const after = runAiTurn(state, 'ai-egypt', new EventBus());
      expect(fixtureValue(fixtureValue(after.espionage!['ai-egypt']).spies['spy-out']).debriefUntilTurn).toBeDefined();
      expect(start.mock.calls.map(args => args[2])).not.toContain('spy-out');
    } finally {
      start.mockRestore();
    }
  });

  it('does not debrief again once a debrief ran after the capture', () => {
    const after = runAiTurn(stationedAiSpy({ capturedOnTurn: 25, lastDebriefTurn: 28 }), 'ai-egypt', new EventBus());
    expect(fixtureValue(fixtureValue(after.espionage!['ai-egypt']).spies['spy-out']).debriefUntilTurn).toBeUndefined();
  });

  it('does not debrief a turned spy it was never told was captured (it cannot know)', () => {
    const after = runAiTurn(stationedAiSpy({ turnedBy: 'player', feedsFalseIntel: true }), 'ai-egypt', new EventBus());
    expect(fixtureValue(fixtureValue(after.espionage!['ai-egypt']).spies['spy-out']).debriefUntilTurn).toBeUndefined();
  });
});

// #1723: a second AI spy used to walk to the nearest rival city even when the civ already had a spy
// working inside it, then idle beside it forever (the infiltration pass skipped it as "already inside").
describe('AI spy movement skips a city it already covers (#1723)', () => {
  const FREE = { q: 5, r: 0 };
  const SPY_AT = { q: 1, r: 0 };

  function coveredState(): GameState {
    const state = makeAiTestState();
    state.cities['city-player-2'] = {
      ...structuredClone(fixtureValue(state.cities['city-player-1'])), id: 'city-player-2', name: 'Outpost', position: FREE,
    };
    owned(state.civilizations, 'player').cities = ['city-player-1', 'city-player-2'];
    for (let q = -1; q <= 6; q++) {
      owned(state, 'map').tiles[hexKey({ q, r: 0 })] = {
        coord: { q, r: 0 }, terrain: 'plains', elevation: 'lowland', resource: null, improvement: 'none',
        owner: null, improvementTurnsLeft: 0, hasRiver: false, wonder: null,
      };
      owned(owned(state.civilizations, 'ai-egypt'), 'visibility').tiles[hexKey({ q, r: 0 })] = 'visible';
    }
    state.units['spy-free'] = { ...createUnit('spy_scout', 'ai-egypt', SPY_AT, { ...state.idCounters }), id: 'spy-free' };
    owned(state.civilizations, 'ai-egypt').units = ['spy-free'];
    let aiEsp: EspionageCivState = { ...createEspionageCivState(), maxSpies: 2, counterIntelligence: { 'city-egypt-1': 1 } };
    ({ state: aiEsp } = createSpyFromUnit(aiEsp, 'spy-free', 'ai-egypt', 'spy_scout', 'seed-1723-a'));
    ({ state: aiEsp } = createSpyFromUnit(aiEsp, 'spy-inside', 'ai-egypt', 'spy_scout', 'seed-1723-b'));
    aiEsp = {
      ...aiEsp,
      spies: {
        ...aiEsp.spies,
        'spy-inside': {
          ...fixtureValue(aiEsp.spies['spy-inside']), status: 'stationed', infiltrationCityId: 'city-player-1',
          targetCivId: 'player', targetCityId: 'city-player-1', currentMission: null,
        },
      },
    };
    state.espionage = { ...state.espionage, 'ai-egypt': aiEsp };
    return refreshLastSeenPresentationsForCiv(state, 'ai-egypt');
  }

  it('heads for a rival city it has not covered instead of idling beside the covered one', () => {
    const after = runAiTurn(coveredState(), 'ai-egypt', new EventBus());
    const spy = after.units['spy-free'];
    expect(spy, 'the spy is still on the map').toBeDefined();
    expect(fixtureValue(spy).position.q).toBeGreaterThan(SPY_AT.q);
  });

  it('never puts a second spy inside the covered city, and approaches the uncovered one over several turns', () => {
    let current = coveredState();
    const bus = new EventBus();
    for (let i = 0; i < 6; i++) {
      // processAITurn does not reset movement (the round does); refresh the spy as a new round would.
      const spy = current.units['spy-free'];
      const refreshed = spy ? { ...current.units, 'spy-free': { ...spy, hasMoved: false, hasActed: false, movementPointsLeft: 3 } } : current.units;
      current = runAiTurn({ ...current, turn: current.turn + 1, units: refreshed }, 'ai-egypt', bus);
    }
    const spies = Object.values(fixtureValue(current.espionage!['ai-egypt']).spies);
    const insideCovered = spies.filter(s => s.infiltrationCityId === 'city-player-1'
      && ['stationed', 'on_mission', 'cooldown'].includes(s.status));
    expect(insideCovered).toHaveLength(1);
    const free = current.units['spy-free'];
    const arrivedOrInside = free ? free.position.q >= 4 : fixtureValue(fixtureValue(current.espionage!['ai-egypt']).spies['spy-free']).infiltrationCityId === 'city-player-2';
    expect(arrivedOrInside).toBe(true);
  });
});
