import { draftOf, type Draft } from '@/kernel/immutability';
import { completeCivs } from '../helpers/complete-civs';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, it, expect } from 'vitest';
import { createHotSeatGame, createNewGame } from '@/engine/setup/game-state';
import {
  generateQuest,
  checkQuestCompletion,
  processQuestExpiry,
  awardQuestReward,
  getQuestDescriptionForPlayer,
  getQuestIssuedMessageForPlayer,
  isQuestTargetKnownToPlayer,
} from '@/domain/minor-civs/quest.turn';
import { getQuestOriginLabel, isQuestVisibleToPlayer } from '@/domain/minor-civs/quest.view';
import { canPursueMinorCivTradeRoute } from '@/domain/minor-civs/quest-objective.queries';
import type { HexTile, Quest } from '@/core/types';
import { hexKey } from '@/kernel/hex-utils';
import { getEraAdvancementTechs } from '@/domain/research/civilization-era.queries';
import { withPerfProbe } from '../perf/perf-probe';
import { owned } from '../helpers/owned-state';

const mkC = () => ({ nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 });

function completedTechsForEra(era: number): string[] {
  return Array.from({ length: Math.max(0, era - 1) }, (_, index) => index + 2)
    .flatMap(candidate => {
      const techs = getEraAdvancementTechs(candidate);
      const required = Math.ceil(techs.length * (candidate <= 3 ? 0.5 : candidate <= 8 ? 0.6 : 0.55));
      return techs.slice(0, required).map(tech => tech.id);
    });
}

function questState(seed: string) {
  const state = createNewGame(undefined, seed, 'small');
  const minorCivId = Object.keys(state.minorCivs)[0];
  const minorCiv = state.minorCivs[fixtureValue(minorCivId)];
  const city = state.cities[fixtureValue(minorCiv).cityId];
  owned(state.civilizations, 'player').gold = 500;
  owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(fixtureValue(city).position)] = 'visible';
  return { state, minorCivId, city };
}

function taggedTradeRouteState(
  seed: string,
  wrapsHorizontally: boolean,
  sourceRegion: string,
  destinationRegion: string,
) {
  const { state, minorCivId, city: minorCity } = questState(seed);
  const source = { q: 0, r: 0 };
  const destination = { q: 2, r: 0 };
  const landTile = (coord: { q: number; r: number }, regionKey: string): Draft<HexTile> => ({
    coord, terrain: 'plains', elevation: 'lowland' as const, resource: null,
    improvement: 'none' as const, owner: null, improvementTurnsLeft: 0,
    hasRiver: false, wonder: null, regionKey,
  });
  state.map = {
    width: 3,
    height: 1,
    wrapsHorizontally,
    rivers: [],
    tiles: {
      '0,0': landTile(source, sourceRegion),
      '1,0': {
        ...landTile({ q: 1, r: 0 }, 'water'),
        terrain: 'ocean',
        regionKey: undefined,
      },
      '2,0': landTile(destination, destinationRegion),
    },
  };
  const portCity = owned(state.cities, fixtureValue(minorCity).id);
  portCity.position = destination;
  const playerCity = { ...portCity, id: 'player-port', owner: 'player', position: source };
  state.cities[playerCity.id] = playerCity;
  owned(state.civilizations, 'player').cities = [playerCity.id];
  owned(owned(state.civilizations, 'player'), 'techState').completed = ['trade-routes'];
  owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(destination)] = 'visible';
  return { state, minorCivId };
}

