import { workingStateOf, type WorkingState } from '@/core/working-state';
import type { Draft } from '@/kernel/immutability';
import { fixtureValue } from '../helpers/fixture-value';
import { deepFreeze } from '@/kernel/published-state-freeze';
import { makeVassalageFixture } from '../systems/helpers/vassalage-fixture';
import { applyDiplomaticAction } from '@/systems/diplomacy-system';
import { describe, it, expect, afterEach } from 'vitest';
import { AdvisorSystem, getAdvisorMessageIds, SESSION_SHOWN_TIPS, fireResourceDiscoveredTip, fireFirstBombardmentTip } from '@/application/advisor-system';
import { EventBus } from '@/kernel/event-bus';
import { createNewGame } from '@/engine/setup/game-state';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { hexKey } from '@/kernel/hex-utils';
import type { GameState, Unit } from '@/core/types';
import { createUnit } from '@/systems/unit-lifecycle';
import { MINOR_CIV_DEFINITIONS } from '@/systems/minor-civ-definitions';
import { createEmptyPirateState, type PirateFactionState } from '@/core/pirate-state';
import { owned, ownedAll, ownedDiplomacy, ownedPirates } from '../helpers/owned-state';

function makeState(overrides?: Partial<GameState>): WorkingState {
  const state = createNewGame(undefined, 'advisor-test');
  return workingStateOf({ ...state, ...overrides });
}

function stateWithCity(): WorkingState {
  const state = makeState();
  // Found a city using the settler
  const settler = Object.values(state.units).find(u => u.owner === 'player' && u.type === 'settler')!;
  const city = foundCity('player', settler.position, state.map, state.idCounters);
  state.cities[city.id] = city;
  owned(state.civilizations, 'player').cities.push(city.id);
  delete state.units[settler.id];
  owned(state.civilizations, 'player').units = fixtureValue(state.civilizations.player).units.filter(id => id !== settler.id);
  return state;
}

