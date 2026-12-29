import { workingStateOf } from '@/core/working-state';
import { draftOf } from '@/kernel/immutability';
import { fixtureValue } from '../../helpers/fixture-value';
import { describe, it, expect } from 'vitest';
import type { GameState, LegendaryWonderProject } from '@/core/types';
import {
  initializeLegendaryWonderProjectsForAllCities,
  initializeLegendaryWonderProjectsForCity,
} from '@/domain/wonders/project-seeding.commands';
import { getEligibleLegendaryWonders, getReachableLegendaryWonderProjects } from '@/domain/wonders/buildable-wonders.rules';
import { getLegendaryWonderEligibility } from '@/domain/wonders/eligibility.queries';
import { getLegendaryWonderCityYieldBonus, getLegendaryWonderCivYieldBonus } from '@/domain/wonders/wonder-yields.queries';
import { getLegendaryWonderProjectDefinition } from '@/domain/wonders/project-table.queries';
import { getResearchCountProgress } from '@/domain/wonders/research-count.queries';
import {
  loseLegendaryWonderRace,
  scrapLegendaryWonderConstruction,
  startLegendaryWonderBuild,
  unlockLegendaryWonderProject,
} from '@/domain/wonders/construction.commands';
import { reconcileLegendaryWonderAvailability } from '@/domain/wonders/availability.turn';
import { tickLegendaryWonderProjects } from '@/domain/wonders/wonder-race.turn';
import { EventBus, published } from '@/kernel/event-bus';
import { createEspionageCivState, processEspionageTurn } from '@/systems/espionage-system';
import { getLegendaryWonderIntelForViewer, sanitizeLegendaryWonderIntel } from '@/domain/wonders/wonder-intel.queries';
import { recordLegendaryWonderIntel } from '@/domain/wonders/wonder-intel.commands';
import { makeLegendaryWonderFixture } from '../../systems/helpers/legendary-wonder-fixture';
import { getLegendaryWonderDefinition } from '@/domain/production/legendary-wonders.queries';
import { startResearch } from '@/domain/research/research.commands';
import { owned } from '../../helpers/owned-state';