describe('quest system', () => {
  describe('generateQuest', () => {
    it('generates destroy_camp quest for militaristic archetype', () => {
      const { state, minorCivId, city } = questState('normal-military-quest');
      state.barbarianCamps.camp1 = {
        id: 'camp1', position: { q: fixtureValue(city).position.q + 1, r: fixtureValue(city).position.r }, strength: 5, spawnCooldown: 0,
      };
      owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(state.barbarianCamps.camp1.position)] = 'visible';
      const quest = generateQuest('militaristic', fixtureValue(minorCivId), 'player', 1, state, () => 0.1, mkC());
      expect(quest!.type).toBe('destroy_camp');
      expect(quest!.status).toBe('active');
      expect(quest!.turnIssued).toBe(1);
    });

    it('generates gift_gold quest for mercantile archetype', () => {
      const { state, minorCivId } = questState('normal-gift-quest');
      const quest = generateQuest('mercantile', fixtureValue(minorCivId), 'player', 5, state, () => 0.1, mkC());
      expect(quest!.type).toBe('gift_gold');
      expect((quest!.target as any).amount).toBe(25);
    });

    it('scales gift_gold amount by era', () => {
      const { state, minorCivId } = questState('normal-gift-era-quest');
      state.era = 3;
      owned(owned(state.civilizations, 'player'), 'techState').completed = completedTechsForEra(3);
      const quest = generateQuest('mercantile', fixtureValue(minorCivId), 'player', 5, state, () => 0.1, mkC());
      expect((quest!.target as any).amount).toBe(75);
    });

    it('returns null if no valid targets exist', () => {
      const { state, minorCivId } = questState('normal-no-target-quest');
      state.barbarianCamps = {};
      state.units = {};
      owned(state.civilizations, 'player').gold = 0;
      const quest = generateQuest('militaristic', fixtureValue(minorCivId), 'player', 1, state, () => 0.0, mkC());
      // Should fall back to another type or return null
      expect(quest === null || quest.type !== 'destroy_camp').toBe(true);
    });

    it('sets expiry 20 turns from issued turn', () => {
      const { state, minorCivId } = questState('normal-expiry-quest');
      const quest = generateQuest('mercantile', fixtureValue(minorCivId), 'player', 10, state, () => 0.1, mkC());
      expect(quest!.expiresOnTurn).toBe(30);
    });

    it('leaves chain metadata undefined for a normal quest', () => {
      const { state, minorCivId } = questState('normal-metadata-quest');
      const quest = generateQuest('mercantile', fixtureValue(minorCivId), 'player', 1, state, () => 0.1, mkC());
      expect(quest!.chainId).toBeUndefined();
      expect(quest!.stepIndex).toBeUndefined();
    });

    it('does not emit trade_route quests before the route is feasible', () => {
      const { state, minorCivId } = questState('normal-route-gate-quest');
      owned(owned(state.civilizations, 'player'), 'techState').completed = [];
      const quest = generateQuest('mercantile', fixtureValue(minorCivId), 'player', 5, state, () => 0.8, mkC());
      expect(quest?.type).not.toBe('trade_route');
    });

    it('uses a shared landmass tag to prove a discovered trade-route quest is feasible without pathfinding', () => {
      const { state, minorCivId, city: minorCity } = questState('same-region-trade-route-quest');
      const destinationRegion = state.map.tiles[hexKey(fixtureValue(minorCity).position)]?.regionKey;
      const sourceTile = Object.values(state.map.tiles).find(tile =>
        tile.regionKey === destinationRegion
        && tile.terrain !== 'ocean'
        && tile.terrain !== 'coast',
      );
      if (!sourceTile || !destinationRegion) throw new Error('fixture needs a tagged landmass');

      const playerCity = {
        ...fixtureValue(minorCity),
        id: 'player-port',
        owner: 'player',
        position: { ...sourceTile.coord },
      };
      state.cities[playerCity.id] = playerCity;
      owned(state.civilizations, 'player').cities = [playerCity.id];
      owned(owned(state.civilizations, 'player'), 'techState').completed = ['trade-routes'];
      owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(fixtureValue(minorCity).position)] = 'visible';

      const { result, counts } = withPerfProbe(() =>
        canPursueMinorCivTradeRoute(state, 'player', fixtureValue(minorCivId), 999));

      expect(result).toBe(true);
      expect(counts.pathQueries).toBe(0);
    });

    it('generates the same trade-route quest as the legacy pathfinding fallback', () => {
      const { state, minorCivId, city: minorCity } = questState('tagged-and-legacy-trade-route-quest');
      const destinationRegion = state.map.tiles[hexKey(fixtureValue(minorCity).position)]?.regionKey;
      const sourceTile = Object.values(state.map.tiles).find(tile =>
        tile.regionKey === destinationRegion
        && tile.terrain !== 'ocean'
        && tile.terrain !== 'coast',
      );
      if (!sourceTile || !destinationRegion) throw new Error('fixture needs a tagged landmass');

      const playerCity = {
        ...fixtureValue(minorCity),
        id: 'player-port',
        owner: 'player',
        position: { ...sourceTile.coord },
        productionProgress: 1_000,
        productionQueue: ['caravan'],
      };
      state.cities[playerCity.id] = playerCity;
      owned(state.civilizations, 'player').cities = [playerCity.id];
      owned(owned(state.civilizations, 'player'), 'techState').completed = ['trade-routes'];
      owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(fixtureValue(minorCity).position)] = 'visible';
      owned(state.civilizations, 'player').gold = 0;
      state.barbarianCamps = {};
      state.units = {};
      expect(canPursueMinorCivTradeRoute(state, 'player', fixtureValue(minorCivId), 20)).toBe(true);

      const legacyState = structuredClone(state);
      for (const tile of Object.values(owned(legacyState, 'map').tiles)) delete tile.regionKey;
      const tagged = withPerfProbe(() =>
        generateQuest('mercantile', fixtureValue(minorCivId), 'player', 5, state, () => 0.8, mkC()));
      const legacy = withPerfProbe(() =>
        generateQuest('mercantile', fixtureValue(minorCivId), 'player', 5, legacyState, () => 0.8, mkC()));

      expect(tagged.result).toEqual(legacy.result);
      expect(tagged.result?.type).toBe('trade_route');
      expect(tagged.counts.pathQueries).toBe(0);
      expect(legacy.counts.pathQueries).toBeGreaterThan(0);
    });

    it('rejects distinct tagged landmasses on a non-wrapping map without pathfinding', () => {
      const { state, minorCivId } = taggedTradeRouteState('separate-landmass-trade-route-quest', false, 'island-0', 'island-1');

      const { result, counts } = withPerfProbe(() =>
        canPursueMinorCivTradeRoute(state, 'player', fixtureValue(minorCivId), 999));

      expect(result).toBe(false);
      expect(counts.pathQueries).toBe(0);
    });

    it('recognizes distinct tags joined across the horizontal seam without pathfinding', () => {
      const { state, minorCivId } = taggedTradeRouteState('seam-landmass-trade-route-quest', true, 'island-0', 'island-1');

      const { result, counts } = withPerfProbe(() =>
        canPursueMinorCivTradeRoute(state, 'player', fixtureValue(minorCivId), 999));

      expect(result).toBe(true);
      expect(counts.pathQueries).toBe(0);
    });

    it('falls back to canonical pathfinding when a legacy map has no landmass tags', () => {
      const { state, minorCivId } = taggedTradeRouteState('legacy-landmass-trade-route-quest', false, 'island-0', 'island-1');
      owned(state, 'map').tiles['1,0'] = {
        ...draftOf(state.map.tiles['1,0']!),
        terrain: 'plains',
      };
      delete owned(state, 'map').tiles['0,0']!.regionKey;
      delete owned(state, 'map').tiles['1,0']!.regionKey;
      delete owned(state, 'map').tiles['2,0']!.regionKey;

      const { result, counts } = withPerfProbe(() =>
        canPursueMinorCivTradeRoute(state, 'player', fixtureValue(minorCivId), 999));

      expect(result).toBe(true);
      expect(counts.pathQueries).toBe(1);
    });

    it('keeps trade-route feasibility identical for either human hot-seat player', () => {
      const state = createHotSeatGame({
        playerCount: 2,
        mapSize: 'small',
        players: [
          { name: 'Alice', slotId: 'player-1', civType: 'egypt', isHuman: true },
          { name: 'Bob', slotId: 'player-2', civType: 'rome', isHuman: true },
        ],
      }, 'hot-seat-trade-route-feasibility');
      const minorCivId = Object.keys(state.minorCivs)[0]!;
      const minorCity = owned(state.cities, state.minorCivs[minorCivId]!.cityId);
      const source = { q: 0, r: 0 };
      const destination = { q: 2, r: 0 };
      const landTile = (coord: { q: number; r: number }): Draft<HexTile> => ({
        coord, terrain: 'plains', elevation: 'lowland', resource: null,
        improvement: 'none', owner: null, improvementTurnsLeft: 0,
        hasRiver: false, wonder: null, regionKey: 'continent-0',
      });
      state.map = {
        width: 3,
        height: 1,
        wrapsHorizontally: true,
        rivers: [],
        tiles: {
          '0,0': landTile(source),
          '1,0': landTile({ q: 1, r: 0 }),
          '2,0': landTile(destination),
        },
      };
      minorCity.position = destination;

      for (const civId of ['player-1', 'player-2']) {
        const cityId = `${civId}-port`;
        state.cities[cityId] = { ...minorCity, id: cityId, owner: civId, position: source };
        owned(state.civilizations, civId).cities = [cityId];
        owned(owned(state.civilizations, civId), 'techState').completed = ['trade-routes'];
        owned(owned(state.civilizations, civId), 'visibility').tiles[hexKey(destination)] = 'visible';
      }

      const { result, counts } = withPerfProbe(() => {
        state.currentPlayer = 'player-1';
        const firstSeat = canPursueMinorCivTradeRoute(state, 'player-1', minorCivId, 999);
        state.currentPlayer = 'player-2';
        const secondSeat = canPursueMinorCivTradeRoute(state, 'player-2', minorCivId, 999);
        return [firstSeat, secondSeat];
      });

      expect(result).toEqual([true, true]);
      expect(counts.pathQueries).toBe(0);
    });

    it('returns null when no nearby hostile units exist for a defeat_units quest', () => {
      const quest = generateQuest('militaristic', 'mc-sparta', 'player', 5, completeCivs({
        barbarianCamps: {},
        era: 1,
        minorCivs: {
          'mc-sparta': { cityId: 'city-sparta' },
        },
        cities: {
          'city-sparta': {
            id: 'city-sparta',
            owner: 'mc-sparta',
            position: { q: 5, r: 5 },
            ownedTiles: [{ q: 5, r: 5 }],
          },
        },
        units: {},
        civilizations: {
          player: { units: [], cities: [] },
        },
        map: { tiles: {} },
      } as any), () => 0.8, mkC());
      expect(quest).toBeNull();
    });

    it('targets the nearby barbarian camp instead of a faraway one', () => {
      const { state, minorCivId, city } = questState('normal-nearest-camp-quest');
      state.barbarianCamps = {
        far: { id: 'far', position: { q: fixtureValue(city).position.q + 7, r: fixtureValue(city).position.r }, strength: 5, spawnCooldown: 0 },
        near: { id: 'near', position: { q: fixtureValue(city).position.q + 1, r: fixtureValue(city).position.r }, strength: 5, spawnCooldown: 0 },
      };
      owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(fixtureValue(state.barbarianCamps.far).position)] = 'visible';
      owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(fixtureValue(state.barbarianCamps.near).position)] = 'visible';
      const quest = generateQuest('militaristic', fixtureValue(minorCivId), 'player', 1, state, () => 0.1, mkC());
      expect((quest!.target as any).campId).toBe('near');
    });
  });

  describe('checkQuestCompletion', () => {
    it('completes destroy_camp when camp no longer exists', () => {
      const quest: Quest = {
        id: 'q1', type: 'destroy_camp', description: 'test',
        target: { type: 'destroy_camp', campId: 'camp1', position: { q: 0, r: 0 } },
        reward: { relationshipBonus: 25, gold: 50 },
        progress: 0, status: 'active', turnIssued: 1, expiresOnTurn: 21,
      };
      const result = checkQuestCompletion(quest, { barbarianCamps: {} } as any);
      expect(result).toBe(true);
    });

    it('does not complete destroy_camp when camp still exists', () => {
      const quest: Quest = {
        id: 'q1', type: 'destroy_camp', description: 'test',
        target: { type: 'destroy_camp', campId: 'camp1', position: { q: 0, r: 0 } },
        reward: { relationshipBonus: 25 },
        progress: 0, status: 'active', turnIssued: 1, expiresOnTurn: 21,
      };
      const result = checkQuestCompletion(quest, {
        barbarianCamps: { camp1: { id: 'camp1', position: { q: 0, r: 0 }, strength: 5, spawnCooldown: 0 } },
      } as any);
      expect(result).toBe(false);
    });

    it('completes gift_gold when progress >= target amount', () => {
      const quest: Quest = {
        id: 'q2', type: 'gift_gold', description: 'test',
        target: { type: 'gift_gold', amount: 50 },
        reward: { relationshipBonus: 20 },
        progress: 50, status: 'active', turnIssued: 1, expiresOnTurn: 21,
      };
      const result = checkQuestCompletion(quest, {} as any);
      expect(result).toBe(true);
    });
  });

  describe('processQuestExpiry', () => {
    it('marks quest as expired when turn exceeds expiry', () => {
      const quest: Quest = {
        id: 'q1', type: 'destroy_camp', description: 'test',
        target: { type: 'destroy_camp', campId: 'camp1', position: { q: 0, r: 0 } },
        reward: { relationshipBonus: 25 },
        progress: 0, status: 'active', turnIssued: 1, expiresOnTurn: 21,
      };
      const result = processQuestExpiry(quest, 22);
      expect(result.status).toBe('expired');
    });

    it('does not expire quest before expiry turn', () => {
      const quest: Quest = {
        id: 'q1', type: 'destroy_camp', description: 'test',
        target: { type: 'destroy_camp', campId: 'camp1', position: { q: 0, r: 0 } },
        reward: { relationshipBonus: 25 },
        progress: 0, status: 'active', turnIssued: 1, expiresOnTurn: 21,
      };
      const result = processQuestExpiry(quest, 15);
      expect(result.status).toBe('active');
    });

    it('does not expire quest with null expiry', () => {
      const quest: Quest = {
        id: 'q1', type: 'gift_gold', description: 'test',
        target: { type: 'gift_gold', amount: 50 },
        reward: { relationshipBonus: 20 },
        progress: 0, status: 'active', turnIssued: 1, expiresOnTurn: null,
      };
      const result = processQuestExpiry(quest, 999);
      expect(result.status).toBe('active');
    });
  });

  describe('awardQuestReward', () => {
    it('returns relationship bonus and gold', () => {
      const reward = { relationshipBonus: 25, gold: 50 };
      const result = awardQuestReward(reward);
      expect(result.relationshipBonus).toBe(25);
      expect(result.gold).toBe(50);
    });
  });

  describe('quest target visibility', () => {
    it('treats a city-targeted quest as unknown when the city has not been discovered', () => {
      const quest = {
        id: 'q-city',
        type: 'defeat_units',
        description: 'Clear 2 units from Rome',
        target: { type: 'defeat_units', count: 2, nearPosition: { q: 6, r: 0 }, radius: 8, cityId: 'rome' },
        reward: { relationshipBonus: 20 },
        progress: 0,
        status: 'active',
        turnIssued: 1,
        expiresOnTurn: 21,
      } as unknown as Quest;

      const state = {
        cities: {
          rome: {
            id: 'rome',
            owner: 'outsider',
            name: 'Rome',
            position: { q: 6, r: 0 },
          },
        },
        civilizations: {
          player: {
            visibility: { tiles: {} },
            knownCivilizations: ['outsider'],
          },
        },
      } as any;

      expect(isQuestTargetKnownToPlayer(state, 'player', quest)).toBe(false);
    });

    it('returns a generic city-targeted description when the target city is undiscovered', () => {
      const quest = {
        id: 'q-city',
        type: 'defeat_units',
        description: 'Clear 2 units from Rome',
        target: { type: 'defeat_units', count: 2, nearPosition: { q: 6, r: 0 }, radius: 8, cityId: 'rome' },
        reward: { relationshipBonus: 20 },
        progress: 0,
        status: 'active',
        turnIssued: 1,
        expiresOnTurn: 21,
      } as unknown as Quest;

      const state = {
        cities: {
          rome: {
            id: 'rome',
            owner: 'outsider',
            name: 'Rome',
            position: { q: 6, r: 0 },
          },
        },
        civilizations: {
          player: {
            visibility: { tiles: {} },
            knownCivilizations: ['outsider'],
          },
        },
      } as any;

      expect(getQuestDescriptionForPlayer(state, 'player', quest)).toBe('Clear 2 units near a foreign city');
    });

    it('returns the named city-targeted description once the city is discovered', () => {
      const quest = {
        id: 'q-city',
        type: 'defeat_units',
        description: 'Clear 2 units from Rome',
        target: { type: 'defeat_units', count: 2, nearPosition: { q: 6, r: 0 }, radius: 8, cityId: 'rome' },
        reward: { relationshipBonus: 20 },
        progress: 0,
        status: 'active',
        turnIssued: 1,
        expiresOnTurn: 21,
      } as unknown as Quest;

      const state = {
        cities: {
          rome: {
            id: 'rome',
            owner: 'outsider',
            name: 'Rome',
            position: { q: 6, r: 0 },
          },
        },
        civilizations: {
          player: {
            visibility: { tiles: { '6,0': 'fog' } },
            knownCivilizations: ['outsider'],
          },
        },
      } as any;

      expect(getQuestDescriptionForPlayer(state, 'player', quest)).toBe('Clear 2 units from Rome');
    });

    it('builds a quest-issued notification without leaking an undiscovered city name', () => {
      const quest = {
        id: 'q-city',
        type: 'defeat_units',
        description: 'Clear 2 units from Rome',
        target: { type: 'defeat_units', count: 2, nearPosition: { q: 6, r: 0 }, radius: 8, cityId: 'rome' },
        reward: { relationshipBonus: 20 },
        progress: 0,
        status: 'active',
        turnIssued: 1,
        expiresOnTurn: 21,
      } as unknown as Quest;

      const state = {
        cities: {
          rome: {
            id: 'rome',
            owner: 'outsider',
            name: 'Rome',
            position: { q: 6, r: 0 },
          },
        },
        civilizations: {
          player: {
            visibility: { tiles: {} },
            knownCivilizations: ['outsider'],
          },
        },
      } as any;

      expect(getQuestIssuedMessageForPlayer(state, 'player', 'Sparta', quest)).toBe(
        'Sparta asks: Clear 2 units near a foreign city',
      );
    });

    it('keeps city-issued quest origin generic until the issuing city is actually discovered', () => {
      const quest = {
        id: 'q-city',
        type: 'defeat_units',
        description: 'Clear 2 units from Rome',
        cityId: 'rome',
        target: { type: 'defeat_units', count: 2, nearPosition: { q: 6, r: 0 }, radius: 8, cityId: 'rome' },
        reward: { relationshipBonus: 20 },
        progress: 0,
        status: 'active',
        turnIssued: 1,
        expiresOnTurn: 21,
      } as unknown as Quest;

      const state = {
        cities: {
          rome: {
            id: 'rome',
            owner: 'outsider',
            name: 'Rome',
            position: { q: 6, r: 0 },
          },
        },
        civilizations: {
          player: {
            visibility: { tiles: {} },
            knownCivilizations: ['outsider'],
          },
        },
        minorCivs: {},
      } as any;

      expect(getQuestOriginLabel(state, quest, 'player')).toBe('foreign city');
      expect(getQuestIssuedMessageForPlayer(state, 'player', 'Unknown city-state', quest)).not.toContain('Rome');
    });

    it('treats an undiscovered city-state quest as not visible yet', () => {
      const quest = {
        id: 'q-trade',
        type: 'trade_route',
        description: 'Establish a trade route to our city',
        target: { type: 'trade_route', minorCivId: 'mc-sparta' },
        reward: { relationshipBonus: 25, science: 20 },
        progress: 0,
        status: 'active',
        turnIssued: 1,
        expiresOnTurn: 21,
      } as unknown as Quest;

      const state = {
        cities: {},
        civilizations: {
          player: {
            visibility: { tiles: {} },
            knownCivilizations: [],
          },
        },
        minorCivs: {
          'mc-sparta': {
            id: 'mc-sparta',
            definitionId: 'sparta',
            cityId: 'mc-city',
          },
        },
      } as any;

      expect(getQuestOriginLabel(state, quest, 'player')).toContain('city-state');
      expect(isQuestVisibleToPlayer(state, quest, 'player')).toBe(false);
    });

    it('returns false from checkQuestCompletion when quest status is not active', () => {
      const expiredQuest = {
        id: 'q-expired',
        type: 'gift_gold',
        description: 'Gift 50 gold',
        target: { type: 'gift_gold', amount: 50 },
        reward: { relationshipBonus: 20 },
        progress: 100,
        status: 'expired',
        turnIssued: 1,
        expiresOnTurn: 10,
      } as unknown as Quest;
      const completedQuest = { ...expiredQuest, id: 'q-done', status: 'completed' } as unknown as Quest;
      expect(checkQuestCompletion(expiredQuest, { barbarianCamps: {} })).toBe(false);
      expect(checkQuestCompletion(completedQuest, { barbarianCamps: {} })).toBe(false);
    });

    it('generateQuest returns null when the city-state is destroyed or the major civ is eliminated', () => {
      const state = createNewGame('egypt', 'quest-dead-guard', 'small');
      const minorCivId = Object.keys(state.minorCivs)[0]!;
      const counters = { nextUnitId: 100, nextCityId: 100, nextCampId: 100, nextQuestId: 100 };

      owned(state.minorCivs, minorCivId).isDestroyed = true;
      expect(generateQuest('mercantile', minorCivId, 'player', 5, state, () => 0.1, counters)).toBeNull();

      owned(state.minorCivs, minorCivId).isDestroyed = false;
      owned(state.civilizations, 'player').isEliminated = true;
      expect(generateQuest('mercantile', minorCivId, 'player', 5, state, () => 0.1, counters)).toBeNull();
    });

    it('processQuestExpiry expires an active quest with non-finite expiresOnTurn', () => {
      const quest = {
        id: 'q-nan',
        minorCivId: 'mc-sparta',
        targetCivId: 'player',
        type: 'gift_gold',
        description: 'Gift 50 gold',
        target: { type: 'gift_gold', amount: 50 },
        reward: { relationshipBonus: 20 },
        progress: 0,
        status: 'active',
        turnIssued: 1,
        expiresOnTurn: Number.NaN,
      } as unknown as Quest;
      expect(processQuestExpiry(quest, 5).status).toBe('expired');
    });
  });
});