describe('AdvisorSystem', () => {
  it('gives each viewer compact advice only after that viewer discovers a member', () => {
    const bus = new EventBus();
    const advisor = new AdvisorSystem(bus, () => {});
    const state = makeState();
    const [first, second] = Object.keys(state.minorCivs);
    owned(state, 'tutorial').active = false;
    owned(state, 'settings').advisorsEnabled = { builder: false, explorer: false, chancellor: true, warchief: false, treasurer: false, scholar: false, spymaster: false, artisan: false };
    owned(state, 'minorCivLeagues').leagues = {
      'minor-compact-1': {
        id: 'minor-compact-1', nameKey: 'amber', charter: 'commerce',
        memberIds: [fixtureValue(first), fixtureValue(second)].sort(), formedTurn: 20, readiness: { kind: 'quiet' },
      },
    };
    owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(fixtureValue(state.cities[fixtureValue(state.minorCivs[fixtureValue(first)]).cityId]).position)] = 'fog';
    const messages: any[] = [];
    bus.on('advisor:message', message => messages.push(message));

    advisor.check(state);

    expect(messages.some(message => message.message.includes('regional compact'))).toBe(true);
    expect(messages.map(message => message.message).join(' ')).not.toContain(fixtureValue(state.minorCivs[fixtureValue(second)]).id);
  });

  it('gives viewer-scoped pirate sighting advice without hidden coordinates', () => {
    const bus = new EventBus();
    const advisor = new AdvisorSystem(bus, () => {});
    const state = makeState();
    state.turn = 20;
    owned(state, 'tutorial').active = false;
    owned(state, 'settings').advisorsEnabled = { builder: false, explorer: false, chancellor: false, warchief: true, treasurer: false, scholar: false, spymaster: false, artisan: false };
    state.pirates = createEmptyPirateState();
    ownedPirates(state).factions['pirate-1'] = {
      id: 'pirate-1', name: 'The Red Wake', spawnedRound: 1, behavior: 'raiding', maritimeStage: 2,
      notoriety: 2, shipIds: [], headquarters: { kind: 'coastal-enclave', position: { q: 9, r: 7 }, integrity: 100, maxIntegrity: 100 },
      tributeByCiv: {}, demandByCiv: {}, contract: null, intent: null, transitionGuards: { emittedEventKeys: [] },
    } satisfies PirateFactionState;
    ownedPirates(state).intelByCiv.player = {
      'pirate-1': { factionId: 'pirate-1', level: 'rumor', discoveredRound: 20, lastUpdatedRound: 20, approximateRegion: { center: { q: 8, r: 8 }, radius: 5 } },
    };
    const messages: any[] = [];
    bus.on('advisor:message', message => messages.push(message));

    advisor.check(state);

    expect(messages[0]).toMatchObject({ advisor: 'warchief' });
    expect(messages[0].message).toMatch(/pirate/i);
    expect(messages[0].message).not.toMatch(/9|7|8,8/);
  });

  it('does not let one hot-seat viewer consume another viewers pirate advice cooldown', () => {
    const bus = new EventBus();
    const advisor = new AdvisorSystem(bus, () => {});
    const state = makeState();
    state.turn = 20;
    owned(state, 'tutorial').active = false;
    owned(state, 'settings').advisorsEnabled = { builder: false, explorer: false, chancellor: false, warchief: true, treasurer: false, scholar: false, spymaster: false, artisan: false };
    state.pirates = createEmptyPirateState();
    ownedPirates(state).intelByCiv.player = {
      'pirate-1': { factionId: 'pirate-1', level: 'rumor', discoveredRound: 20, lastUpdatedRound: 20 },
    };
    ownedPirates(state).intelByCiv['ai-1'] = {
      'pirate-1': { factionId: 'pirate-1', level: 'rumor', discoveredRound: 20, lastUpdatedRound: 20 },
    };
    const messages: any[] = [];
    bus.on('advisor:message', message => messages.push(message));

    state.currentPlayer = 'player';
    advisor.check(state);
    state.currentPlayer = 'ai-1';
    advisor.check(state);

    expect(messages.filter(message => /pirate/i.test(message.message))).toHaveLength(2);
  });

  it('warns through the Treasurer when a known tribute demand is unaffordable', () => {
    const bus = new EventBus();
    const advisor = new AdvisorSystem(bus, () => {});
    const state = makeState();
    state.turn = 20;
    owned(state, 'tutorial').active = false;
    owned(state, 'settings').advisorsEnabled = { builder: false, explorer: false, chancellor: false, warchief: false, treasurer: true, scholar: false, spymaster: false, artisan: false };
    owned(state.civilizations, 'player').gold = 0;
    state.pirates = createEmptyPirateState();
    ownedPirates(state).factions['pirate-1'] = {
      id: 'pirate-1', name: 'The Red Wake', spawnedRound: 1, behavior: 'blockading', maritimeStage: 4,
      notoriety: 5, shipIds: [], headquarters: { kind: 'coastal-enclave', position: { q: 9, r: 7 }, integrity: 100, maxIntegrity: 100 },
      tributeByCiv: {}, demandByCiv: { player: { demandedRound: 20, lastReminderRound: 20, quotedCost: 65 } },
      contract: null, intent: null, transitionGuards: { emittedEventKeys: [] },
    } satisfies PirateFactionState;
    ownedPirates(state).intelByCiv.player = {
      'pirate-1': { factionId: 'pirate-1', level: 'sighted', discoveredRound: 20, lastUpdatedRound: 20 },
    };
    const messages: any[] = [];
    bus.on('advisor:message', message => messages.push(message));

    advisor.check(state);

    expect(messages[0]).toMatchObject({ advisor: 'treasurer' });
    expect(messages[0].message).toMatch(/tribute|gold/i);
    expect(messages[0].message).not.toMatch(/9|7/);
  });
  it('shows welcome message on first check', () => {
    const bus = new EventBus();
    const advisor = new AdvisorSystem(bus, () => {});
    const state = makeState();
    const messages: any[] = [];
    bus.on('advisor:message', (msg) => messages.push(msg));

    advisor.check(state);
    expect(messages).toHaveLength(1);
    expect(messages[0].advisor).toBe('builder');
    expect(messages[0].message).toContain('Welcome');
  });

  it('does not repeat the same message', () => {
    const bus = new EventBus();
    const advisor = new AdvisorSystem(bus, () => {});
    const state = makeState();
    const messages: any[] = [];
    bus.on('advisor:message', (msg) => messages.push(msg));

    advisor.check(state);
    advisor.check(state);
    // Verify the welcome message fires exactly once (de-duplication check)
    const welcomeCount = messages.filter(m => (m.message as string).includes('Welcome')).length;
    expect(welcomeCount).toBe(1);
  });

  it('skips tutorial messages when tutorial is inactive', () => {
    const bus = new EventBus();
    const advisor = new AdvisorSystem(bus, () => {});
    const state = makeState();
    owned(state, 'tutorial').active = false;
    state.turn = 6; // past domination-hint window (turn <= 5)
    owned(state, 'settings').advisorsEnabled = { builder: false, explorer: false, chancellor: true, warchief: true, treasurer: false, scholar: false, spymaster: false, artisan: false };
    const messages: any[] = [];
    bus.on('advisor:message', (msg) => messages.push(msg));

    advisor.check(state);
    // No tutorial messages, and chancellor/warchief won't trigger without the right conditions
    expect(messages).toHaveLength(0);
  });

  it('shows chancellor hostile-civ warning', () => {
    const bus = new EventBus();
    const advisor = new AdvisorSystem(bus, () => {});
    const state = makeState();
    owned(state, 'tutorial').active = false;
    owned(state, 'settings').advisorsEnabled = { builder: false, explorer: false, chancellor: true, warchief: false, treasurer: false, scholar: false, spymaster: false, artisan: false };
    // Set hostile relationship
    ownedDiplomacy(owned(state.civilizations, 'player')).relationships['ai-1'] = -40;

    const messages: any[] = [];
    bus.on('advisor:message', (msg) => messages.push(msg));

    advisor.check(state);
    expect(messages).toHaveLength(1);
    expect(messages[0].advisor).toBe('chancellor');
    expect(messages[0].message).toContain('hostile');
  });

  it('shows chancellor alliance opportunity', () => {
    const bus = new EventBus();
    const advisor = new AdvisorSystem(bus, () => {});
    const state = makeState();
    owned(state, 'tutorial').active = false;
    owned(state, 'settings').advisorsEnabled = { builder: false, explorer: false, chancellor: true, warchief: false, treasurer: false, scholar: false, spymaster: false, artisan: false };
    ownedDiplomacy(owned(state.civilizations, 'player')).relationships['ai-1'] = 50;
    ownedDiplomacy(owned(state.civilizations, 'player')).treaties = [];

    const messages: any[] = [];
    bus.on('advisor:message', (msg) => messages.push(msg));

    advisor.check(state);
    expect(messages).toHaveLength(1);
    expect(messages[0].advisor).toBe('chancellor');
    expect(messages[0].message).toContain('favorably');
  });

  it('shows warchief undefended city warning', () => {
    const bus = new EventBus();
    const advisor = new AdvisorSystem(bus, () => {});
    const state = stateWithCity();
    owned(state, 'tutorial').active = false;
    owned(state, 'settings').advisorsEnabled = { builder: false, explorer: false, chancellor: false, warchief: true, treasurer: false, scholar: false, spymaster: false, artisan: false };

    // Move all player units away from city
    for (const unit of ownedAll(state.units)) {
      if (unit.owner === 'player') {
        unit.position = { q: 0, r: 0 };
      }
    }

    const messages: any[] = [];
    bus.on('advisor:message', (msg) => messages.push(msg));

    advisor.check(state);
    expect(messages).toHaveLength(1);
    expect(messages[0].advisor).toBe('warchief');
    expect(messages[0].message).toContain('garrison');
  });

  it('shows war notification from chancellor', () => {
    const bus = new EventBus();
    const advisor = new AdvisorSystem(bus, () => {});
    const state = makeState();
    owned(state, 'tutorial').active = false;
    owned(state, 'settings').advisorsEnabled = { builder: false, explorer: false, chancellor: true, warchief: false, treasurer: false, scholar: false, spymaster: false, artisan: false };
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['ai-1'];
    ownedDiplomacy(owned(state.civilizations, 'player')).relationships['ai-1'] = -60;

    const messages: any[] = [];
    bus.on('advisor:message', (msg) => messages.push(msg));

    advisor.check(state);
    expect(messages).toHaveLength(1);
    expect(messages[0].advisor).toBe('chancellor');
    expect(messages[0].message).toContain('war');
  });

  it('#919 MR3: chancellor unrest warning names the Courthouse only once magistracy is researched', () => {
    function unrestState(withMagistracy: boolean): GameState {
      const state = stateWithCity();
      owned(state, 'tutorial').active = false;
      owned(state, 'settings').advisorsEnabled = { builder: false, explorer: false, chancellor: true, warchief: false, treasurer: false, scholar: false, spymaster: false, artisan: false };
      const cityId = fixtureValue(state.civilizations.player).cities[0];
      owned(state.cities, fixtureValue(cityId)).unrestLevel = 1;
      ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = []; // keep the unrest message ahead of the war one
      if (withMagistracy) {
        owned(owned(state.civilizations, 'player'), 'techState').completed = [...fixtureValue(state.civilizations.player).techState.completed, 'magistracy'];
      }
      return state;
    }

    const withMsg: any[] = [];
    const busA = new EventBus();
    busA.on('advisor:message', m => withMsg.push(m));
    new AdvisorSystem(busA, () => {}).check(unrestState(true));
    const withText = withMsg.find(m => m.advisor === 'chancellor')?.message ?? '';
    expect(withText).toMatch(/discontent|unrest/i);
    expect(withText).toMatch(/courthouse/i);

    const withoutMsg: any[] = [];
    const busB = new EventBus();
    busB.on('advisor:message', m => withoutMsg.push(m));
    new AdvisorSystem(busB, () => {}).check(unrestState(false));
    const withoutText = withoutMsg.find(m => m.advisor === 'chancellor')?.message ?? '';
    expect(withoutText).toMatch(/discontent|unrest/i);
    expect(withoutText).not.toMatch(/courthouse/i);
    expect(withoutText).not.toMatch(/happiness improvement/i);
  });

  it('does nothing when all advisors are disabled and tutorial is off', () => {
    const bus = new EventBus();
    const advisor = new AdvisorSystem(bus, () => {});
    const state = makeState();
    owned(state, 'tutorial').active = false;
    owned(state, 'settings').tutorialEnabled = false;
    owned(state, 'settings').advisorsEnabled = { builder: false, explorer: false, chancellor: false, warchief: false, treasurer: false, scholar: false, spymaster: false, artisan: false };

    const messages: any[] = [];
    bus.on('advisor:message', (msg) => messages.push(msg));

    advisor.check(state);
    expect(messages).toHaveLength(0);
  });

  it('resetMessage allows showing the message again', () => {
    const bus = new EventBus();
    const advisor = new AdvisorSystem(bus, () => {});
    const state = makeState();
    const messages: any[] = [];
    bus.on('advisor:message', (msg) => messages.push(msg));

    advisor.check(state);
    expect(messages).toHaveLength(1);

    advisor.resetMessage('welcome');
    advisor.check(state);
    expect(messages).toHaveLength(2);
  });

  it('shows scholar no-research reminder when tech completed but idle', () => {
    const bus = new EventBus();
    const advisor = new AdvisorSystem(bus, () => {});
    const state = stateWithCity(); // research needs a city (#1692)
    owned(state, 'tutorial').active = false;
    owned(state, 'settings').advisorsEnabled = { builder: false, explorer: false, chancellor: false, warchief: false, treasurer: false, scholar: true, spymaster: false, artisan: false };
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['agriculture'];
    owned(owned(state.civilizations, 'player'), 'techState').currentResearch = null;
    state.turn = 5;

    const messages: any[] = [];
    bus.on('advisor:message', (msg) => messages.push(msg));

    advisor.check(state);
    expect(messages).toHaveLength(1);
    expect(messages[0].advisor).toBe('scholar');
    expect(messages[0].message).toContain('idle');
  });

  it('shows treasurer broke warning when gold is low', () => {
    const bus = new EventBus();
    const advisor = new AdvisorSystem(bus, () => {});
    const state = stateWithCity();
    owned(state, 'tutorial').active = false;
    owned(state, 'settings').advisorsEnabled = { builder: false, explorer: false, chancellor: false, warchief: false, treasurer: true, scholar: false, spymaster: false, artisan: false };
    owned(state.civilizations, 'player').gold = 5;
    state.turn = 10;

    const messages: any[] = [];
    bus.on('advisor:message', (msg) => messages.push(msg));

    advisor.check(state);
    expect(messages).toHaveLength(1);
    expect(messages[0].advisor).toBe('treasurer');
    expect(messages[0].message).toContain('empty');
  });

  it('does not call a small but growing treasury empty (#1692)', () => {
    const bus = new EventBus();
    const advisor = new AdvisorSystem(bus, () => {});
    const state = stateWithCity();
    owned(state, 'tutorial').active = false;
    owned(state, 'settings').advisorsEnabled = { builder: false, explorer: false, chancellor: false, warchief: false, treasurer: true, scholar: false, spymaster: false, artisan: false };
    owned(state.civilizations, 'player').gold = 5;
    state.turn = 10;
    state.economyStatusByCiv = { player: { netGoldPerTurn: 2 } } as unknown as typeof state.economyStatusByCiv;

    const messages: any[] = [];
    bus.on('advisor:message', (msg) => messages.push(msg));

    advisor.check(state);
    expect(messages).toHaveLength(0);
  });

  it('does not show treasurer broke on turn 1', () => {
    const bus = new EventBus();
    const advisor = new AdvisorSystem(bus, () => {});
    const state = stateWithCity();
    owned(state, 'tutorial').active = false;
    owned(state, 'settings').advisorsEnabled = { builder: false, explorer: false, chancellor: false, warchief: false, treasurer: true, scholar: false, spymaster: false, artisan: false };
    owned(state.civilizations, 'player').gold = 0;
    state.turn = 1;

    const messages: any[] = [];
    bus.on('advisor:message', (msg) => messages.push(msg));

    advisor.check(state);
    expect(messages).toHaveLength(0);
  });

  it('shows treasurer rich-idle when gold high and no production', () => {
    const bus = new EventBus();
    const advisor = new AdvisorSystem(bus, () => {});
    const state = stateWithCity();
    owned(state, 'tutorial').active = false;
    owned(state, 'settings').advisorsEnabled = { builder: false, explorer: false, chancellor: false, warchief: false, treasurer: true, scholar: false, spymaster: false, artisan: false };
    owned(state.civilizations, 'player').gold = 200;
    // Ensure city has empty production queue
    const cityId = fixtureValue(state.civilizations.player).cities[0];
    owned(state.cities, fixtureValue(cityId)).productionQueue = [];

    const messages: any[] = [];
    bus.on('advisor:message', (msg) => messages.push(msg));

    advisor.check(state);
    expect(messages).toHaveLength(1);
    expect(messages[0].advisor).toBe('treasurer');
    expect(messages[0].message).toContain('fortune');
  });

  it('shows build-unit guidance when a later city is idle', () => {
    const bus = new EventBus();
    const advisor = new AdvisorSystem(bus, () => {});
    const state = stateWithCity();
    owned(state, 'settings').advisorsEnabled = { builder: true, explorer: false, chancellor: false, warchief: false, treasurer: false, scholar: false, spymaster: false, artisan: false };
    owned(state, 'tutorial').active = true;
    owned(state, 'tutorial').completedSteps = ['welcome', 'found_city', 'explore', 'build_improvement', 'research_tech'];

    const secondCity = foundCity('player', { q: 3, r: 0 }, state.map, state.idCounters);
    secondCity.productionQueue = [];
    state.cities[secondCity.id] = secondCity;
    owned(state.civilizations, 'player').cities.push(secondCity.id);

    const firstCityId = fixtureValue(state.civilizations.player).cities[0];
    owned(state.cities, fixtureValue(firstCityId)).productionQueue = ['warrior'];

    const messages: any[] = [];
    bus.on('advisor:message', (msg) => messages.push(msg));

    advisor.check(state);
    expect(messages).toHaveLength(1);
    expect(messages[0].message).toContain('queue up a Warrior');
  });

  it('getAdvisorMessageIds includes new advisor IDs', () => {
    const ids = getAdvisorMessageIds();
    expect(ids).toContain('welcome');
    expect(ids).toContain('chancellor_hostile_civ');
    expect(ids).toContain('warchief_undefended_city');
    expect(ids).toContain('scholar_no_research');
    expect(ids).toContain('scholar_wonder');
    expect(ids).toContain('scholar_era');
    expect(ids).toContain('treasurer_rich_idle');
    expect(ids).toContain('treasurer_broke');
    expect(ids).toContain('treasurer_village_gold');
  });

  it('getAdvisorMessageIds includes minor civ messages', () => {
    const ids = getAdvisorMessageIds();
    expect(ids).toContain('chancellor_ally_city_state');
    expect(ids).toContain('chancellor_conquest_warning');
    expect(ids).toContain('warchief_undefended_city_state');
    expect(ids).toContain('warchief_guerrilla_harass');
    expect(ids).toContain('treasurer_mercantile_ally');
    expect(ids).toContain('scholar_cultural_ally');
  });

  it('shows Artisan guidance when a legendary wonder is eligible but not started', () => {
    const bus = new EventBus();
    const advisor = new AdvisorSystem(bus, () => {});
    const state = stateWithCity() as any;
    state.tutorial.active = false;
    state.settings.advisorsEnabled = { builder: false, explorer: false, chancellor: false, warchief: false, treasurer: false, scholar: false, spymaster: false, artisan: true };
    state.legendaryWonderProjects = {
      'oracle-of-delphi': {
        wonderId: 'oracle-of-delphi',
        ownerId: 'player',
        cityId: state.civilizations.player.cities[0],
        phase: 'ready_to_build',
        investedProduction: 0,
        transferableProduction: 0,
        questSteps: [],
      },
    };

    const messages: any[] = [];
    bus.on('advisor:message', msg => messages.push(msg));
    advisor.check(state);

    expect(messages).toHaveLength(1);
    expect(messages[0].advisor).toBe('artisan');
    expect(messages[0].message).toMatch(/Build list/i);
    expect(messages[0].message).toMatch(/Start Construction/i);
  });

  it('warns when a current-player wonder race is underway', () => {
    const bus = new EventBus();
    const advisor = new AdvisorSystem(bus, () => {});
    const state = stateWithCity() as any;
    state.tutorial.active = false;
    state.settings.advisorsEnabled = { builder: false, explorer: false, chancellor: false, warchief: false, treasurer: false, scholar: false, spymaster: false, artisan: true };
    state.legendaryWonderProjects = {
      'great-library': {
        wonderId: 'great-library',
        ownerId: 'player',
        cityId: state.civilizations.player.cities[0],
        phase: 'building',
        investedProduction: 40,
        transferableProduction: 0,
        questSteps: [],
      },
    };

    const messages: any[] = [];
    bus.on('advisor:message', msg => messages.push(msg));
    advisor.check(state);

    expect(messages).toHaveLength(1);
    expect(messages[0].advisor).toBe('artisan');
    expect(messages[0].message).toMatch(/delay|legacy|wonder/i);
  });

  it('celebrates a completed wonder for the current player', () => {
    const bus = new EventBus();
    const advisor = new AdvisorSystem(bus, () => {});
    const state = stateWithCity() as any;
    state.tutorial.active = false;
    state.settings.advisorsEnabled = { builder: false, explorer: false, chancellor: false, warchief: false, treasurer: false, scholar: false, spymaster: false, artisan: true };
    state.legendaryWonderProjects = {
      'oracle-of-delphi': {
        wonderId: 'oracle-of-delphi',
        ownerId: 'player',
        cityId: state.civilizations.player.cities[0],
        phase: 'completed',
        investedProduction: 120,
        transferableProduction: 0,
        questSteps: [],
      },
    };

    const messages: any[] = [];
    bus.on('advisor:message', msg => messages.push(msg));
    advisor.check(state);

    expect(messages).toHaveLength(1);
    expect(messages[0].advisor).toBe('artisan');
    expect(messages[0].message).toMatch(/complete|legacy/i);
  });

  it('reacts when the current player loses a wonder race', () => {
    const bus = new EventBus();
    const advisor = new AdvisorSystem(bus, () => {});
    const state = stateWithCity() as any;
    state.tutorial.active = false;
    state.settings.advisorsEnabled = { builder: false, explorer: false, chancellor: false, warchief: false, treasurer: false, scholar: false, spymaster: false, artisan: true };
    state.legendaryWonderProjects = {
      'oracle-of-delphi': {
        wonderId: 'oracle-of-delphi',
        ownerId: 'player',
        cityId: state.civilizations.player.cities[0],
        phase: 'lost_race',
        investedProduction: 90,
        transferableProduction: 25,
        questSteps: [],
      },
    };

    const messages: any[] = [];
    bus.on('advisor:message', msg => messages.push(msg));
    advisor.check(state);

    expect(messages).toHaveLength(1);
    expect(messages[0].advisor).toBe('artisan');
    expect(messages[0].message).toMatch(/rival|glory|wonder/i);
  });

  it('does not surface another human players wonder state in hot seat', () => {
    const bus = new EventBus();
    const advisor = new AdvisorSystem(bus, () => {});
    const state = stateWithCity() as any;
    state.currentPlayer = 'player-2';
    state.civilizations['player-2'] = {
      ...state.civilizations.player,
      id: 'player-2',
      isHuman: true,
      cities: ['city-player-2'],
    };
    state.cities['city-player-2'] = {
      ...state.cities[state.civilizations.player.cities[0]],
      id: 'city-player-2',
      owner: 'player-2',
    };
    state.tutorial.active = false;
    state.settings.advisorsEnabled = { builder: false, explorer: false, chancellor: false, warchief: false, treasurer: false, scholar: false, spymaster: false, artisan: true };
    state.legendaryWonderProjects = {
      'oracle-of-delphi': {
        wonderId: 'oracle-of-delphi',
        ownerId: 'player',
        cityId: state.civilizations.player.cities[0],
        phase: 'ready_to_build',
        investedProduction: 0,
        transferableProduction: 0,
        questSteps: [],
      },
    };

    const messages: any[] = [];
    bus.on('advisor:message', msg => messages.push(msg));
    advisor.check(state);

    expect(messages).toHaveLength(0);
  });

  it('emits a bounded council-memory callback when no regular advisor line fires', () => {
    const bus = new EventBus();
    let recorded: GameState | undefined;
    const advisor = new AdvisorSystem(bus, next => { recorded = next; });
    const state = makeState();
    owned(state, 'tutorial').active = false;
    owned(state, 'settings').advisorsEnabled = { builder: false, explorer: false, chancellor: false, warchief: false, treasurer: false, scholar: true, spymaster: false, artisan: false };
    state.councilMemory = {
      player: {
        entries: [
          {
            key: 'build-archive',
            advisor: 'scholar',
            kind: 'wonder-plan',
            turn: 5,
            subjects: { wonderId: 'world-archive' },
            outcome: 'followed',
          },
        ],
        eraCallbackCount: 0,
        callbackEra: state.era,
      },
    };
    const messages: any[] = [];
    bus.on('advisor:message', (msg) => messages.push(msg));

    // The published state is frozen (#1996): the delivery is recorded in a new state, never in place.
    advisor.check(deepFreeze(state));

    expect(messages).toHaveLength(1);
    expect(messages[0].advisor).toBe('scholar');
    expect(messages[0].message).toMatch(/archive|council|wonder/i);
    expect(fixtureValue(fixtureValue(state.councilMemory.player).entries[0]).lastCallbackTurn).toBeUndefined();
    expect(fixtureValue(fixtureValue(recorded?.councilMemory?.player).entries[0]).lastCallbackTurn).toBe(state.turn);
    expect(fixtureValue(recorded?.councilMemory?.player).eraCallbackCount).toBe(1);
  });
});