describe('legendary-wonder-system', () => {
  it('requires Open Intelligence Commons safety institutes in two distinct cities', () => {
    const state = makeLegendaryWonderFixture({
      completedTechs: ['algorithmic-accountability', 'machine-ethics'],
    });
    const secondCity = {
      ...fixtureValue(state.cities['city-river']),
      id: 'city-commons-second',
      name: 'Second Commons City',
      position: { q: 3, r: 2 },
      buildings: [],
    };
    state.cities[secondCity.id] = secondCity;
    owned(state.civilizations, 'player').cities.push(secondCity.id);
    owned(state.cities, 'city-river').buildings = ['ai_safety_institute'];
    const definition = getLegendaryWonderDefinition('open-intelligence-commons')!;
    state.legendaryWonderProjects!['open-intelligence-commons:player:city-river'] = {
      wonderId: definition.id,
      ownerId: 'player',
      cityId: 'city-river',
      phase: 'questing',
      investedProduction: 0,
      transferableProduction: 0,
      questSteps: definition.questSteps.map(step => ({
        id: step.id,
        description: step.description ?? '',
        completed: false,
      })),
    };

    const oneInstitute = published(new EventBus(), tickLegendaryWonderProjects(state));
    expect(fixtureValue(oneInstitute.legendaryWonderProjects!['open-intelligence-commons:player:city-river'])
      .questSteps.find(step => step.id === 'safety-institutes')?.completed).toBe(false);

    owned(oneInstitute.cities, secondCity.id).buildings = ['ai_safety_institute'];
    const twoInstitutes = published(new EventBus(), tickLegendaryWonderProjects(oneInstitute));
    expect(fixtureValue(twoInstitutes.legendaryWonderProjects!['open-intelligence-commons:player:city-river'])
      .questSteps.find(step => step.id === 'safety-institutes')?.completed).toBe(true);
  });

  it('notifies the owner when resource loss scraps active wonder construction', () => {
    const state = makeLegendaryWonderFixture({ oracleStepsCompleted: 2, resources: ['stone'] });
    const bus = new EventBus();
    const lostEvents: Array<{ civId: string; cityId: string; wonderId: string; goldRefund: number; transferableProduction: number }> = [];
    bus.on('wonder:legendary-lost', event => lostEvents.push(event));
    owned(state.legendaryWonderProjects, 'oracle-of-delphi').phase = 'building';
    owned(state.cities, 'city-river').productionQueue = ['legendary:oracle-of-delphi', 'granary'];
    owned(state.cities, 'city-river').productionProgress = 9;
    owned(state, 'map').tiles['2,3']!.resource = null;

    const result = published(bus, reconcileLegendaryWonderAvailability(state));

    expect(fixtureValue(result.cities['city-river']).productionQueue).toEqual(['granary']);
    expect(lostEvents).toContainEqual({
      civId: 'player', cityId: 'city-river', wonderId: 'oracle-of-delphi', goldRefund: 4, transferableProduction: 0,
    });
  });

  it('does not emit player-facing availability notices for AI civilizations', () => {
    const state = makeLegendaryWonderFixture({ oracleStepsCompleted: 2, resources: ['stone'] });
    state.legendaryWonderAvailability = {
      'rival:oracle-of-delphi': { status: 'buildable' },
    };
    const bus = new EventBus();
    const recipients: string[] = [];
    bus.on('wonder:legendary-availability', event => recipients.push(event.recipientCivId));

    published(bus, reconcileLegendaryWonderAvailability(state));

    expect(recipients).not.toContain('rival');
  });

  it('scraps invalid construction with a half-production gold refund and preserves the queue tail', () => {
    const state = makeLegendaryWonderFixture({ oracleStepsCompleted: 2, resources: ['stone'] });
    owned(state.legendaryWonderProjects, 'oracle-of-delphi').phase = 'building';
    owned(state.cities, 'city-river').productionQueue = ['legendary:oracle-of-delphi', 'granary'];
    owned(state.cities, 'city-river').productionProgress = 9;

    const result = scrapLegendaryWonderConstruction(state, 'oracle-of-delphi', 'required-resource-lost');

    expect(fixtureValue(result.civilizations.player).gold).toBe(fixtureValue(state.civilizations.player).gold + 4);
    expect(fixtureValue(result.cities['city-river']).productionQueue).toEqual(['granary']);
    expect(fixtureValue(result.cities['city-river']).productionProgress).toBe(0);
    expect(result.legendaryWonderProjects!['oracle-of-delphi']).toMatchObject({
      phase: 'ready_to_build', investedProduction: 0, transferableProduction: 0,
    });
  });

  it('separates civilization resource access from host-city geography in detailed eligibility', () => {
    const state = makeLegendaryWonderFixture({ completedTechs: ['fishing', 'sacred-sites', 'bronze-working'] });
    const definition = {
      ...getLegendaryWonderDefinition('tidemother-colossus')!,
      requiredResources: ['iron'],
      questSteps: [],
    };
    // A real city-center source, not the retired purchased-access list (#1516 MR19).
    const center = fixtureValue(state.cities['city-river']).position;
    owned(state, 'map').tiles[`${center.q},${center.r}`] = {
      ...draftOf(fixtureValue(state.map.tiles[`${center.q},${center.r}`])),
      resource: 'iron',
    };

    const inland = getLegendaryWonderEligibility(state, 'player', 'city-river', definition);
    expect(inland.buildable).toBe(false);
    expect(inland.blockers).toContainEqual({ kind: 'city-requirement', requirement: 'coastal' });
    expect(inland.blockers).not.toContainEqual(expect.objectContaining({ kind: 'resource', resource: 'iron' }));

    owned(state.cities, 'city-river').ownedTiles.push({ q: 2, r: 1 });
    owned(state, 'map').tiles['2,1'] = {
      ...draftOf(fixtureValue(state.map.tiles['2,2'])), coord: { q: 2, r: 1 }, terrain: 'coast',
    };
    expect(getLegendaryWonderEligibility(state, 'player', 'city-river', definition).buildable).toBe(true);
  });

  it('preserves started rival wonder intel after the live project is no longer building', () => {
    const state = makeLegendaryWonderFixture();
    state.legendaryWonderIntel = {
      player: [
        {
          kind: 'started',
          eventId: 'started:grand-canal:rival:rival-city:41',
          projectKey: 'grand-canal:rival:rival-city',
          wonderId: 'grand-canal',
          civId: 'rival',
          civName: 'Rival',
          cityId: 'rival-city',
          cityName: 'Rival Harbor',
          revealedTurn: 41,
        },
      ],
    };
    state.legendaryWonderProjects = {};

    const sanitized = sanitizeLegendaryWonderIntel(state);

    expect(sanitized.player).toHaveLength(1);
    expect(fixtureValue(sanitized.player)[0]).toMatchObject({
      kind: 'started',
      eventId: 'started:grand-canal:rival:rival-city:41',
      cityName: 'Rival Harbor',
    });
  });

  it('normalizes legacy started rival wonder intel without requiring a live project', () => {
    const state = makeLegendaryWonderFixture();
    state.legendaryWonderIntel = {
      player: [
        {
          projectKey: 'grand-canal:rival:rival-city',
          wonderId: 'grand-canal',
          civId: 'rival',
          civName: 'Rival',
          cityId: 'rival-city',
          cityName: 'Rival Harbor',
          revealedTurn: 41,
          intelLevel: 'started',
        },
      ],
    };
    state.legendaryWonderProjects = {};

    const [entry] = getLegendaryWonderIntelForViewer(state, 'player');

    expect(entry).toMatchObject({
      kind: 'started',
      eventId: 'started:grand-canal:rival:rival-city:41',
      cityName: 'Rival Harbor',
    });
  });

  it('dedupes exact intel events without removing distinct started and completed events', () => {
    const state = makeLegendaryWonderFixture();
    const first = recordLegendaryWonderIntel(state, 'player', {
      kind: 'started',
      eventId: 'started:grand-canal:rival:rival-city:41',
      projectKey: 'grand-canal:rival:rival-city',
      wonderId: 'grand-canal',
      civId: 'rival',
      civName: 'Rival',
      cityId: 'rival-city',
      cityName: 'Rival Harbor',
      revealedTurn: 41,
    });
    const second = recordLegendaryWonderIntel({ ...state, legendaryWonderIntel: first }, 'player', {
      kind: 'started',
      eventId: 'started:grand-canal:rival:rival-city:41',
      projectKey: 'grand-canal:rival:rival-city',
      wonderId: 'grand-canal',
      civId: 'rival',
      civName: 'Rival',
      cityId: 'rival-city',
      cityName: 'Rival Harbor',
      revealedTurn: 41,
    });
    const third = recordLegendaryWonderIntel({ ...state, legendaryWonderIntel: second }, 'player', {
      kind: 'completed',
      eventId: 'completed:grand-canal:rival:58',
      wonderId: 'grand-canal',
      civId: 'rival',
      civName: 'Rival',
      completionTurn: 58,
      learnedTurn: 58,
    });

    expect(third.player).toHaveLength(2);
    expect(fixtureValue(third.player).map(entry => entry.kind)).toEqual(['started', 'completed']);
  });

  it('seeds the full approved legendary wonder roster for a newly founded city', () => {
    const state = makeLegendaryWonderFixture();
    state.legendaryWonderProjects = undefined;

    const result = initializeLegendaryWonderProjectsForCity(state, 'player', 'city-river');

    expect(Object.values(result.legendaryWonderProjects ?? {}).filter(project => project.cityId === 'city-river')).toHaveLength(41);
  });

  it('allows multiple civilizations to pursue the same legendary wonder in different cities', () => {
    const state = makeLegendaryWonderFixture();
    state.legendaryWonderProjects = undefined;

    const withPlayerProjects = initializeLegendaryWonderProjectsForCity(state, 'player', 'city-river');
    const withRivalProjects = initializeLegendaryWonderProjectsForCity(withPlayerProjects, 'rival', 'city-rival');
    const grandCanalProjects = Object.values(withRivalProjects.legendaryWonderProjects ?? {}).filter(project => project.wonderId === 'grand-canal');

    expect(grandCanalProjects).toHaveLength(2);
    expect(new Set(grandCanalProjects.map(project => project.cityId))).toEqual(new Set(['city-river', 'city-rival']));
  });

  it('does not seed a legendary wonder that has already been completed globally', () => {
    const state = makeLegendaryWonderFixture();
    state.legendaryWonderProjects = undefined;
    state.completedLegendaryWonders = {
      'oracle-of-delphi': {
        ownerId: 'player',
        cityId: 'city-river',
        turnCompleted: 32,
      },
    };

    const result = initializeLegendaryWonderProjectsForCity(state, 'rival', 'city-rival');

    expect(Object.values(result.legendaryWonderProjects ?? {}).some(project =>
      project.cityId === 'city-rival' && project.wonderId === 'oracle-of-delphi',
    )).toBe(false);
  });

  it('sanitizes stale projects for wonders that were already completed globally', () => {
    const state = makeLegendaryWonderFixture({ oracleStepsCompleted: 2 });
    state.completedLegendaryWonders = {
      'oracle-of-delphi': {
        ownerId: 'player',
        cityId: 'city-river',
        turnCompleted: 32,
      },
    };
    state.cities['late-city'] = {
      ...fixtureValue(state.cities['city-river']),
      id: 'late-city',
      name: 'Late City',
      owner: 'player',
    };
    owned(state.civilizations, 'player').cities.push('late-city');
    state.legendaryWonderProjects!['oracle-of-delphi:player:late-city'] = {
      wonderId: 'oracle-of-delphi',
      ownerId: 'player',
      cityId: 'late-city',
      phase: 'ready_to_build',
      investedProduction: 0,
      transferableProduction: 0,
      questSteps: [],
    };

    const started = startLegendaryWonderBuild(state, 'player', 'late-city', 'oracle-of-delphi').state;
    const ticked = published(new EventBus(), tickLegendaryWonderProjects(started));

    expect(Object.values(ticked.legendaryWonderProjects ?? {}).some(project =>
      project.cityId === 'late-city' && project.wonderId === 'oracle-of-delphi',
    )).toBe(false);
    expect(ticked.completedLegendaryWonders?.['oracle-of-delphi']).toEqual({
      ownerId: 'player',
      cityId: 'city-river',
      turnCompleted: 32,
    });
  });

  it('requires all eligibility constraints, not only one of them', () => {
    const state = makeLegendaryWonderFixture({ completedTechs: ['philosophy'], resources: [] });

    const eligible = getEligibleLegendaryWonders(state, 'player', 'city-river');

    expect(eligible).not.toContain('oracle-of-delphi');
  });

  it('returns a wonder as eligible only when every tech, resource, and city requirement is satisfied', () => {
    const state = makeLegendaryWonderFixture({
      completedTechs: ['philosophy', 'sacred-sites'],
      resources: ['stone'],
    });

    const eligible = getEligibleLegendaryWonders(state, 'player', 'city-river');

    expect(eligible).toContain('oracle-of-delphi');
  });

  it('excludes river-gated wonders for cities that do not meet the river requirement', () => {
    const state = makeLegendaryWonderFixture({
      completedTechs: ['city-planning', 'printing'],
      resources: ['stone'],
      hasRiver: false,
    });

    const eligible = getEligibleLegendaryWonders(state, 'player', 'city-river');

    expect(eligible).not.toContain('grand-canal');
  });

  it('keeps manhattan project locked until nuclear-weapons and nuclear-physics are researched', () => {
    const state = makeLegendaryWonderFixture({
      completedTechs: [],
      resources: ['iron'],
    });

    let eligible = getEligibleLegendaryWonders(state, 'player', 'city-river');
    expect(eligible).not.toContain('manhattan-project');

    owned(owned(state.civilizations, 'player'), 'techState').completed.push('nuclear-weapons');
    eligible = getEligibleLegendaryWonders(state, 'player', 'city-river');
    expect(eligible).not.toContain('manhattan-project');

    owned(owned(state.civilizations, 'player'), 'techState').completed.push('nuclear-physics');
    eligible = getEligibleLegendaryWonders(state, 'player', 'city-river');

    expect(eligible).toContain('manhattan-project');
  });

  it('keeps internet locked until both arpanet and satellite-television are researched', () => {
    const state = makeLegendaryWonderFixture({
      completedTechs: [],
      resources: [],
    });

    let eligible = getEligibleLegendaryWonders(state, 'player', 'city-river');
    expect(eligible).not.toContain('internet');

    owned(owned(state.civilizations, 'player'), 'techState').completed.push('arpanet');
    eligible = getEligibleLegendaryWonders(state, 'player', 'city-river');
    expect(eligible).not.toContain('internet');

    owned(owned(state.civilizations, 'player'), 'techState').completed.push('satellite-television');
    eligible = getEligibleLegendaryWonders(state, 'player', 'city-river');

    expect(eligible).toContain('internet');
  });

  it('oracle-of-delphi is buildable by an era-3 civ (philosophy + sacred-sites, both era <= 3)', () => {
    const state = makeLegendaryWonderFixture({
      completedTechs: ['philosophy', 'sacred-sites'],
      resources: ['stone'],
    });
    state.era = 3;

    const eligible = getEligibleLegendaryWonders(state, 'player', 'city-river');

    expect(eligible).toContain('oracle-of-delphi');
  });

  it('standing-stones is buildable by an era-1 civ with animism + mud-brick + stone (MR11)', () => {
    const state = makeLegendaryWonderFixture({
      completedTechs: ['animism', 'mud-brick'],
      resources: ['stone'],
    });
    state.era = 1;

    const eligible = getEligibleLegendaryWonders(state, 'player', 'city-river');

    expect(eligible).toContain('standing-stones');
  });

  it('does not make standing-stones eligible without stone even with both techs (MR11)', () => {
    const state = makeLegendaryWonderFixture({
      completedTechs: ['animism', 'mud-brick'],
      resources: [],
    });
    state.era = 1;

    const eligible = getEligibleLegendaryWonders(state, 'player', 'city-river');

    expect(eligible).not.toContain('standing-stones');
  });

  it('great-pyramid is buildable by an era-2 civ with masonry + burial-rites + stone (MR11)', () => {
    const state = makeLegendaryWonderFixture({
      completedTechs: ['masonry', 'burial-rites'],
      resources: ['stone'],
    });
    state.era = 2;

    const eligible = getEligibleLegendaryWonders(state, 'player', 'city-river');

    expect(eligible).toContain('great-pyramid');
  });

  it('does not make great-pyramid eligible without stone even with both techs (MR11)', () => {
    const state = makeLegendaryWonderFixture({
      completedTechs: ['masonry', 'burial-rites'],
      resources: [],
    });
    state.era = 2;

    const eligible = getEligibleLegendaryWonders(state, 'player', 'city-river');

    expect(eligible).not.toContain('great-pyramid');
  });

  it('tidemother-colossus is buildable by an era-2 civ with fishing + sacred-sites in a coastal city (MR11)', () => {
    const state = makeLegendaryWonderFixture({
      completedTechs: ['fishing', 'sacred-sites'],
      resources: [],
    });
    state.era = 2;
    owned(state, 'map').tiles['2,3'] = { ...draftOf(fixtureValue(state.map.tiles['2,3'])), terrain: 'coast' };

    const eligible = getEligibleLegendaryWonders(state, 'player', 'city-river');

    expect(eligible).toContain('tidemother-colossus');
  });

  it('does not make tidemother-colossus eligible for a non-coastal city even with both techs (MR11)', () => {
    const state = makeLegendaryWonderFixture({
      completedTechs: ['fishing', 'sacred-sites'],
      resources: [],
    });
    state.era = 2;

    const eligible = getEligibleLegendaryWonders(state, 'player', 'city-river');

    expect(eligible).not.toContain('tidemother-colossus');
  });

  it('completes standing-stones "raise the circle" using only shrine + workshop, both era-1-available (MR11)', () => {
    const state = makeLegendaryWonderFixture({
      completedTechs: ['animism', 'mud-brick'],
      resources: ['stone'],
    });
    state.era = 1;
    owned(state.cities, 'city-river').buildings = ['shrine', 'workshop'];
    state.legendaryWonderProjects = state.legendaryWonderProjects ?? {};
    state.legendaryWonderProjects['standing-stones'] = {
      wonderId: 'standing-stones',
      ownerId: 'player',
      cityId: 'city-river',
      phase: 'questing',
      investedProduction: 0,
      transferableProduction: 0,
      questSteps: [
        { id: 'first-light', description: 'Discover a natural wonder or tribal village.', completed: true },
        { id: 'raise-the-circle', description: 'Develop this city with at least 2 completed buildings.', completed: false },
      ],
    };

    const result = published(new EventBus(), tickLegendaryWonderProjects(state));
    const standingStones = result.legendaryWonderProjects?.['standing-stones'];

    expect(standingStones?.questSteps.find(step => step.id === 'raise-the-circle')?.completed).toBe(true);
  });

  it('keeps storm-signal-spire locked until both radio-broadcast and wireless-telegraph are researched', () => {
    const state = makeLegendaryWonderFixture({
      completedTechs: [],
      resources: [],
    });
    // storm-signal-spire also requires a coastal city.
    owned(state.cities, 'city-river').ownedTiles.push({ q: 2, r: 1 });
    owned(state, 'map').tiles['2,1'] = {
      ...draftOf(fixtureValue(state.map.tiles['2,2'])),
      coord: { q: 2, r: 1 },
      terrain: 'coast',
      owner: 'player',
    };

    let eligible = getEligibleLegendaryWonders(state, 'player', 'city-river');
    expect(eligible).not.toContain('storm-signal-spire');

    owned(owned(state.civilizations, 'player'), 'techState').completed.push('radio-broadcast');
    eligible = getEligibleLegendaryWonders(state, 'player', 'city-river');
    expect(eligible).not.toContain('storm-signal-spire');

    owned(owned(state.civilizations, 'player'), 'techState').completed.push('wireless-telegraph');
    eligible = getEligibleLegendaryWonders(state, 'player', 'city-river');

    expect(eligible).toContain('storm-signal-spire');
  });

  it('does not cancel an in-flight (building phase) project when its requiredTechs are re-gated', () => {
    // Regression: MR10 changed requiredTechs for several wonders. Eligibility re-checks
    // must only gate STARTING a new project, never a project already past questing.
    const state = makeLegendaryWonderFixture({ completedTechs: [], resources: [] });
    state.legendaryWonderProjects!['oracle-of-delphi'] = {
      ...fixtureValue(state.legendaryWonderProjects!['oracle-of-delphi']),
      phase: 'building',
      investedProduction: 40,
    };

    const reachable = getReachableLegendaryWonderProjects(state, 'player', 'city-river');
    const stillPresent = Object.values(state.legendaryWonderProjects ?? {}).find(
      p => p.wonderId === 'oracle-of-delphi',
    );

    // getReachableLegendaryWonderProjects only surfaces questing/ready_to_build projects by
    // design, but the underlying project record itself must survive untouched.
    expect(reachable.some(p => p.wonderId === 'oracle-of-delphi')).toBe(false);
    expect(stillPresent?.phase).toBe('building');
    expect(stillPresent?.investedProduction).toBe(40);
  });

  it('unlocks construction only after every quest step is complete', () => {
    const state = makeLegendaryWonderFixture({ oracleStepsCompleted: 2 });

    const project = unlockLegendaryWonderProject(state, 'player', 'oracle-of-delphi');

    expect(project.phase).toBe('ready_to_build');
  });

  it('emits a legendary-ready event when quest completion unlocks construction', () => {
    const state = makeLegendaryWonderFixture({ oracleStepsCompleted: 2 });
    const bus = new EventBus();
    const readyEvents: Array<{ civId: string; cityId: string; wonderId: string }> = [];
    bus.on('wonder:legendary-ready', event => readyEvents.push(event));

    published(bus, tickLegendaryWonderProjects(state));

    expect(readyEvents).toEqual([
      { civId: 'player', cityId: 'city-river', wonderId: 'oracle-of-delphi' },
    ]);
  });

  it('returns a completed race in order: the winner first, then each rival that lost (#2358)', () => {
    const state = makeLegendaryWonderFixture({
      completedTechs: ['philosophy', 'sacred-sites', 'city-planning', 'printing'],
      resources: ['stone'],
      oracleStepsCompleted: 2,
    });
    const own = owned(state.legendaryWonderProjects, 'oracle-of-delphi');
    own.phase = 'building';
    state.legendaryWonderProjects = {
      ...state.legendaryWonderProjects,
      'oracle-of-delphi:rival:city-rival': { ...own, ownerId: 'rival', cityId: 'city-rival', investedProduction: 30 },
    };
    owned(state.cities, 'city-river').productionQueue = ['legendary:oracle-of-delphi'];
    owned(state.cities, 'city-river').productionProgress = 120;
    owned(state.cities, 'city-rival').productionQueue = ['legendary:oracle-of-delphi'];
    owned(state.cities, 'city-rival').productionProgress = 30;

    const { events } = tickLegendaryWonderProjects(state);

    expect(events).toEqual([
      { type: 'wonder:legendary-completed', data: { civId: 'player', cityId: 'city-river', wonderId: 'oracle-of-delphi', turnCompleted: state.turn } },
      { type: 'wonder:legendary-lost', data: { civId: 'rival', cityId: 'city-rival', wonderId: 'oracle-of-delphi', goldRefund: 15, transferableProduction: 0 } },
    ]);
  });

  it('emits the completion turn in legendary completion events', () => {
    const state = makeLegendaryWonderFixture({
      completedTechs: ['philosophy', 'sacred-sites', 'city-planning', 'printing'],
      resources: ['stone'],
      oracleStepsCompleted: 2,
    });
    state.turn = 41;
    owned(state.legendaryWonderProjects, 'oracle-of-delphi').phase = 'building';
    owned(state.cities, 'city-river').productionQueue = ['legendary:oracle-of-delphi'];
    owned(state.cities, 'city-river').productionProgress = 120;
    const events: Array<{ civId: string; cityId: string; wonderId: string; turnCompleted: number }> = [];
    const bus = new EventBus();
    bus.on('wonder:legendary-completed', event => events.push(event));

    published(bus, tickLegendaryWonderProjects(state));

    expect(events).toEqual([
      { civId: 'player', cityId: 'city-river', wonderId: 'oracle-of-delphi', turnCompleted: 41 },
    ]);
  });

  it('pays an idle-research instantResearch reward as gold instead of parking it in progress nothing can spend', () => {
    const state = makeLegendaryWonderFixture({
      completedTechs: ['philosophy', 'sacred-sites', 'city-planning', 'printing'],
      resources: ['stone'],
      oracleStepsCompleted: 2,
    });
    owned(state.legendaryWonderProjects, 'oracle-of-delphi').phase = 'building';
    owned(state.cities, 'city-river').productionQueue = ['legendary:oracle-of-delphi'];
    owned(state.cities, 'city-river').productionProgress = 120;
    // Fixture prerequisite: the completing civ has no active research project.
    expect(fixtureValue(state.civilizations.player).techState.currentResearch).toBeNull();
    const goldBefore = fixtureValue(state.civilizations.player).gold;

    const result = published(new EventBus(), tickLegendaryWonderProjects(state));

    // The Oracle's +60 instant research has no project to speed up, so it pays its
    // weight in gold — the same fallback a natural-wonder discovery uses — instead of
    // banking progress that startResearch later wipes.
    expect(fixtureValue(result.civilizations.player).gold).toBe(goldBefore + 60);
    expect(fixtureValue(result.civilizations.player).techState.researchProgress).toBe(0);
  });

  it('records completed rival wonder intel for human viewers who know the completing rival', () => {
    const state = makeLegendaryWonderFixture();
    state.turn = 58;
    owned(state.civilizations, 'player').knownCivilizations = ['rival'];
    owned(state.civilizations, 'rival').knownCivilizations = ['player'];
    state.cities['city-rival'] = {
      ...fixtureValue(state.cities['city-rival']),
      name: 'Rival Harbor',
      productionQueue: ['legendary:oracle-of-delphi'],
      productionProgress: 999,
    };
    state.legendaryWonderProjects = {
      'oracle-of-delphi:rival:city-rival': {
        wonderId: 'oracle-of-delphi',
        ownerId: 'rival',
        cityId: 'city-rival',
        phase: 'building',
        investedProduction: 0,
        transferableProduction: 0,
        questSteps: [],
      },
    };

    const result = published(new EventBus(), tickLegendaryWonderProjects(state));

    expect(result.legendaryWonderIntel?.player).toContainEqual({
      kind: 'completed',
      eventId: 'completed:oracle-of-delphi:rival:58',
      wonderId: 'oracle-of-delphi',
      civId: 'rival',
      civName: 'Rival',
      completionTurn: 58,
      learnedTurn: 58,
    });
  });

  it('does not record completed rival wonder intel for human viewers who do not know the completing rival', () => {
    const state = makeLegendaryWonderFixture();
    state.turn = 58;
    owned(state.civilizations, 'player').knownCivilizations = [];
    owned(state.civilizations, 'rival').knownCivilizations = [];
    state.cities['city-rival'] = {
      ...fixtureValue(state.cities['city-rival']),
      name: 'Rival Harbor',
      productionQueue: ['legendary:oracle-of-delphi'],
      productionProgress: 999,
    };
    state.legendaryWonderProjects = {
      'oracle-of-delphi:rival:city-rival': {
        wonderId: 'oracle-of-delphi',
        ownerId: 'rival',
        cityId: 'city-rival',
        phase: 'building',
        investedProduction: 0,
        transferableProduction: 0,
        questSteps: [],
      },
    };

    const result = published(new EventBus(), tickLegendaryWonderProjects(state));

    expect(result.legendaryWonderIntel?.player).toBeUndefined();
  });

  it('records separate completed rival wonder intel for each known human hot-seat viewer', () => {
    const state = makeLegendaryWonderFixture();
    state.turn = 58;
    owned(state.civilizations, 'player').knownCivilizations = ['rival'];
    state.civilizations['player-2'] = {
      ...fixtureValue(state.civilizations.player),
      id: 'player-2',
      name: 'Second Player',
      isHuman: true,
      cities: [],
      units: [],
      knownCivilizations: ['rival'],
    };
    owned(state.civilizations, 'rival').knownCivilizations = ['player', 'player-2'];
    state.cities['city-rival'] = {
      ...fixtureValue(state.cities['city-rival']),
      name: 'Rival Harbor',
      productionQueue: ['legendary:oracle-of-delphi'],
      productionProgress: 999,
    };
    state.legendaryWonderProjects = {
      'oracle-of-delphi:rival:city-rival': {
        wonderId: 'oracle-of-delphi',
        ownerId: 'rival',
        cityId: 'city-rival',
        phase: 'building',
        investedProduction: 0,
        transferableProduction: 0,
        questSteps: [],
      },
    };

    const result = published(new EventBus(), tickLegendaryWonderProjects(state));

    expect(result.legendaryWonderIntel?.player).toContainEqual(expect.objectContaining({
      kind: 'completed',
      eventId: 'completed:oracle-of-delphi:rival:58',
    }));
    expect(result.legendaryWonderIntel?.['player-2']).toContainEqual(expect.objectContaining({
      kind: 'completed',
      eventId: 'completed:oracle-of-delphi:rival:58',
    }));
  });

  it('does not record completed wonder intel as rival intel for the completing human civ', () => {
    const state = makeLegendaryWonderFixture();
    state.turn = 58;
    owned(state.civilizations, 'player').knownCivilizations = ['rival'];
    owned(state.legendaryWonderProjects, 'oracle-of-delphi').phase = 'building';
    owned(state.cities, 'city-river').productionQueue = ['legendary:oracle-of-delphi'];
    owned(state.cities, 'city-river').productionProgress = 999;

    const result = published(new EventBus(), tickLegendaryWonderProjects(state));

    expect(result.completedLegendaryWonders?.['oracle-of-delphi']?.ownerId).toBe('player');
    expect(result.legendaryWonderIntel?.player).toBeUndefined();
  });

  it('moves a ready project into the building phase when construction starts', () => {
    const state = makeLegendaryWonderFixture({ oracleStepsCompleted: 2, resources: ['stone'] });
    owned(state.legendaryWonderProjects, 'oracle-of-delphi').phase = 'ready_to_build';

    const result = startLegendaryWonderBuild(state, 'player', 'city-river', 'oracle-of-delphi').state;

    expect(fixtureValue(result.legendaryWonderProjects!['oracle-of-delphi']).phase).toBe('building');
  });

  it('does not start a stale ready project when current resources no longer satisfy eligibility', () => {
    const state = makeLegendaryWonderFixture({
      completedTechs: ['philosophy', 'sacred-sites'],
      resources: [],
      oracleStepsCompleted: 2,
    });
    owned(state.legendaryWonderProjects, 'oracle-of-delphi').phase = 'ready_to_build';

    const result = startLegendaryWonderBuild(state, 'player', 'city-river', 'oracle-of-delphi').state;

    expect(fixtureValue(result.legendaryWonderProjects!['oracle-of-delphi']).phase).toBe('ready_to_build');
    expect(fixtureValue(result.cities['city-river']).productionQueue).toEqual([]);
  });

  it('does not allow the same civilization to start the same wonder in two cities', () => {
    const state = makeLegendaryWonderFixture({ oracleStepsCompleted: 2, resources: ['stone'] });
    state.cities['city-second'] = {
      ...fixtureValue(state.cities['city-river']),
      id: 'city-second',
      name: 'Second City',
      owner: 'player',
      position: { q: 3, r: 2 },
      ownedTiles: [{ q: 3, r: 2 }],
    };
    owned(state, 'map').tiles['3,2'] = {
      ...draftOf(fixtureValue(state.map.tiles['2,2'])),
      coord: { q: 3, r: 2 },
      owner: 'player',
    };
    owned(state.civilizations, 'player').cities.push('city-second');

    const seededState = workingStateOf(initializeLegendaryWonderProjectsForCity(state, 'player', 'city-second'));
    const riverProject = Object.entries(seededState.legendaryWonderProjects ?? {}).find(([, project]) =>
      project.ownerId === 'player' && project.cityId === 'city-river' && project.wonderId === 'oracle-of-delphi',
    );
    const secondProject = Object.entries(seededState.legendaryWonderProjects ?? {}).find(([, project]) =>
      project.ownerId === 'player' && project.cityId === 'city-second' && project.wonderId === 'oracle-of-delphi',
    );

    if (!riverProject || !secondProject) {
      throw new Error('expected player oracle projects in both cities');
    }

    seededState.legendaryWonderProjects![riverProject[0]] = {
      ...riverProject[1],
      phase: 'ready_to_build',
      questSteps: riverProject[1].questSteps.map(step => ({ ...step, completed: true })),
    };
    seededState.legendaryWonderProjects![secondProject[0]] = {
      ...secondProject[1],
      phase: 'ready_to_build',
      questSteps: secondProject[1].questSteps.map(step => ({ ...step, completed: true })),
    };

    const firstStart = startLegendaryWonderBuild(seededState, 'player', 'city-river', 'oracle-of-delphi').state;
    const secondStart = startLegendaryWonderBuild(firstStart, 'player', 'city-second', 'oracle-of-delphi').state;

    const buildingProjects = Object.values(secondStart.legendaryWonderProjects ?? {}).filter(project =>
      project.ownerId === 'player' && project.wonderId === 'oracle-of-delphi' && project.phase === 'building',
    );

    expect(buildingProjects).toHaveLength(1);
    expect(fixtureValue(buildingProjects[0]).cityId).toBe('city-river');
    expect(fixtureValue(firstStart.cities['city-river']).productionQueue).toEqual(['legendary:oracle-of-delphi']);
    expect(fixtureValue(secondStart.cities['city-second']).productionQueue).toEqual([]);
  });

  it('surfaces a build-start event to observers with stationed spies in the target city', () => {
    const state = makeLegendaryWonderFixture({ oracleStepsCompleted: 2, resources: ['stone'] });
    const bus = new EventBus();
    const revealedEvents: Array<{ observerId: string; civId: string; cityId: string; wonderId: string }> = [];
    bus.on('wonder:legendary-race-revealed', event => revealedEvents.push(event));
    owned(state.legendaryWonderProjects, 'oracle-of-delphi').phase = 'ready_to_build';
    state.pendingEvents = {};
    state.espionage = {
      player: { spies: {}, maxSpies: 1, counterIntelligence: {} },
      observer: {
        spies: {
          'spy-1': {
            id: 'spy-1',
            owner: 'observer',
            name: 'Agent Echo',
            unitType: 'spy_scout',
            targetCivId: 'player',
            targetCityId: 'city-river',
            position: { q: 2, r: 2 },
            status: 'stationed',
            experience: 0,
            currentMission: null,
            cooldownTurns: 0,
            promotionAvailable: false,
          },
        },
        maxSpies: 1,
        counterIntelligence: {},
      },
    };
    state.civilizations.observer = {
      id: 'observer',
      name: 'Observer',
      color: '#999',
      isHuman: false,
      civType: 'generic',
      cities: [],
      units: [],
      techState: { completed: [], currentResearch: null, researchProgress: 0, researchQueue: [], trackPriorities: {} as any },
      gold: 0,
      visibility: { tiles: {} },
      score: 0,
      diplomacy: {
        relationships: { player: 0 },
        treaties: [],
        events: [],
        atWarWith: [],
        treacheryScore: 0,
        vassalage: { overlord: null, vassals: [], protectionScore: 100, protectionTimers: [], peakCities: 0, peakMilitary: 0 },
      },
    };

    const result = published(bus, startLegendaryWonderBuild(state, 'player', 'city-river', 'oracle-of-delphi'));

    expect(result.pendingEvents?.observer?.[0]?.message).toMatch(/oracle of delphi/i);
    expect(result.legendaryWonderIntel?.observer).toEqual(expect.arrayContaining([
      expect.objectContaining({
        projectKey: expect.stringContaining('oracle-of-delphi'),
        wonderId: 'oracle-of-delphi',
        civId: 'player',
        cityId: 'city-river',
        intelLevel: 'started',
      }),
      expect.objectContaining({
        kind: 'host-location-known',
        wonderId: 'oracle-of-delphi',
        civId: 'player',
        cityId: 'city-river',
        cityName: fixtureValue(state.cities['city-river']).name,
        coord: fixtureValue(state.cities['city-river']).position,
        learnedTurn: state.turn,
        source: 'spy-location',
      }),
    ]));
    expect(revealedEvents).toEqual([
      { observerId: 'observer', civId: 'player', cityId: 'city-river', wonderId: 'oracle-of-delphi' },
    ]);
  });

  it('does not record host-location intel for the builder or when the host city is missing', () => {
    const state = makeLegendaryWonderFixture({ oracleStepsCompleted: 2, resources: ['stone'] });
    state.turn = 41;
    state.legendaryWonderProjects = {
      'oracle-of-delphi:rival:missing-city': {
        wonderId: 'oracle-of-delphi',
        ownerId: 'rival',
        cityId: 'missing-city',
        phase: 'ready_to_build',
        investedProduction: 0,
        transferableProduction: 0,
        questSteps: [],
      },
    };
    state.espionage = {
      rival: {
        spies: {
          selfSpy: {
            id: 'selfSpy',
            name: 'Self',
            owner: 'rival',
            unitType: 'spy_scout',
            status: 'stationed',
            targetCivId: 'rival',
            targetCityId: 'missing-city',
            position: { q: 0, r: 0 },
            experience: 0,
            currentMission: null,
            cooldownTurns: 0,
            promotionAvailable: false,
          },
        },
        maxSpies: 1,
        counterIntelligence: {},
      },
    };

    const result = startLegendaryWonderBuild(state, 'rival', 'missing-city', 'oracle-of-delphi').state;

    expect(result.legendaryWonderIntel?.rival).toBeUndefined();
  });

  it('preserves every queued city item when a legendary wonder starts, even from a full queue', () => {
    const state = makeLegendaryWonderFixture({ oracleStepsCompleted: 2, resources: ['stone'] });
    owned(state.legendaryWonderProjects, 'oracle-of-delphi').phase = 'ready_to_build';
    owned(state.cities, 'city-river').productionQueue = ['library', 'warrior', 'worker', 'shrine'];

    const result = published(new EventBus(), startLegendaryWonderBuild(state, 'player', 'city-river', 'oracle-of-delphi'));

    expect(fixtureValue(result.cities['city-river']).productionQueue).toEqual([
      'legendary:oracle-of-delphi',
      'library',
      'warrior',
      'worker',
      'shrine',
    ]);
  });

  it('tracks invested production from the active city queue while a legendary wonder is building', () => {
    const state = makeLegendaryWonderFixture({ oracleStepsCompleted: 2 });
    owned(state.legendaryWonderProjects, 'oracle-of-delphi').phase = 'building';
    owned(state.cities, 'city-river').productionQueue = ['legendary:oracle-of-delphi'];
    owned(state.cities, 'city-river').productionProgress = 40;

    const result = published(new EventBus(), tickLegendaryWonderProjects(state));

    expect(fixtureValue(result.legendaryWonderProjects!['oracle-of-delphi']).investedProduction).toBe(40);
  });

  it('resolves the race globally when one civ completes a legendary wonder', () => {
    const state = makeLegendaryWonderFixture({ oracleStepsCompleted: 2, resources: ['stone'] });
    owned(state.legendaryWonderProjects, 'grand-canal').phase = 'building';
    owned(state.legendaryWonderProjects, 'grand-canal').investedProduction = 145;
    owned(state.cities, 'city-river').productionQueue = ['legendary:grand-canal'];
    owned(state.cities, 'city-river').productionProgress = 150;
    owned(state.cities, 'city-rival').productionQueue = ['legendary:grand-canal'];
    owned(state.cities, 'city-rival').productionProgress = 90;
    owned(state.legendaryWonderProjects, 'grand-canal-rival').investedProduction = 90;

    const result = published(new EventBus(), tickLegendaryWonderProjects(state));

    expect(fixtureValue(result.legendaryWonderProjects!['grand-canal']).phase).toBe('completed');
    expect(fixtureValue(result.legendaryWonderProjects!['grand-canal-rival']).phase).toBe('lost_race');
    expect(fixtureValue(result.legendaryWonderProjects!['grand-canal-rival']).transferableProduction).toBe(0);
    expect(fixtureValue(result.cities['city-rival']).productionQueue).toEqual([]);
    expect(fixtureValue(result.cities['city-rival']).productionProgress).toBe(0);
    expect(fixtureValue(result.civilizations.rival).gold).toBe(245);
  });

  it('applies the winning wonder reward when construction completes', () => {
    const state = makeLegendaryWonderFixture({ oracleStepsCompleted: 2, resources: ['stone'] });
    // The Oracle's reward is instant research: measure it on an active project, the
    // channel a player actually receives (with no research it pays gold instead —
    // covered by its own test). bronze-working costs 85, above the 60-point reward,
    // so the grant accumulates as progress instead of completing the tech.
    owned(state.civilizations, 'player').techState = draftOf(startResearch(fixtureValue(state.civilizations.player).techState, 'bronze-working'));
    const progressBefore = fixtureValue(state.civilizations.player).techState.researchProgress;
    owned(state.legendaryWonderProjects, 'oracle-of-delphi').phase = 'building';
    owned(state.cities, 'city-river').productionQueue = ['legendary:oracle-of-delphi'];
    owned(state.cities, 'city-river').productionProgress = 120;

    const result = published(new EventBus(), tickLegendaryWonderProjects(state));

    expect(fixtureValue(result.civilizations.player).techState.researchProgress).toBeGreaterThan(progressBefore);
    expect(result.completedLegendaryWonders?.['oracle-of-delphi']?.ownerId).toBe('player');
  });

  it('does not auto-complete stronghold quests just because no nearby camp exists', () => {
    const state = makeLegendaryWonderFixture({
      completedTechs: ['architecture-arts', 'theology-tech'],
      resources: ['stone'],
    });
    state.legendaryWonderProjects = {
      'sun-spire:player:city-river': {
        wonderId: 'sun-spire',
        ownerId: 'player',
        cityId: 'city-river',
        phase: 'questing',
        investedProduction: 0,
        transferableProduction: 0,
        questSteps: [
          { id: 'complete-sacred-route', description: 'Establish a sacred trade route.', completed: true },
          { id: 'defeat-nearby-stronghold', description: 'Clear a nearby barbarian stronghold.', completed: false },
        ],
      },
    };
    state.barbarianCamps = {};
    state.legendaryWonderHistory = { destroyedStrongholds: [], discoveredSites: [] };

    const result = published(new EventBus(), tickLegendaryWonderProjects(state));

    expect(result.legendaryWonderProjects?.['sun-spire:player:city-river']?.phase).toBe('questing');
    expect(result.legendaryWonderProjects?.['sun-spire:player:city-river']?.questSteps[1]?.completed).toBe(false);
  });

  it('does not let another developed city satisfy grand canal host-city development', () => {
    const state = makeLegendaryWonderFixture({
      completedTechs: ['city-planning', 'printing'],
      resources: ['stone'],
    });

    owned(state.cities, 'city-river').buildings = ['granary'];
    owned(state.cities, 'city-river').population = 7;
    owned(state.cities, 'city-rival').owner = 'player';
    owned(state.cities, 'city-rival').buildings = ['granary', 'market', 'library'];
    owned(state.civilizations, 'player').cities = ['city-river', 'city-rival'];

    const result = published(new EventBus(), tickLegendaryWonderProjects(state));
    const grandCanal = Object.values(result.legendaryWonderProjects ?? {}).find(project =>
      project.ownerId === 'player' && project.cityId === 'city-river' && project.wonderId === 'grand-canal',
    );

    expect(grandCanal?.questSteps.find(step => step.id === 'grow-river-city')?.completed).toBe(false);
  });

  it('still lets empire-wide city-development wonders count multiple qualifying cities anywhere in the empire', () => {
    const state = makeLegendaryWonderFixture({
      completedTechs: ['irrigation', 'masonry'],
    });

    owned(state.cities, 'city-river').buildings = ['granary', 'shrine', 'market'];
    owned(state.cities, 'city-rival').owner = 'player';
    owned(state.cities, 'city-rival').buildings = ['granary', 'library', 'market'];
    owned(state.civilizations, 'player').cities = ['city-river', 'city-rival'];

    const result = published(new EventBus(), tickLegendaryWonderProjects(state));
    const moonwell = Object.values(result.legendaryWonderProjects ?? {}).find(project =>
      project.ownerId === 'player' && project.wonderId === 'moonwell-gardens',
    );

    expect(moonwell?.questSteps.find(step => step.id === 'tend-flourishing-gardens')?.completed).toBe(true);
  });

  it('does not let village discoveries satisfy a natural-wonder-only quest', () => {
    const state = makeLegendaryWonderFixture({ completedTechs: ['irrigation', 'masonry'] });
    state.legendaryWonderHistory = {
      destroyedStrongholds: [],
      discoveredSites: [
        { civId: 'player', siteId: 'village-1', siteType: 'tribal-village', position: { q: 2, r: 0 }, turn: 12 },
        { civId: 'player', siteId: 'village-2', siteType: 'tribal-village', position: { q: 4, r: 0 }, turn: 16 },
      ],
    };

    const result = published(new EventBus(), tickLegendaryWonderProjects(state));
    const moonwell = Object.values(result.legendaryWonderProjects ?? {}).find(project =>
      project.ownerId === 'player' && project.wonderId === 'moonwell-gardens',
    );

    expect(moonwell?.questSteps.find(step => step.id === 'chart-sacred-landscapes')?.completed).toBe(false);
  });

  it('lets remarkable-site wonders count a mix of natural wonders and tribal villages', () => {
    const state = makeLegendaryWonderFixture({ completedTechs: ['astronomy', 'scholarship'] });
    state.legendaryWonderHistory = {
      destroyedStrongholds: [],
      discoveredSites: [
        { civId: 'player', siteId: 'wonder-1', siteType: 'natural-wonder', position: { q: 3, r: 0 }, turn: 8 },
        { civId: 'player', siteId: 'village-1', siteType: 'tribal-village', position: { q: 5, r: 1 }, turn: 11 },
      ],
    };

    const result = published(new EventBus(), tickLegendaryWonderProjects(state));
    const starvault = Object.values(result.legendaryWonderProjects ?? {}).find(project =>
      project.ownerId === 'player' && project.wonderId === 'starvault-observatory',
    );

    expect(starvault?.questSteps.find(step => step.id === 'trace-two-celestial-sites')?.completed).toBe(true);
  });

  it('completes nearby stronghold quests only after the civ destroys a qualifying camp near the host city', () => {
    const state = makeLegendaryWonderFixture();
    state.legendaryWonderProjects = {
      'sun-spire:player:city-river': {
        wonderId: 'sun-spire',
        ownerId: 'player',
        cityId: 'city-river',
        phase: 'questing',
        investedProduction: 0,
        transferableProduction: 0,
        questSteps: [
          { id: 'complete-sacred-route', description: 'Establish a sacred trade route.', completed: true },
          { id: 'defeat-nearby-stronghold', description: 'Clear a nearby barbarian stronghold.', completed: false },
        ],
      },
    };
    state.legendaryWonderHistory = {
      discoveredSites: [],
      destroyedStrongholds: [
        { civId: 'player', campId: 'camp-near', position: { q: 3, r: 2 }, turn: 40 },
      ],
    };

    const result = published(new EventBus(), tickLegendaryWonderProjects(state));

    expect(result.legendaryWonderProjects?.['sun-spire:player:city-river']?.questSteps[1]?.completed).toBe(true);
  });

  it('does not treat a distant stronghold kill as satisfying a nearby-stronghold step', () => {
    const state = makeLegendaryWonderFixture();
    state.legendaryWonderProjects = {
      'sun-spire:player:city-river': {
        wonderId: 'sun-spire',
        ownerId: 'player',
        cityId: 'city-river',
        phase: 'questing',
        investedProduction: 0,
        transferableProduction: 0,
        questSteps: [
          { id: 'complete-sacred-route', description: 'Establish a sacred trade route.', completed: true },
          { id: 'defeat-nearby-stronghold', description: 'Clear a nearby barbarian stronghold.', completed: false },
        ],
      },
    };
    state.legendaryWonderHistory = {
      discoveredSites: [],
      destroyedStrongholds: [
        { civId: 'player', campId: 'camp-far', position: { q: 20, r: 20 }, turn: 40 },
      ],
    };

    const result = published(new EventBus(), tickLegendaryWonderProjects(state));

    expect(result.legendaryWonderProjects?.['sun-spire:player:city-river']?.questSteps[1]?.completed).toBe(false);
  });

  it('requires targetCount strongholds to be destroyed before completing that step', () => {
    const state = makeLegendaryWonderFixture();
    state.legendaryWonderProjects = {
      'iron-arsenal:player:city-river': {
        wonderId: 'iron-arsenal',
        ownerId: 'player',
        cityId: 'city-river',
        phase: 'questing',
        investedProduction: 0,
        transferableProduction: 0,
        questSteps: [
          { id: 'military-techs', description: 'Complete 4 military technologies.', completed: true },
          { id: 'strongholds', description: 'Defeat 2 enemy strongholds or fortified cities.', completed: false },
        ],
      },
    };
    state.legendaryWonderHistory = {
      discoveredSites: [],
      destroyedStrongholds: [
        { civId: 'player', campId: 'camp-a', position: { q: 1, r: 0 }, turn: 30 },
      ],
    };

    const onlyOne = published(new EventBus(), tickLegendaryWonderProjects(state));
    expect(onlyOne.legendaryWonderProjects?.['iron-arsenal:player:city-river']?.questSteps[1]?.completed).toBe(false);

    owned(state, 'legendaryWonderHistory').destroyedStrongholds.push(
      { civId: 'player', campId: 'camp-b', position: { q: 2, r: 0 }, turn: 35 },
    );

    const bothDone = published(new EventBus(), tickLegendaryWonderProjects(state));
    expect(bothDone.legendaryWonderProjects?.['iron-arsenal:player:city-river']?.questSteps[1]?.completed).toBe(true);
  });

  it('preserves existing city production when starting a wonder build', () => {
    const state = makeLegendaryWonderFixture({ oracleStepsCompleted: 2, resources: ['stone'] });
    owned(state.legendaryWonderProjects, 'oracle-of-delphi').phase = 'ready_to_build';
    owned(state.cities, 'city-river').productionQueue = ['library', 'warrior'];
    owned(state.cities, 'city-river').productionProgress = 35;

    const result = startLegendaryWonderBuild(state, 'player', 'city-river', 'oracle-of-delphi').state;

    expect(fixtureValue(result.legendaryWonderProjects!['oracle-of-delphi']).phase).toBe('building');
    expect(fixtureValue(result.legendaryWonderProjects!['oracle-of-delphi']).investedProduction).toBe(35);
    expect(fixtureValue(result.legendaryWonderProjects!['oracle-of-delphi']).transferableProduction).toBe(0);
    expect(fixtureValue(result.cities['city-river']).productionQueue).toEqual(['legendary:oracle-of-delphi', 'library', 'warrior']);
  });

  it('exposes passive city and civ bonuses from completed legendary wonders', () => {
    const state = makeLegendaryWonderFixture();
    state.completedLegendaryWonders = {
      'oracle-of-delphi': {
        ownerId: 'player',
        cityId: 'city-river',
        turnCompleted: 38,
      },
      'world-archive': {
        ownerId: 'player',
        cityId: 'city-river',
        turnCompleted: 39,
      },
    };

    expect(getLegendaryWonderCityYieldBonus(state, 'player', 'city-river')).toMatchObject({
      science: 1,
    });
    expect(getLegendaryWonderCivYieldBonus(state, 'player')).toMatchObject({
      science: 4,
    });
    expect(getLegendaryWonderCityYieldBonus(state, 'rival', 'city-rival')).toEqual({});
  });

  it('converts 25 percent to coins and 25 percent to city carryover when a race is lost', () => {
    const result = loseLegendaryWonderRace(200);

    expect(result.goldRefund).toBe(50);
    expect(result.transferableProduction).toBe(50);
    expect(result.lostProduction).toBe(100);
  });

  it('keeps legendary wonder invested production in sync when sabotage hits the active build', () => {
    const state = makeLegendaryWonderFixture({ oracleStepsCompleted: 2 });
    owned(state.legendaryWonderProjects, 'oracle-of-delphi').phase = 'building';
    owned(state.legendaryWonderProjects, 'oracle-of-delphi').investedProduction = 40;
    owned(state.cities, 'city-river').productionQueue = ['legendary:oracle-of-delphi'];
    owned(state.cities, 'city-river').productionProgress = 40;
    state.civilizations.observer = {
      id: 'observer',
      name: 'Observer',
      color: '#999',
      isHuman: false,
      civType: 'generic',
      cities: [],
      units: [],
      techState: { completed: ['spy-networks', 'sabotage'], currentResearch: null, researchProgress: 0, researchQueue: [], trackPriorities: {} as any },
      gold: 0,
      visibility: { tiles: {} },
      score: 0,
      diplomacy: {
        relationships: { player: 0 },
        treaties: [],
        events: [],
        atWarWith: [],
        treacheryScore: 0,
        vassalage: { overlord: null, vassals: [], protectionScore: 100, protectionTimers: [], peakCities: 0, peakMilitary: 0 },
      },
    };
    state.espionage = {
      player: createEspionageCivState(),
      observer: {
        spies: {
          'spy-1': {
            id: 'spy-1',
            owner: 'observer',
            name: 'Agent Echo',
            unitType: 'spy_scout',
            targetCivId: 'player',
            targetCityId: 'city-river',
            position: { q: 2, r: 2 },
            status: 'on_mission',
            experience: 0,
            currentMission: {
              type: 'sabotage_production',
              turnsRemaining: 1,
              turnsTotal: 4,
              targetCivId: 'player',
              targetCityId: 'city-river',
            },
            cooldownTurns: 0,
            promotionAvailable: false,
          },
        },
        maxSpies: 1,
        counterIntelligence: {},
      },
    };

    let sabotagedState = state;
    let sabotageSucceeded = false;
    for (let turn = 40; turn < 80; turn++) {
      const attempt = workingStateOf(state);
      attempt.turn = turn;
      const result = processEspionageTurn(attempt, new EventBus());
      if (fixtureValue(result.cities['city-river']).productionProgress < 40) {
        sabotagedState = workingStateOf(result);
        sabotageSucceeded = true;
        break;
      }
    }

    expect(sabotageSucceeded).toBe(true);
    expect(fixtureValue(sabotagedState.legendaryWonderProjects!['oracle-of-delphi']).investedProduction)
      .toBe(fixtureValue(sabotagedState.cities['city-river']).productionProgress);
  });

  it('uses live city production when resolving a lost wonder race', () => {
    const state = makeLegendaryWonderFixture({ oracleStepsCompleted: 2 });
    const bus = new EventBus();
    const lostEvents: Array<{ civId: string; cityId: string; wonderId: string; goldRefund: number; transferableProduction: number }> = [];
    bus.on('wonder:legendary-lost', event => lostEvents.push(event));

    state.legendaryWonderProjects!['oracle-of-delphi'] = {
      ...fixtureValue(state.legendaryWonderProjects!['oracle-of-delphi']),
      phase: 'building',
      investedProduction: 110,
      questSteps: fixtureValue(state.legendaryWonderProjects!['oracle-of-delphi']).questSteps.map(step => ({ ...step, completed: true })),
    };
    owned(state.cities, 'city-river').productionQueue = ['legendary:oracle-of-delphi'];
    owned(state.cities, 'city-river').productionProgress = 120;
    state.legendaryWonderProjects!['oracle-rival'] = {
      wonderId: 'oracle-of-delphi',
      ownerId: 'rival',
      cityId: 'city-rival',
      phase: 'building',
      investedProduction: 0,
      transferableProduction: 0,
      questSteps: fixtureValue(state.legendaryWonderProjects!['oracle-of-delphi']).questSteps.map(step => ({ ...step, completed: true })),
    };
    owned(state.cities, 'city-rival').productionQueue = ['legendary:oracle-of-delphi'];
    owned(state.cities, 'city-rival').productionProgress = 80;

    const result = published(bus, tickLegendaryWonderProjects(state));
    const rivalProject = Object.values(result.legendaryWonderProjects ?? {}).find(project =>
      project.ownerId === 'rival' && project.wonderId === 'oracle-of-delphi',
    );

    expect(rivalProject).toMatchObject({
      phase: 'lost_race',
      investedProduction: 0,
      transferableProduction: 0,
    });
    expect(fixtureValue(result.civilizations.rival).gold).toBe(240);
    expect(lostEvents).toEqual([
      {
        civId: 'rival',
        cityId: 'city-rival',
        wonderId: 'oracle-of-delphi',
        goldRefund: 40,
        transferableProduction: 0,
      },
    ]);
  });

  it('evaluates grand canal growth from the new development rule, not legacy population logic', () => {
    const state = makeLegendaryWonderFixture({
      completedTechs: ['city-planning', 'printing'],
      resources: ['stone'],
    });
    owned(state.cities, 'city-river').population = 7;
    owned(state.cities, 'city-river').buildings = ['granary'];

    let result = published(new EventBus(), tickLegendaryWonderProjects(state));
    let grandCanal = Object.values(result.legendaryWonderProjects ?? {}).find(project =>
      project.ownerId === 'player' && project.cityId === 'city-river' && project.wonderId === 'grand-canal',
    );
    expect(grandCanal?.questSteps.find(step => step.id === 'grow-river-city')?.completed).toBe(false);

    owned(state.cities, 'city-river').population = 5;
    owned(state.cities, 'city-river').buildings = ['granary', 'herbalist', 'library'];

    result = published(new EventBus(), tickLegendaryWonderProjects(state));
    grandCanal = Object.values(result.legendaryWonderProjects ?? {}).find(project =>
      project.ownerId === 'player' && project.cityId === 'city-river' && project.wonderId === 'grand-canal',
    );
    expect(grandCanal?.questSteps.find(step => step.id === 'grow-river-city')?.completed).toBe(true);
  });

  it('seeds a new wonder project with already-satisfied steps marked complete and ready to build', () => {
    const state = makeLegendaryWonderFixture({ oracleStepsCompleted: 0, resources: ['stone'] });
    state.legendaryWonderProjects = undefined;
    state.wonderDiscoverers = { 'natural-1': ['player'] };
    state.marketplace = {
      tradeRoutes: [
        {
            id: 'route-t',
          fromCityId: 'city-river',
          toCityId: 'city-rival',
          goldPerTrip: 4, turnsPerTrip: 1,
          foreignCivId: 'rival',
        },
      ],
    };

    const result = initializeLegendaryWonderProjectsForCity(state, 'player', 'city-river');
    const oracle = Object.values(result.legendaryWonderProjects ?? {}).find(project =>
      project.ownerId === 'player' && project.cityId === 'city-river' && project.wonderId === 'oracle-of-delphi',
    );

    expect(oracle?.questSteps.every(step => step.completed)).toBe(true);
    expect(oracle?.phase).toBe('ready_to_build');
  });

  it('lets a player start a newly seeded wonder immediately when all conditions are already met', () => {
    const state = makeLegendaryWonderFixture({ oracleStepsCompleted: 0, resources: ['stone'] });
    state.legendaryWonderProjects = undefined;
    state.wonderDiscoverers = { 'natural-1': ['player'] };
    state.marketplace = {
      tradeRoutes: [
        {
            id: 'route-t',
          fromCityId: 'city-river',
          toCityId: 'city-rival',
          goldPerTrip: 4, turnsPerTrip: 1,
          foreignCivId: 'rival',
        },
      ],
    };

    const result = startLegendaryWonderBuild(state, 'player', 'city-river', 'oracle-of-delphi').state;
    const oracle = Object.values(result.legendaryWonderProjects ?? {}).find(project =>
      project.ownerId === 'player' && project.cityId === 'city-river' && project.wonderId === 'oracle-of-delphi',
    );

    expect(oracle?.phase).toBe('building');
    expect(fixtureValue(result.cities['city-river']).productionQueue[0]).toBe('legendary:oracle-of-delphi');
  });

  it('requires a coastal trade route for tidecaller bastion', () => {
    const state = makeLegendaryWonderFixture();
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['caravels', 'fortresses'];
    owned(state.cities, 'city-river').ownedTiles.push({ q: 2, r: 1 });
    owned(state, 'map').tiles['2,1'] = {
      ...draftOf(fixtureValue(state.map.tiles['2,2'])),
      coord: { q: 2, r: 1 },
      terrain: 'coast',
      owner: 'player',
    };
    fixtureValue(owned(state, 'map').tiles['2,3']).resource = 'stone';
    state.marketplace = {
      tradeRoutes: [],
    };
    state.cities['city-inland'] = {
      ...fixtureValue(state.cities['city-river']),
      id: 'city-inland',
      name: 'Inland',
      position: { q: 4, r: 1 },
      ownedTiles: [{ q: 4, r: 1 }],
      productionQueue: [],
      productionProgress: 0,
    };
    state.cities['city-rival-inland'] = {
      ...fixtureValue(state.cities['city-rival']),
      id: 'city-rival-inland',
      name: 'Rival Inland',
      position: { q: 6, r: 1 },
      ownedTiles: [{ q: 6, r: 1 }],
      productionQueue: [],
      productionProgress: 0,
    };
    owned(state, 'map').tiles['4,1'] = {
      ...draftOf(fixtureValue(state.map.tiles['2,2'])),
      coord: { q: 4, r: 1 },
      owner: 'player',
      terrain: 'plains',
    };
    owned(state, 'map').tiles['6,1'] = {
      ...draftOf(fixtureValue(state.map.tiles['5,5'])),
      coord: { q: 6, r: 1 },
      owner: 'rival',
      terrain: 'plains',
    };
    owned(state.civilizations, 'player').cities.push('city-inland');
    owned(state.civilizations, 'rival').cities.push('city-rival-inland');
    owned(state, 'marketplace').tradeRoutes = [
      {
          id: 'route-t',
        fromCityId: 'city-inland',
        toCityId: 'city-rival-inland',
        goldPerTrip: 4, turnsPerTrip: 1,
        foreignCivId: 'rival',
      },
    ];

    let result = published(new EventBus(), tickLegendaryWonderProjects(state));
    let tidecaller = Object.values(result.legendaryWonderProjects ?? {}).find(project =>
      project.ownerId === 'player' && project.cityId === 'city-river' && project.wonderId === 'tidecaller-bastion',
    );
    expect(tidecaller?.questSteps.find(step => step.id === 'secure-coastal-trade')?.completed).toBe(false);

    state.cities['city-harbor'] = {
      ...fixtureValue(state.cities['city-river']),
      id: 'city-harbor',
      name: 'Harbor',
      position: { q: 1, r: 1 },
      ownedTiles: [{ q: 1, r: 1 }, { q: 1, r: 0 }],
      productionQueue: [],
      productionProgress: 0,
    };
    owned(state, 'map').tiles['1,1'] = {
      ...draftOf(fixtureValue(state.map.tiles['2,2'])),
      coord: { q: 1, r: 1 },
      owner: 'player',
    };
    owned(state, 'map').tiles['1,0'] = {
      ...draftOf(fixtureValue(state.map.tiles['2,2'])),
      coord: { q: 1, r: 0 },
      terrain: 'coast',
      owner: 'player',
    };
    owned(state.civilizations, 'player').cities.push('city-harbor');
    owned(state, 'marketplace').tradeRoutes = [
      {
          id: 'route-t',
        fromCityId: 'city-harbor',
        toCityId: 'city-rival',
        goldPerTrip: 5, turnsPerTrip: 1,
        foreignCivId: 'rival',
      },
    ];

    result = published(new EventBus(), tickLegendaryWonderProjects(state));
    tidecaller = Object.values(result.legendaryWonderProjects ?? {}).find(project =>
      project.ownerId === 'player' && project.cityId === 'city-river' && project.wonderId === 'tidecaller-bastion',
    );
    expect(tidecaller?.questSteps.find(step => step.id === 'secure-coastal-trade')?.completed).toBe(true);
  });

  it('requires an overseas trade route for leviathan drydock', () => {
    const state = makeLegendaryWonderFixture();
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['caravels', 'harbor-building'];
    owned(state.cities, 'city-river').ownedTiles.push({ q: 2, r: 1 });
    owned(state, 'map').tiles['2,1'] = {
      ...draftOf(fixtureValue(state.map.tiles['2,2'])),
      coord: { q: 2, r: 1 },
      terrain: 'coast',
      owner: 'player',
    };
    fixtureValue(owned(state, 'map').tiles['2,3']).resource = 'stone';
    state.marketplace = {
      tradeRoutes: [
        {
            id: 'route-t',
          fromCityId: 'city-river',
          toCityId: 'city-river',
          goldPerTrip: 3, turnsPerTrip: 1,
        },
      ],
    };

    let result = published(new EventBus(), tickLegendaryWonderProjects(state));
    let drydock = Object.values(result.legendaryWonderProjects ?? {}).find(project =>
      project.ownerId === 'player' && project.cityId === 'city-river' && project.wonderId === 'leviathan-drydock',
    );
    expect(drydock?.questSteps.find(step => step.id === 'prove-open-sea-command')?.completed).toBe(false);

    owned(state, 'marketplace').tradeRoutes = [
      {
        id: 'route-t',
        fromCityId: 'city-river',
        toCityId: 'city-rival',
        goldPerTrip: 6, turnsPerTrip: 1,
        foreignCivId: 'rival',
      },
    ];

    result = published(new EventBus(), tickLegendaryWonderProjects(state));
    drydock = Object.values(result.legendaryWonderProjects ?? {}).find(project =>
      project.ownerId === 'player' && project.cityId === 'city-river' && project.wonderId === 'leviathan-drydock',
    );
    expect(drydock?.questSteps.find(step => step.id === 'prove-open-sea-command')?.completed).toBe(true);
  });

  it('avalon amplifies legendary wonder completion rewards by 25% compared to a non-avalon civ', () => {
    const baselineState = makeLegendaryWonderFixture({ civType: 'rome', oracleStepsCompleted: 2, resources: ['stone'] });
    // bronze-working (cost 85) exceeds even Avalon's amplified 75-point reward, so the
    // grants land as progress on an active project instead of completing anything.
    owned(baselineState.civilizations, 'player').techState = draftOf(startResearch(fixtureValue(baselineState.civilizations.player).techState, 'bronze-working'));
    owned(baselineState.legendaryWonderProjects, 'oracle-of-delphi').phase = 'building';
    owned(baselineState.cities, 'city-river').productionQueue = ['legendary:oracle-of-delphi'];
    owned(baselineState.cities, 'city-river').productionProgress = 120;

    const avalonState = makeLegendaryWonderFixture({ civType: 'avalon', oracleStepsCompleted: 2, resources: ['stone'] });
    owned(avalonState.civilizations, 'player').techState = draftOf(startResearch(fixtureValue(avalonState.civilizations.player).techState, 'bronze-working'));
    owned(avalonState.legendaryWonderProjects, 'oracle-of-delphi').phase = 'building';
    owned(avalonState.cities, 'city-river').productionQueue = ['legendary:oracle-of-delphi'];
    owned(avalonState.cities, 'city-river').productionProgress = 120;

    const baselineResult = published(new EventBus(), tickLegendaryWonderProjects(baselineState));
    const avalonResult = published(new EventBus(), tickLegendaryWonderProjects(avalonState));

    const baselineGain = fixtureValue(baselineResult.civilizations.player).techState.researchProgress - fixtureValue(baselineState.civilizations.player).techState.researchProgress;
    const avalonGain = fixtureValue(avalonResult.civilizations.player).techState.researchProgress - fixtureValue(avalonState.civilizations.player).techState.researchProgress;

    expect(avalonGain).toBeGreaterThan(baselineGain);
    expect(avalonGain).toBe(75);
    expect(avalonGain).toBeCloseTo(baselineGain * 1.25, 0);
  });
});

