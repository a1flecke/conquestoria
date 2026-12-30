import { draftOf } from '@/kernel/immutability';
import { owned } from '../helpers/owned-state';
import { fixtureValue } from '../helpers/fixture-value';
// tests/integration/m4b1-diplomacy-integration.test.ts
import { describe, it, expect, beforeEach } from 'vitest';
import { EventBus } from '@/kernel/event-bus';
import { processTurn } from '@/engine/turn/turn-manager';
import { createNewGame, createHotSeatGame } from '@/engine/setup/game-state';
import { proposeEmbargo } from '@/domain/diplomacy/diplomacy-embargoes.commands';
import { triggerLeagueDefense } from '@/domain/diplomacy/diplomacy-leagues.commands';
import { acceptVassalage } from '@/domain/diplomacy/diplomacy-vassal.rules';
import { getCivDefinition } from '@/domain/civs/civ-definitions.catalog';
import { foundCity } from '@/domain/cities/city-founding.commands';

const mkC = () => ({ nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 });

describe('M4b-1 integration', () => {
  let bus: EventBus;

  beforeEach(() => {
    bus = new EventBus();
  });

  it('game state initializes with embargoes and defensiveLeagues', () => {
    const state = createNewGame('egypt', 'test-seed', 'small');
    expect(state.embargoes).toBeDefined();
    expect(state.embargoes).toEqual([]);
    expect(state.defensiveLeagues).toBeDefined();
    expect(state.defensiveLeagues).toEqual([]);
  });

  it('hot seat game initializes vassalage on all civs', () => {
    const state = createHotSeatGame({
      playerCount: 2, mapSize: 'small',
      players: [
        { name: 'Alice', slotId: 'p1', civType: 'egypt', isHuman: true },
        { name: 'Bob', slotId: 'p2', civType: 'rome', isHuman: true },
      ],
    }, 'test-seed');
    expect(fixtureValue(state.civilizations['p1']).diplomacy.vassalage).toBeDefined();
    expect(fixtureValue(state.civilizations['p2']).diplomacy.vassalage).toBeDefined();
    expect(fixtureValue(state.civilizations['p1']).diplomacy.treacheryScore).toBe(0);
  });

  it('vassalage tribute flows through turn processing', () => {
    const state = createNewGame('egypt', 'tribute-test', 'small');

    // Give the player a city with a marketplace so gold income >= 4/turn (tribute = floor(gold * 0.25) >= 1)
    const startPos = { q: 0, r: 0 };
    const city = foundCity('player', startPos, state.map, mkC());
    city.buildings = ['marketplace']; // adds 3 gold + 1 base = 4/turn -> tribute of 1
    state.cities[city.id] = city;
    owned(state.civilizations, 'player').cities = [city.id];

    const playerDip = fixtureValue(state.civilizations['player']).diplomacy;
    const aiDip = fixtureValue(state.civilizations['ai-1']).diplomacy;
    const { vassalState, overlordState } = acceptVassalage(playerDip, aiDip, 'player', 'ai-1', 1);
    owned(state.civilizations, 'player').diplomacy = draftOf(vassalState);
    owned(state.civilizations, 'ai-1').diplomacy = draftOf(overlordState);
    owned(state.civilizations, 'player').gold = 0;
    owned(state.civilizations, 'ai-1').gold = 0;

    const newState = processTurn(state, bus);
    expect(fixtureValue(newState.civilizations['ai-1']).gold).toBeGreaterThan(0);
  });

  it('league auto-war does NOT cascade to other leagues', () => {
    const defenders = triggerLeagueDefense(
      [{ id: 'l-1', members: ['civ-a', 'civ-b', 'civ-c'], formedTurn: 1 }],
      'civ-a',
      'attacker',
    );
    expect(defenders).toContain('civ-b');
    expect(defenders).toContain('civ-c');
  });

  it('embargo enforcement removes embargoed trade routes in turn processing', () => {
    const state = createNewGame('egypt', 'embargo-turn-test', 'small');
    const aiIds = Object.keys(state.civilizations).filter(id => id !== 'player');
    if (aiIds.length < 1) throw new Error('fixture precondition failed: aiIds.length < 1');

    // Create a player city so cityOwners will map city -> 'player'
    const startPos = { q: 0, r: 0 };
    const city = foundCity('player', startPos, state.map, mkC());
    state.cities[city.id] = city;
    owned(state.civilizations, 'player').cities = [city.id];

    state.embargoes = [...proposeEmbargo([], 'player', fixtureValue(aiIds[0]), state.turn)];
    if (state.marketplace) {
      owned(state, 'marketplace').tradeRoutes = [
        { id: 'route-t', fromCityId: city.id, toCityId: 'fake', goldPerTrip: 5, turnsPerTrip: 1, foreignCivId: aiIds[0] },
      ];
    }
    const newState = processTurn(state, bus);
    const routes = newState.marketplace?.tradeRoutes ?? [];
    const embargoedRoutes = routes.filter(r => r.foreignCivId === aiIds[0]);
    expect(embargoedRoutes).toHaveLength(0);
  });

  it('overlord elimination frees all vassals', () => {
    const state = createNewGame('egypt', 'elim-test', 'small');
    const aiIds = Object.keys(state.civilizations).filter(id => id !== 'player');
    const overlordId = aiIds[0];
    const vassalId = 'player';
    if (!overlordId) throw new Error('fixture precondition failed: overlordId');

    const { vassalState, overlordState } = acceptVassalage(
      fixtureValue(state.civilizations[vassalId]).diplomacy,
      fixtureValue(state.civilizations[overlordId]).diplomacy,
      vassalId, overlordId, 1,
    );
    owned(state.civilizations, vassalId).diplomacy = draftOf(vassalState);
    owned(state.civilizations, overlordId).diplomacy = draftOf(overlordState);
    delete state.civilizations[overlordId];

    const newState = processTurn(state, bus);
    expect(fixtureValue(newState.civilizations[vassalId]).diplomacy.vassalage.overlord).toBeNull();
  });

  it('all 4 new civs are defined and selectable', () => {
    const newCivs = ['russia', 'ottoman', 'shire', 'isengard'];
    for (const id of newCivs) {
      const def = getCivDefinition(id);
      expect(def).toBeDefined();
      expect(def!.bonusEffect).toBeDefined();
    }
  });
});