// ── SESSION_SHOWN_TIPS + resources-intro ─────────────────────────────────────

describe('SESSION_SHOWN_TIPS deduplication', () => {
  afterEach(() => {
    SESSION_SHOWN_TIPS.clear();
  });

  it('resources-intro is in the ADVISOR_MESSAGES list', () => {
    expect(getAdvisorMessageIds()).toContain('resources-intro');
  });

  it('resources-intro does not fire before turn 3', () => {
    const state = makeState();
    owned(state, 'tutorial').active = false;
    state.turn = 2;
    owned(state, 'settings').advisorsEnabled = { builder: false, explorer: true, chancellor: false, warchief: false, treasurer: false, scholar: false, spymaster: false, artisan: false };
    const bus = new EventBus();
    const messages: any[] = [];
    bus.on('advisor:message', (msg) => messages.push(msg));
    const advisor = new AdvisorSystem(bus, () => {});
    advisor.check(state);
    expect(messages.some(m => (m.message as string).includes('Special resources'))).toBe(false);
  });

  it('resources-intro fires at turn 3 when explorer enabled and no resources acquired', () => {
    const state = makeState();
    owned(state, 'tutorial').active = false;
    state.turn = 3;
    owned(state, 'settings').advisorsEnabled = { builder: false, explorer: true, chancellor: false, warchief: false, treasurer: false, scholar: false, spymaster: false, artisan: false };
    const bus = new EventBus();
    const messages: any[] = [];
    bus.on('advisor:message', (msg) => messages.push(msg));
    const advisor = new AdvisorSystem(bus, () => {});
    advisor.check(state);
    expect(messages.some(m => (m.message as string).includes('Special resources'))).toBe(true);
  });

  it('prevents resources-intro from firing again once in SESSION_SHOWN_TIPS', () => {
    SESSION_SHOWN_TIPS.add('resources-intro');
    const state = makeState();
    owned(state, 'tutorial').active = false;
    state.turn = 3;
    owned(state, 'settings').advisorsEnabled = { builder: false, explorer: true, chancellor: false, warchief: false, treasurer: false, scholar: false, spymaster: false, artisan: false };
    const bus = new EventBus();
    const messages: any[] = [];
    bus.on('advisor:message', (msg) => messages.push(msg));
    const advisor = new AdvisorSystem(bus, () => {});
    advisor.check(state);
    expect(messages.some(m => (m.message as string).includes('Special resources'))).toBe(false);
  });

  it('check() adds fired tip ids to SESSION_SHOWN_TIPS', () => {
    const state = makeState();
    owned(state, 'tutorial').active = false;
    state.turn = 3;
    owned(state, 'settings').advisorsEnabled = { builder: false, explorer: true, chancellor: false, warchief: false, treasurer: false, scholar: false, spymaster: false, artisan: false };
    const bus = new EventBus();
    const advisor = new AdvisorSystem(bus, () => {});
    advisor.check(state);
    expect(SESSION_SHOWN_TIPS.has('resources-intro')).toBe(true);
  });

  it('resources-intro does NOT fire when civ has already acquired a resource', () => {
    // stateWithCity() founds a city so getCivAvailableResources can inspect ownedTiles.
    // makeState() has no city yet (only a settler), so getCivAvailableResources would
    // always return an empty set and the trigger would fire incorrectly.
    const state = stateWithCity();
    owned(state, 'tutorial').active = false;
    state.turn = 5;
    owned(state, 'settings').advisorsEnabled = { builder: false, explorer: true, chancellor: false, warchief: false, treasurer: false, scholar: false, spymaster: false, artisan: false };
    const civId = state.currentPlayer;
    owned(owned(state.civilizations, civId), 'techState').completed = ['bronze-working'];
    // Add a completed mine on an iron tile inside the city's owned territory
    const cityId = fixtureValue(state.civilizations[civId]).cities[0];
    const tileCoord = { q: 99, r: 0 };
    owned(state, 'map').tiles['99,0'] = {
      coord: tileCoord, terrain: 'hills', elevation: 'lowland',
      resource: 'iron' as never, improvement: 'mine', owner: civId,
      improvementTurnsLeft: 0, hasRiver: false, wonder: null,
    };
    state.cities[fixtureValue(cityId)] = {
      ...fixtureValue(state.cities[fixtureValue(cityId)]),
      ownedTiles: [...fixtureValue(state.cities[fixtureValue(cityId)]).ownedTiles, tileCoord],
    };
    const bus = new EventBus();
    const messages: any[] = [];
    bus.on('advisor:message', (msg) => messages.push(msg));
    const advisor = new AdvisorSystem(bus, () => {});
    advisor.check(state);
    expect(messages.some(m => (m.message as string).includes('Special resources'))).toBe(false);
  });
});