// MR10 Task 3 — research_count baselines. codex-eternal's 'science-techs' step
// (track: 'science', targetCount: 4) is used throughout as a concrete, real fixture.
describe('legendary-wonder-system — research_count baselines', () => {
  const PRE_QUESTING_SCIENCE = [
    'fire', 'writing', 'wheel', 'mathematics', 'engineering',
    'philosophy', 'astronomy', 'medicine', 'scientific-method', 'optics',
  ];
  const POST_QUESTING_SCIENCE = ['natural-history', 'hydraulics', 'industrialization', 'applied-chemistry'];

  function seedCodexEternal(completedTechs: string[]) {
    const state = makeLegendaryWonderFixture({ completedTechs, resources: [] });
    const seeded = initializeLegendaryWonderProjectsForCity(state, 'player', 'city-river');
    const key = Object.keys(seeded.legendaryWonderProjects ?? {}).find(k => k.startsWith('codex-eternal:'))!;
    return { state: seeded, key };
  }

  it('snapshots a baseline of 10 when the project starts questing with 10 pre-existing science techs', () => {
    const { state, key } = seedCodexEternal(PRE_QUESTING_SCIENCE);
    expect(fixtureValue(state.legendaryWonderProjects![key]).questBaselines?.['science-techs']).toBe(10);
  });

  it('does not let the 10 pre-existing science techs count toward the step (negative)', () => {
    const { state, key } = seedCodexEternal(PRE_QUESTING_SCIENCE);
    // Only 3 new techs since baseline — short of targetCount 4.
    owned(owned(state.civilizations, 'player'), 'techState').completed.push(...POST_QUESTING_SCIENCE.slice(0, 3));

    const result = published(new EventBus(), tickLegendaryWonderProjects(state));
    const project = result.legendaryWonderProjects![key];

    expect(fixtureValue(project).questSteps.find(step => step.id === 'science-techs')?.completed).toBe(false);
  });

  it('completes the step once 4 more science techs are researched since questing began', () => {
    const { state, key } = seedCodexEternal(PRE_QUESTING_SCIENCE);
    owned(owned(state.civilizations, 'player'), 'techState').completed.push(...POST_QUESTING_SCIENCE);

    const result = published(new EventBus(), tickLegendaryWonderProjects(state));
    const project = result.legendaryWonderProjects![key];

    expect(fixtureValue(project).questSteps.find(step => step.id === 'science-techs')?.completed).toBe(true);
  });

  it('getResearchCountProgress reports current/target consistent with completion', () => {
    const { state, key } = seedCodexEternal(PRE_QUESTING_SCIENCE);
    owned(owned(state.civilizations, 'player'), 'techState').completed.push(...POST_QUESTING_SCIENCE.slice(0, 3));
    const project = state.legendaryWonderProjects![key];
    const definition = getLegendaryWonderProjectDefinition(state, 'codex-eternal');
    const step = definition!.questSteps.find(candidate => candidate.id === 'science-techs')!;

    const progress = getResearchCountProgress(fixtureValue(project), step, fixtureValue(state.civilizations.player));

    expect(progress).toEqual({ current: 3, target: 4 });
  });

  it('legacy project without questBaselines completes using lifetime counts (grandfather)', () => {
    // Simulate a pre-MR10 save: no questBaselines field at all.
    const state = makeLegendaryWonderFixture({
      completedTechs: [...PRE_QUESTING_SCIENCE, ...POST_QUESTING_SCIENCE.slice(0, 3)],
      resources: [],
    });
    const seeded = workingStateOf(initializeLegendaryWonderProjectsForCity(state, 'player', 'city-river'));
    const key = Object.keys(seeded.legendaryWonderProjects ?? {}).find(k => k.startsWith('codex-eternal:'))!;
    // Strip the baseline to emulate a legacy save loaded before MR10.
    seeded.legendaryWonderProjects![key] = {
      ...fixtureValue(seeded.legendaryWonderProjects![key]),
      questBaselines: undefined,
    };

    const result = published(new EventBus(), tickLegendaryWonderProjects(seeded));
    const project = result.legendaryWonderProjects![key];

    // 13 lifetime science techs >= targetCount 4 — completes immediately, matching
    // pre-MR10 behavior for a project that was already in flight.
    expect(fixtureValue(project).questSteps.find(step => step.id === 'science-techs')?.completed).toBe(true);
  });
});