// ── fireResourceDiscoveredTip ─────────────────────────────────────────────────

describe('fireResourceDiscoveredTip', () => {
  afterEach(() => {
    SESSION_SHOWN_TIPS.clear();
  });

  it('emits advisor:message for a known resource the civ has tech for and returns true', () => {
    const state = makeState();
    owned(state, 'tutorial').active = false;
    owned(state, 'settings').advisorsEnabled = { builder: false, explorer: true, chancellor: false, warchief: false, treasurer: false, scholar: false, spymaster: false, artisan: false };
    // Give the player the tech needed for iron ('bronze-working')
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['bronze-working'];
    const bus = new EventBus();
    const messages: any[] = [];
    bus.on('advisor:message', (msg) => messages.push(msg));

    const fired = fireResourceDiscoveredTip('iron', state, bus);

    expect(fired).toBe(true);
    expect(messages).toHaveLength(1);
    expect(messages[0].advisor).toBe('explorer');
    expect(messages[0].message).toContain('Iron');
    expect(messages[0].message).toContain('Expedition');
  });

  it('mentions tech requirement when civ lacks the enabling tech', () => {
    const state = makeState();
    owned(state, 'tutorial').active = false;
    owned(state, 'settings').advisorsEnabled = { builder: false, explorer: true, chancellor: false, warchief: false, treasurer: false, scholar: false, spymaster: false, artisan: false };
    owned(owned(state.civilizations, 'player'), 'techState').completed = [];
    const bus = new EventBus();
    const messages: any[] = [];
    bus.on('advisor:message', (msg) => messages.push(msg));

    const fired = fireResourceDiscoveredTip('iron', state, bus);

    expect(fired).toBe(true);
    expect(messages[0].message).toContain('bronze-working');
  });

  it('deduplicates: only fires once per resource per session and returns false on repeat', () => {
    const state = makeState();
    owned(state, 'tutorial').active = false;
    owned(state, 'settings').advisorsEnabled = { builder: false, explorer: true, chancellor: false, warchief: false, treasurer: false, scholar: false, spymaster: false, artisan: false };
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['bronze-working'];
    const bus = new EventBus();
    const messages: any[] = [];
    bus.on('advisor:message', (msg) => messages.push(msg));

    const first = fireResourceDiscoveredTip('iron', state, bus);
    const second = fireResourceDiscoveredTip('iron', state, bus);

    expect(first).toBe(true);
    expect(second).toBe(false);
    expect(messages).toHaveLength(1);
  });

  it('returns false and does not fire when explorer advisor is disabled', () => {
    const state = makeState();
    owned(state, 'tutorial').active = false;
    owned(state, 'settings').advisorsEnabled = { builder: false, explorer: false, chancellor: false, warchief: false, treasurer: false, scholar: false, spymaster: false, artisan: false };
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['bronze-working'];
    const bus = new EventBus();
    const messages: any[] = [];
    bus.on('advisor:message', (msg) => messages.push(msg));

    const fired = fireResourceDiscoveredTip('iron', state, bus);

    expect(fired).toBe(false);
    expect(messages).toHaveLength(0);
  });

  it('returns false when disabled (not adding to SESSION_SHOWN_TIPS), so it can fire later when enabled', () => {
    const state = makeState();
    owned(state, 'tutorial').active = false;
    owned(state, 'settings').advisorsEnabled = { builder: false, explorer: false, chancellor: false, warchief: false, treasurer: false, scholar: false, spymaster: false, artisan: false };
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['bronze-working'];
    const bus = new EventBus();

    fireResourceDiscoveredTip('iron', state, bus); // disabled — should NOT add to SESSION_SHOWN_TIPS
    expect(SESSION_SHOWN_TIPS.has('resource-discovered-iron')).toBe(false);

    // Now enable the advisor — tip should fire
    owned(state, 'settings').advisorsEnabled = { builder: false, explorer: true, chancellor: false, warchief: false, treasurer: false, scholar: false, spymaster: false, artisan: false };
    const messages: any[] = [];
    bus.on('advisor:message', (msg) => messages.push(msg));
    const fired = fireResourceDiscoveredTip('iron', state, bus);
    expect(fired).toBe(true);
    expect(messages).toHaveLength(1);
  });
});

describe('#544 MR2 — first-time supply tutorial', () => {
  function stateWithAllPriorTutorialStepsDone(): WorkingState {
    const state = stateWithCity();
    owned(state, 'tutorial').active = true;
    owned(state, 'tutorial').completedSteps = ['welcome', 'found_city', 'explore', 'build_improvement', 'research_tech', 'build_unit', 'combat', 'complete'];
    return state;
  }

  it('fires supply_intro the first time a participating unit is not full supply', () => {
    const bus = new EventBus();
    const advisor = new AdvisorSystem(bus, () => {});
    const state = stateWithAllPriorTutorialStepsDone();
    const warrior = Object.values(state.units).find((u): u is Unit => u.owner === 'player' && u.type === 'warrior');
    state.units[warrior!.id] = { ...warrior!, landSupply: { state: 'grace', hostileUnsupportedTurns: 1, suppliedTurnsSinceRecovery: 0 } };

    const stepEvents: any[] = [];
    bus.on('tutorial:step', event => stepEvents.push(event));

    advisor.check(state);

    expect(stepEvents.some(e => e.step === 'supply_intro')).toBe(true);
  });

  it('does not fire supply_intro while every participating unit is at full supply', () => {
    const bus = new EventBus();
    const advisor = new AdvisorSystem(bus, () => {});
    const state = stateWithAllPriorTutorialStepsDone();

    const stepEvents: any[] = [];
    bus.on('tutorial:step', event => stepEvents.push(event));

    advisor.check(state);

    expect(stepEvents.some(e => e.step === 'supply_intro')).toBe(false);
  });

  it('resetMessage + check re-shows supply_intro on demand (the reopen affordance)', () => {
    const bus = new EventBus();
    const advisor = new AdvisorSystem(bus, () => {});
    const state = stateWithAllPriorTutorialStepsDone();
    const warrior = Object.values(state.units).find((u): u is Unit => u.owner === 'player' && u.type === 'warrior');
    state.units[warrior!.id] = { ...warrior!, landSupply: { state: 'grace', hostileUnsupportedTurns: 1, suppliedTurnsSinceRecovery: 0 } };

    const stepEvents: any[] = [];
    bus.on('tutorial:step', event => stepEvents.push(event));

    advisor.check(state);
    expect(stepEvents.filter(e => e.step === 'supply_intro')).toHaveLength(1);

    // Without reopening, a second check() does not re-fire it.
    advisor.check(state);
    expect(stepEvents.filter(e => e.step === 'supply_intro')).toHaveLength(1);

    advisor.resetMessage('supply_intro');
    advisor.check(state);
    expect(stepEvents.filter(e => e.step === 'supply_intro')).toHaveLength(2);
  });
});