// #1934: the all-cities pass seeds every city from one shared index instead of re-scanning the project table per
// wonder per city. Its result must equal seeding the cities one at a time (what it used to do), including on
// tables the game never writes itself: one wonder project stored under two keys, and a key holding another
// city's project, which seeding then overwrites.
describe('legendary-wonder-system — one index for every city (#1934)', () => {
  function stale(project: LegendaryWonderProject, overrides: Partial<LegendaryWonderProject>): LegendaryWonderProject {
    return {
      ...structuredClone(project),
      ...overrides,
      questSteps: project.questSteps.map(step => ({ ...step, description: 'stale' })),
    };
  }

  function template(wonderId: string): LegendaryWonderProject {
    const fixture = makeLegendaryWonderFixture();
    fixture.legendaryWonderProjects = undefined;
    const seeded = initializeLegendaryWonderProjectsForCity(fixture, 'player', 'city-river');
    return Object.values(seeded.legendaryWonderProjects ?? {}).find(project => project.wonderId === wonderId)!;
  }

  function seedOneCityAtATime(state: GameState): GameState {
    return Object.values(state.cities).reduce(
      (next, city) => initializeLegendaryWonderProjectsForCity(next, city.owner, city.id),
      state,
    );
  }

  function expectSameAsOneCityAtATime(state: GameState): Record<string, LegendaryWonderProject> {
    const projects = initializeLegendaryWonderProjectsForAllCities(state).legendaryWonderProjects ?? {};
    const reference = seedOneCityAtATime(state).legendaryWonderProjects ?? {};
    expect(Object.keys(projects)).toEqual(Object.keys(reference));
    expect(projects).toEqual(reference);
    return projects;
  }

  it('refreshes the first of two keys holding the same project, as a scan in table order would', () => {
    const oracle = template('oracle-of-delphi');
    const state = makeLegendaryWonderFixture();
    state.legendaryWonderProjects = {
      'legacy-oracle': stale(oracle, { ownerId: 'player', cityId: 'city-river' }),
      'oracle-of-delphi:player:city-river': stale(oracle, { ownerId: 'player', cityId: 'city-river' }),
    };

    const projects = expectSameAsOneCityAtATime(state);

    expect(projects['legacy-oracle']!.questSteps.every(step => step.description !== 'stale')).toBe(true);
    expect(projects['oracle-of-delphi:player:city-river']!.questSteps.every(step => step.description === 'stale'))
      .toBe(true);
  });

  it('finds the next key for a project whose first key another city overwrites', () => {
    const canal = template('grand-canal');
    const state = makeLegendaryWonderFixture();
    // The player's own Grand Canal key holds the rival's project, and a later key holds it again. Seeding the
    // player's city (first) overwrites that key, so the rival's city (second) must refresh the later key.
    state.legendaryWonderProjects = {
      'grand-canal:player:city-river': stale(canal, { ownerId: 'rival', cityId: 'city-rival' }),
      'zz-legacy-canal': stale(canal, { ownerId: 'rival', cityId: 'city-rival' }),
    };

    const projects = expectSameAsOneCityAtATime(state);

    expect(projects['grand-canal:player:city-river']).toMatchObject({ ownerId: 'player', cityId: 'city-river' });
    expect(projects['zz-legacy-canal']!.questSteps.every(step => step.description !== 'stale')).toBe(true);
    expect(projects['grand-canal:rival:city-rival']).toBeUndefined();
  });

  it('seeds a fresh table exactly as seeding each city in turn does', () => {
    const state = makeLegendaryWonderFixture();
    state.legendaryWonderProjects = undefined;
    expectSameAsOneCityAtATime(state);
  });

  it('sanitizes non-finite owner gold when refunding a cancelled legendary wonder project', async () => {
    const { scrapLegendaryWonderConstruction } = await import('@/domain/wonders/construction.commands');
    const state = makeLegendaryWonderFixture({ oracleStepsCompleted: 2 });
    const projectId = Object.keys(state.legendaryWonderProjects ?? {}).find(id => id.includes('oracle-of-delphi'))!;
    owned(state.legendaryWonderProjects, projectId).phase = 'building';
    owned(state.legendaryWonderProjects, projectId).investedProduction = 40;
    owned(state.cities, 'city-river').productionQueue = ['legendary:oracle-of-delphi'];
    owned(state.cities, 'city-river').productionProgress = 40;
    owned(state.civilizations, 'player').gold = Number.NaN;

    const cancelled = scrapLegendaryWonderConstruction(state, projectId, 'rival-completed');
    expect(Number.isFinite(fixtureValue(cancelled.civilizations.player).gold)).toBe(true);
  });

  it('sanitizes non-finite questBaselines in getResearchCountProgress', async () => {
    const { getResearchCountProgress } = await import('@/domain/wonders/research-count.queries');
    const state = makeLegendaryWonderFixture({ completedTechs: ['writing'] });
    const project = {
      wonderId: 'oracle-of-delphi',
      ownerId: 'player',
      cityId: 'city-river',
      phase: 'questing' as const,
      investedProduction: 0,
      transferableProduction: 0,
      questBaselines: { 'step-1': Number.NaN },
      questSteps: [],
    };
    const progress = getResearchCountProgress(
      project,
      { id: 'step-1', type: 'research_count', targetCount: 2 },
      fixtureValue(state.civilizations.player),
    );
    expect(progress).toEqual({ current: 1, target: 2 });
  });

  it('produces identical availability and ready-event order regardless of legendaryWonderProjects key insertion order (#2459)', () => {
    const base = makeLegendaryWonderFixture({ oracleStepsCompleted: 2, resources: ['stone'] });
    const secondCity = {
      ...fixtureValue(base.cities['city-river']),
      id: 'city-10',
      name: 'Second Wonder City',
      position: { q: 4, r: 2 },
      buildings: [],
    };
    base.cities[secondCity.id] = secondCity;
    owned(base.civilizations, 'player').cities.push(secondCity.id);
    const oracleDef = getLegendaryWonderDefinition('oracle-of-delphi')!;
    const readyProject: LegendaryWonderProject = {
      wonderId: oracleDef.id,
      ownerId: 'player',
      cityId: 'city-river',
      phase: 'ready_to_build',
      investedProduction: 0,
      transferableProduction: 0,
      questSteps: oracleDef.questSteps.map(step => ({ id: step.id, description: step.description ?? '', completed: true })),
    };
    const questingProject: LegendaryWonderProject = {
      wonderId: oracleDef.id,
      ownerId: 'player',
      cityId: 'city-10',
      phase: 'questing',
      investedProduction: 0,
      transferableProduction: 0,
      questSteps: oracleDef.questSteps.map(step => ({ id: step.id, description: step.description ?? '', completed: false })),
    };

    const insertionOrdered: GameState = {
      ...structuredClone(base),
      legendaryWonderProjects: {
        'oracle-of-delphi:player:city-river': structuredClone(readyProject),
        'oracle-of-delphi:player:city-10': structuredClone(questingProject),
      },
    };
    const canonicalOrdered: GameState = {
      ...structuredClone(base),
      legendaryWonderProjects: {
        'oracle-of-delphi:player:city-10': structuredClone(questingProject),
        'oracle-of-delphi:player:city-river': structuredClone(readyProject),
      },
    };

    const availA = reconcileLegendaryWonderAvailability(insertionOrdered).state;
    const availB = reconcileLegendaryWonderAvailability(canonicalOrdered).state;
    expect(availB.legendaryWonderAvailability?.['player:oracle-of-delphi'])
      .toEqual(availA.legendaryWonderAvailability?.['player:oracle-of-delphi']);

    const bothQuestingA: GameState = {
      ...structuredClone(base),
      legendaryWonderProjects: {
        'oracle-of-delphi:player:city-river': { ...structuredClone(readyProject), phase: 'questing' },
        'oracle-of-delphi:player:city-10': { ...structuredClone(readyProject), cityId: 'city-10', phase: 'questing' },
      },
    };
    const bothQuestingB: GameState = {
      ...structuredClone(base),
      legendaryWonderProjects: {
        'oracle-of-delphi:player:city-10': { ...structuredClone(readyProject), cityId: 'city-10', phase: 'questing' },
        'oracle-of-delphi:player:city-river': { ...structuredClone(readyProject), phase: 'questing' },
      },
    };
    const readyA = tickLegendaryWonderProjects(bothQuestingA).events
      .filter(ev => ev.type === 'wonder:legendary-ready');
    const readyB = tickLegendaryWonderProjects(bothQuestingB).events
      .filter(ev => ev.type === 'wonder:legendary-ready');
    expect(readyA).toHaveLength(2);
    expect(readyB).toEqual(readyA);
  });
});