describe('#544 MR4 — general_command_intro tutorial', () => {
  function stateWithAllPriorTutorialStepsDoneMR4(): WorkingState {
    const state = stateWithCity();
    owned(state, 'tutorial').active = true;
    owned(state, 'tutorial').completedSteps = ['welcome', 'found_city', 'explore', 'build_improvement', 'research_tech', 'build_unit', 'combat', 'complete', 'supply_intro'];
    return state;
  }

  function makeGeneralUnit(overrides: Partial<Unit> = {}): Unit {
    return {
      id: 'gen-1', type: 'great_general', owner: 'player', position: { q: 0, r: 0 },
      movementPointsLeft: 3, health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false,
      generalDefinitionId: 'gen_caesar', ...overrides,
    } as Unit;
  }

  it('triggers once the player owns an operational (non-spawn-turn) General', () => {
    const bus = new EventBus();
    const advisor = new AdvisorSystem(bus, () => {});
    const state = stateWithAllPriorTutorialStepsDoneMR4();
    state.units['gen-1'] = makeGeneralUnit();
    owned(state.civilizations, 'player').units.push('gen-1');

    const stepEvents: any[] = [];
    bus.on('tutorial:step', event => stepEvents.push(event));

    advisor.check(state);

    expect(stepEvents.some(e => e.step === 'general_command_intro')).toBe(true);
  });

  it('does not trigger on the General\'s own spawn turn', () => {
    const bus = new EventBus();
    const advisor = new AdvisorSystem(bus, () => {});
    const state = stateWithAllPriorTutorialStepsDoneMR4();
    state.units['gen-1'] = makeGeneralUnit({ generalNoCommandThisTurn: true });
    owned(state.civilizations, 'player').units.push('gen-1');

    const stepEvents: any[] = [];
    bus.on('tutorial:step', event => stepEvents.push(event));

    advisor.check(state);

    expect(stepEvents.some(e => e.step === 'general_command_intro')).toBe(false);
  });

  it('does not trigger when the player has no General at all', () => {
    const bus = new EventBus();
    const advisor = new AdvisorSystem(bus, () => {});
    const state = stateWithAllPriorTutorialStepsDoneMR4();

    const stepEvents: any[] = [];
    bus.on('tutorial:step', event => stepEvents.push(event));

    advisor.check(state);

    expect(stepEvents.some(e => e.step === 'general_command_intro')).toBe(false);
  });

  it('resetMessage + check re-shows general_command_intro on demand (the reopen affordance)', () => {
    const bus = new EventBus();
    const advisor = new AdvisorSystem(bus, () => {});
    const state = stateWithAllPriorTutorialStepsDoneMR4();
    state.units['gen-1'] = makeGeneralUnit();
    owned(state.civilizations, 'player').units.push('gen-1');

    const stepEvents: any[] = [];
    bus.on('tutorial:step', event => stepEvents.push(event));

    advisor.check(state);
    advisor.check(state);
    expect(stepEvents.filter(e => e.step === 'general_command_intro')).toHaveLength(1);

    advisor.resetMessage('general_command_intro');
    advisor.check(state);
    expect(stepEvents.filter(e => e.step === 'general_command_intro')).toHaveLength(2);
  });
});

describe('#544 MR4 — general_last_stand_crisis_hint', () => {
  function makeGeneralUnit(overrides: Partial<Unit> = {}): Unit {
    return {
      id: 'gen-1', type: 'great_general', owner: 'player', position: { q: 0, r: 0 },
      movementPointsLeft: 3, health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false,
      generalDefinitionId: 'gen_caesar', ...overrides,
    } as Unit;
  }

  function makeWoundedUnit(overrides: Partial<Unit> = {}): Unit {
    return {
      id: 'unit-1', type: 'warrior', owner: 'player', position: { q: 1, r: 0 },
      movementPointsLeft: 1, health: 20, experience: 0, hasMoved: false, hasActed: false, isResting: false,
      ...overrides,
    } as Unit;
  }

  function fires(state: GameState): boolean {
    // check() only fires one message per call ("one message at a time") --
    // isolate this specific hint by disabling every other advisor (so an
    // unrelated always-eligible non-tutorial entry can't win the race) and
    // turning tutorials off entirely (state.tutorial.active defaults to true
    // with no steps completed, so the trivially-true 'welcome' step would
    // otherwise win the race every time on a fresh fixture).
    owned(state, 'settings').advisorsEnabled = {
      builder: false, explorer: false, chancellor: false, warchief: true,
      treasurer: false, scholar: false, spymaster: false, artisan: false,
    };
    owned(state, 'tutorial').active = false;
    const bus = new EventBus();
    const advisor = new AdvisorSystem(bus, () => {});
    const messages: any[] = [];
    bus.on('advisor:message', msg => messages.push(msg));
    advisor.check(state);
    return messages.some(m => m.message.includes('Last Stand'));
  }

  it('fires when a low-HP combat unit is within an eligible General\'s command range', () => {
    const state = stateWithCity();
    state.units['gen-1'] = makeGeneralUnit();
    state.units['unit-1'] = makeWoundedUnit();
    owned(state.civilizations, 'player').units.push('gen-1', 'unit-1');
    expect(fires(state)).toBe(true);
  });

  it('does not fire when a General exists but no unit nearby is wounded', () => {
    const state = stateWithCity();
    state.units['gen-1'] = makeGeneralUnit();
    state.units['unit-1'] = makeWoundedUnit({ health: 100 });
    owned(state.civilizations, 'player').units.push('gen-1', 'unit-1');
    expect(fires(state)).toBe(false);
  });

  it('does not fire when the wounded unit is outside the General\'s command range', () => {
    const state = stateWithCity();
    state.units['gen-1'] = makeGeneralUnit();
    state.units['unit-1'] = makeWoundedUnit({ position: { q: 10, r: 10 } });
    owned(state.civilizations, 'player').units.push('gen-1', 'unit-1');
    expect(fires(state)).toBe(false);
  });

  it('#885 — honours a Swift Commander\'s resolved command range 3 (a baseline range-2 General would not fire)', () => {
    const baseline = stateWithCity();
    baseline.units['gen-1'] = makeGeneralUnit({ generalDefinitionId: 'gen_hannibal' }); // generalist, range 2
    baseline.units['unit-1'] = makeWoundedUnit({ position: { q: 3, r: 0 } });
    owned(baseline.civilizations, 'player').units.push('gen-1', 'unit-1');
    expect(fires(baseline)).toBe(false);

    const swift = stateWithCity();
    swift.units['gen-1'] = makeGeneralUnit({ generalDefinitionId: 'gen_genghis' }); // mobile, range 3
    swift.units['unit-1'] = makeWoundedUnit({ position: { q: 3, r: 0 } });
    owned(swift.civilizations, 'player').units.push('gen-1', 'unit-1');
    expect(fires(swift)).toBe(true);
  });

  it('#888 — fires for a General whose command range comes from a generated (registry) identity', () => {
    const state = stateWithCity();
    const genId = 'generated:rome:3:abcd1234';
    (state as any).generatedGenerals = {
      [genId]: {
        id: genId, name: 'Marcus Valerius', civTypeEligibility: ['rome'], era: 3,
        descriptor: 'Legatus. A Roman field commander, risen through the ranks of the host.',
        portraitIcon: '🦅', origin: 'generated', commandRange: 2, commandCapacity: 3,
        abilityIds: ['rally', 'seize_the_moment', 'last_stand'], maxCommandCharges: 3, cooldownTurns: 10,
      },
    };
    state.units['gen-1'] = makeGeneralUnit({ generalDefinitionId: genId });
    state.units['unit-1'] = makeWoundedUnit();
    owned(state.civilizations, 'player').units.push('gen-1', 'unit-1');
    expect(fires(state)).toBe(true);
  });

  it('does not fire when the only nearby low-HP unit is a civilian', () => {
    const state = stateWithCity();
    state.units['gen-1'] = makeGeneralUnit();
    state.units['unit-1'] = { ...makeWoundedUnit(), type: 'worker' };
    owned(state.civilizations, 'player').units.push('gen-1', 'unit-1');
    expect(fires(state)).toBe(false);
  });

  it('does not fire when the civ has no operational General at all', () => {
    const state = stateWithCity();
    state.units['unit-1'] = makeWoundedUnit();
    owned(state.civilizations, 'player').units.push('unit-1');
    expect(fires(state)).toBe(false);
  });
});

describe('#974 first-bombardment tip', () => {
  it('teaches the bombard-then-capture loop the first time only', () => {
    SESSION_SHOWN_TIPS.clear();
    const state = createNewGame(undefined, 'bombard-tip', 'small');
    owned(state, 'settings').advisorsEnabled = { ...state.settings.advisorsEnabled, warchief: true };
    const bus = new EventBus();
    const messages: unknown[] = [];
    bus.on('advisor:message', m => messages.push(m));

    expect(fireFirstBombardmentTip(state, bus)).toBe(true);
    expect(fireFirstBombardmentTip(state, bus)).toBe(false);
    expect(messages).toHaveLength(1);
    expect(JSON.stringify(messages[0])).toContain('never takes it');
  });

  it('respects the Warchief advisor toggle', () => {
    SESSION_SHOWN_TIPS.clear();
    const state = createNewGame(undefined, 'bombard-tip-off', 'small');
    owned(state, 'settings').advisorsEnabled = { ...state.settings.advisorsEnabled, warchief: false };
    const bus = new EventBus();

    expect(fireFirstBombardmentTip(state, bus)).toBe(false);
  });
});

describe('#910 vassalage advice', () => {
  it('does not infer an incoming offer from hidden rival city counts', () => {
    const state = makeVassalageFixture(); state.currentPlayer = 'overlord';
    owned(state, 'tutorial').active = false;
    const bus = new EventBus(); const messages: string[] = [];
    bus.on('advisor:message', e => messages.push(e.message));
    const advisor = new AdvisorSystem(bus, () => {});
    for (let i = 0; i < 30; i++) advisor.check(state);
    expect(messages.some(m => /vassalage/i.test(m))).toBe(false);
  });
  it('advises the actual human recipient of a live offer and explains its protection cost', () => {
    const state = workingStateOf(applyDiplomaticAction(makeVassalageFixture(), 'vassal', 'overlord', 'offer_vassalage', new EventBus()).state);
    state.currentPlayer = 'overlord'; owned(state, 'tutorial').active = false;
    const bus = new EventBus(); const messages: string[] = [];
    bus.on('advisor:message', e => messages.push(e.message));
    const advisor = new AdvisorSystem(bus, () => {});
    for (let i = 0; i < 30; i++) advisor.check(state);
    expect(messages).toContainEqual(expect.stringMatching(/vassalage offer.*protection/i));
  });
});

describe('War Chief border warning names only enemies the viewer can see', () => {
  function borderWarnings(mutate: (state: WorkingState, near: { q: number; r: number }) => void): string[] {
    const state = stateWithCity();
    state.turn = 20;
    owned(state, 'tutorial').active = false;
    owned(state, 'settings').advisorsEnabled = { builder: false, explorer: false, chancellor: false, warchief: true, treasurer: false, scholar: false, spymaster: false, artisan: false };
    state.barbarianCamps = {};
    const city = state.cities[fixtureValue(fixtureValue(state.civilizations.player).cities[0])];
    const near = { q: fixtureValue(city).position.q + 1, r: fixtureValue(city).position.r };
    owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(near)] = 'visible';
    const foreign: Draft<Unit> = {
      id: 'foreign-unit', type: 'warrior', owner: 'ai-1', position: near, health: 100,
      movementPointsLeft: 1, hasActed: false, hasMoved: false, experience: 0, isResting: false,
    };
    state.units[foreign.id] = foreign;
    owned(state.civilizations, 'ai-1').units.push(foreign.id);
    mutate(state, near);
    const bus = new EventBus();
    const messages: string[] = [];
    bus.on('advisor:message', message => messages.push(message.message));
    new AdvisorSystem(bus, () => {}).check(state);
    return messages.filter(message => message.includes('Enemy forces spotted'));
  }

  it('warns about a visible unit of a civilization we are at war with', () => {
    expect(borderWarnings(state => {
      ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['ai-1'];
      ownedDiplomacy(owned(state.civilizations, 'ai-1')).atWarWith = ['player'];
    })).toHaveLength(1);
  });

  it('does not call a peaceful neighbour\'s unit an enemy force', () => {
    expect(borderWarnings(() => {})).toEqual([]);
  });

  it('does not warn about an enemy unit riding aboard a ship', () => {
    expect(borderWarnings(state => {
      ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['ai-1'];
      ownedDiplomacy(owned(state.civilizations, 'ai-1')).atWarWith = ['player'];
      owned(state.units, 'foreign-unit').transportId = 'some-ship';
    })).toEqual([]);
  });
});

describe('hot seat: an advisor warning about one seat\'s own empire reaches each seat', () => {
  it('a second human whose city revolts is warned even after the first seat was', () => {
    const state = makeState();
    state.turn = 20;
    owned(state, 'tutorial').active = false;
    owned(state, 'settings').advisorsEnabled = { builder: false, explorer: false, chancellor: true, warchief: false, treasurer: false, scholar: false, spymaster: false, artisan: false };
    owned(state.civilizations, 'ai-1').isHuman = true;
    const settlerA = Object.values(state.units).find(u => u.owner === 'player' && u.type === 'settler')!;
    const settlerB = Object.values(state.units).find(u => u.owner === 'ai-1' && u.type === 'settler')!;
    const cityA = foundCity('player', settlerA.position, state.map, state.idCounters);
    const cityB = foundCity('ai-1', settlerB.position, state.map, state.idCounters);
    state.cities[cityA.id] = { ...cityA, unrestLevel: 2 };
    state.cities[cityB.id] = { ...cityB, unrestLevel: 2 };
    owned(state.civilizations, 'player').cities = [cityA.id];
    owned(state.civilizations, 'ai-1').cities = [cityB.id];

    const bus = new EventBus();
    const advisor = new AdvisorSystem(bus, () => {});
    const seen: Array<{ seat: string; message: string }> = [];
    let seat = 'player';
    bus.on('advisor:message', message => seen.push({ seat, message: message.message }));

    const revoltFor = (who: string) => seen.filter(entry => entry.seat === who && entry.message.includes('open revolt'));
    for (let i = 0; i < 12 && revoltFor('player').length === 0; i++) advisor.check({ ...state, currentPlayer: 'player' });
    seat = 'ai-1';
    for (let i = 0; i < 12 && revoltFor('ai-1').length === 0; i++) advisor.check({ ...state, currentPlayer: 'ai-1' });

    expect(revoltFor('player')).toHaveLength(1);
    expect(revoltFor('ai-1')).toHaveLength(1);

    // Once shown, it stays quiet for that seat until it is reset, and a reset re-arms it.
    for (let i = 0; i < 12; i++) advisor.check({ ...state, currentPlayer: 'ai-1' });
    expect(revoltFor('ai-1')).toHaveLength(1);
    advisor.resetMessage('chancellor_revolt_warning');
    for (let i = 0; i < 12 && revoltFor('ai-1').length < 2; i++) advisor.check({ ...state, currentPlayer: 'ai-1' });
    expect(revoltFor('ai-1')).toHaveLength(2);
  });
});

describe('city-state ally advice names only the bonus the ally really gives', () => {
  const ADVISORS_OFF = { builder: false, explorer: false, chancellor: false, warchief: false, treasurer: false, scholar: false, spymaster: false, artisan: false };

  function allyWith(definitionId: string, advisor: 'treasurer' | 'scholar'): string[] {
    const bus = new EventBus();
    const advisorSystem = new AdvisorSystem(bus, () => {});
    const state = makeState();
    owned(state, 'tutorial').active = false;
    owned(state, 'settings').advisorsEnabled = { ...ADVISORS_OFF, [advisor]: true };
    const [allyId] = Object.keys(state.minorCivs);
    const ally = owned(state.minorCivs, fixtureValue(allyId));
    ally.definitionId = definitionId;
    ally.chainStatusByCiv = { ...ally.chainStatusByCiv, player: { ...(ally.chainStatusByCiv.player as any), status: 'allied' } };
    owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(fixtureValue(state.cities[ally.cityId]).position)] = 'fog';
    const messages: string[] = [];
    bus.on('advisor:message', message => messages.push(message.message));
    advisorSystem.check(state);
    return messages;
  }

  it('the Treasurer credits a gold ally with our income', () => {
    expect(allyWith('carthage', 'treasurer')).toContain('Our mercantile ally is boosting our income.');
  });

  it('the Treasurer says nothing about income for an ally that gives no gold', () => {
    expect(allyWith('sparta', 'treasurer')).not.toContain('Our mercantile ally is boosting our income.');
  });

  it('the Scholar credits a science ally with our knowledge', () => {
    const scienceAlly = MINOR_CIV_DEFINITIONS.find(d => d.allyBonus.type === 'science_per_turn')!;
    expect(allyWith(scienceAlly.id, 'scholar')).toContain('Our cultural ally advances our knowledge.');
  });

  it('the Scholar says nothing about knowledge for a production or unit ally', () => {
    const productionAlly = MINOR_CIV_DEFINITIONS.find(d => d.allyBonus.type === 'production_per_turn')!;
    expect(allyWith(productionAlly.id, 'scholar')).not.toContain('Our cultural ally advances our knowledge.');
    expect(allyWith('sparta', 'scholar')).not.toContain('Our cultural ally advances our knowledge.');
  });
});

describe('the undefended-city warning uses the garrison a capture respects', () => {
  const NO_GARRISON = 'One of our cities has no garrison! Train a warrior or move troops there immediately.';

  function warchiefMessages(addToCity: (state: WorkingState, cityId: string) => void): string[] {
    const bus = new EventBus();
    const advisorSystem = new AdvisorSystem(bus, () => {});
    const state = stateWithCity();
    state.turn = 10;
    owned(state, 'tutorial').active = false;
    owned(state, 'settings').advisorsEnabled = { builder: false, explorer: false, chancellor: false, warchief: true, treasurer: false, scholar: false, spymaster: false, artisan: false };
    const cityId = fixtureValue(state.civilizations.player).cities[0];
    const cityKey = hexKey(fixtureValue(state.cities[fixtureValue(cityId)]).position);
    for (const unit of ownedAll(state.units)) {
      if (unit.owner === 'player' && hexKey(unit.position) === cityKey) unit.position = { q: unit.position.q + 2, r: unit.position.r };
    }
    addToCity(state, fixtureValue(cityId));
    const messages: string[] = [];
    bus.on('advisor:message', message => messages.push(message.message));
    advisorSystem.check(state);
    return messages;
  }

  it('warns when the only unit in the city is an aircraft based at its airfield', () => {
    const messages = warchiefMessages((state, cityId) => {
      const city = state.cities[cityId];
      const fighter = { ...createUnit('biplane', 'player', fixtureValue(city).position, state.idCounters), id: 'fighter', airBase: { kind: 'city' as const, cityId } };
      state.units[fighter.id] = fighter;
      owned(state.civilizations, 'player').units.push(fighter.id);
    });
    expect(messages).toContain(NO_GARRISON);
  });

  it('stays quiet when a ground unit holds the city', () => {
    const messages = warchiefMessages((state, cityId) => {
      const warrior = { ...createUnit('warrior', 'player', fixtureValue(state.cities[cityId]).position, state.idCounters), id: 'holder' };
      state.units[warrior.id] = warrior;
      owned(state.civilizations, 'player').units.push(warrior.id);
    });
    expect(messages).not.toContain(NO_GARRISON);
  });
});

describe('campaign-scoped advisor dedupe and disabled-advisor tip gating', () => {
  afterEach(() => {
    SESSION_SHOWN_TIPS.clear();
  });

  it('re-arms per-seat non-tutorial advisor messages when switching to a new campaign while keeping tutorial steps session-wide', () => {
    const bus = new EventBus();
    const advisor = new AdvisorSystem(bus, () => {});
    const messages: Array<{ advisor: string; message: string }> = [];
    bus.on('advisor:message', message => messages.push({ advisor: message.advisor, message: message.message }));

    const campaignA = makeState({ playthroughId: 'adv-campaign-a' });
    owned(campaignA, 'settings').advisorsEnabled = {
      builder: false, explorer: false, chancellor: true, warchief: false,
      treasurer: false, scholar: false, spymaster: false, artisan: false,
    };
    ownedDiplomacy(owned(campaignA.civilizations, 'player')).atWarWith = ['ai-1'];

    // First check emits the tutorial 'welcome' step; second emits the chancellor war warning.
    advisor.check(campaignA);
    advisor.check(campaignA);
    expect(messages.filter(m => m.message.includes('Welcome, leader'))).toHaveLength(1);
    expect(messages.filter(m => m.advisor === 'chancellor' && m.message.includes('war'))).toHaveLength(1);

    // Switching to campaign B clears per-seat warnings without re-firing the already-shown tutorial step.
    const campaignB = makeState({ playthroughId: 'adv-campaign-b' });
    owned(campaignB, 'settings').advisorsEnabled = {
      builder: false, explorer: false, chancellor: true, warchief: false,
      treasurer: false, scholar: false, spymaster: false, artisan: false,
    };
    ownedDiplomacy(owned(campaignB.civilizations, 'player')).atWarWith = ['ai-1'];

    advisor.check(campaignB);
    expect(messages.filter(m => m.message.includes('Welcome, leader'))).toHaveLength(1);
    expect(messages.filter(m => m.advisor === 'chancellor' && m.message.includes('war'))).toHaveLength(2);
  });

  it('silences fireResourceDiscoveredTip and fireFirstBombardmentTip while the advisor is disabled for the current turn', () => {
    const bus = new EventBus();
    const messages: unknown[] = [];
    bus.on('advisor:message', msg => messages.push(msg));

    const state = makeState({ turn: 10 });
    owned(state, 'settings').advisorsEnabled = {
      builder: false, explorer: true, chancellor: false, warchief: true,
      treasurer: false, scholar: false, spymaster: false, artisan: false,
    };
    owned(state.civilizations, 'player').advisorDisabledUntil = { explorer: 12, warchief: 10 };

    expect(fireResourceDiscoveredTip('iron', state, bus)).toBe(false);
    expect(fireFirstBombardmentTip(state, bus)).toBe(false);
    expect(messages).toHaveLength(0);
    expect(SESSION_SHOWN_TIPS.has('resource-discovered-iron')).toBe(false);
    expect(SESSION_SHOWN_TIPS.has('first-city-bombardment')).toBe(false);

    // Once the disable window expires, both tips fire normally.
    state.turn = 13;
    expect(fireResourceDiscoveredTip('iron', state, bus)).toBe(true);
    expect(fireFirstBombardmentTip(state, bus)).toBe(true);
    expect(messages).toHaveLength(2);
  });

  it('ignores dead workers, dead barbarians, and dead out-of-supply units in tutorial triggers', () => {
    const bus = new EventBus();
    const advisor = new AdvisorSystem(bus, () => {});
    const state = stateWithCity();
    owned(state, 'tutorial').active = true;
    owned(state, 'tutorial').completedSteps = ['welcome', 'found_city', 'explore', 'research_tech', 'build_unit', 'complete'];
    owned(state.civilizations, 'player').visibility = { tiles: { '2,0': 'visible' } };
    state.units = {
      'dead-worker': {
        id: 'dead-worker', type: 'worker', owner: 'player', position: { q: 1, r: 0 },
        movementPointsLeft: 2, health: 0, experience: 0, hasMoved: false, hasActed: false, isResting: false,
      } as Unit,
      'dead-barb': {
        id: 'dead-barb', type: 'warrior', owner: 'barbarian', position: { q: 2, r: 0 },
        movementPointsLeft: 2, health: 0, experience: 0, hasMoved: false, hasActed: false, isResting: false,
      } as Unit,
      'dead-warrior': {
        id: 'dead-warrior', type: 'warrior', owner: 'player', position: { q: 3, r: 0 },
        movementPointsLeft: 2, health: Number.NaN, experience: 0, hasMoved: false, hasActed: false, isResting: false,
        landSupply: { state: 'severe', hostileUnsupportedTurns: 5, suppliedTurnsSinceRecovery: 0 },
      } as Unit,
    };
    const steps: string[] = [];
    bus.on('tutorial:step', event => steps.push(event.step));

    advisor.check(state);
    expect(steps).toEqual([]);
  });
});
