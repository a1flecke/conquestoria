import { fixtureValue } from '../../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import type { GameState } from '@/core/types';
import { getQueueableProductionForCity } from '@/domain/cities/queueable-production.queries';
import { makeLegendaryWonderFixture } from '../../systems/helpers/legendary-wonder-fixture';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { BUILDINGS } from '@/domain/production/buildings.catalog';
import { TRAINABLE_UNITS } from '@/domain/production/trainable-units.catalog';
import { generateMap } from '@/engine/worldgen/map-generator';
import { createTechState } from '@/domain/research/research.commands';
import { TECH_TREE } from '@/domain/research/tech-definitions.catalog';
import { enqueueCityProduction, reorderCityProduction, setIdleProduction } from '@/domain/cities/production-queue.commands';
import {
  activateNextQueuedResearch,
  enqueueResearch,
  moveQueuedResearch,
  removeQueuedResearch,
} from '@/domain/cities/research-queue.commands';
import { getIdleCityIds, getRecommendedIdleCityChoice } from '@/domain/cities/idle-cities.queries';
import { needsResearchChoice } from '@/domain/cities/research-queue.queries';
import { moveQueuedId, removeQueuedId } from '@/domain/cities/queue-order.queries';
import { owned } from '../../helpers/owned-state';

const mkC = () => ({ nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 });

/** A real state with one city whose owner has every technology: enqueue validates against live eligibility. */
function fixture() {
  const state = makeLegendaryWonderFixture({ completedTechs: TECH_TREE.map(tech => tech.id) });
  const unit = fixtureValue(getQueueableProductionForCity(state, 'city-river')!.units[0]).type;
  return { state, unit };
}

function withQueue(state: GameState, queue: string[]): GameState {
  return { ...state, cities: { ...state.cities, 'city-river': { ...fixtureValue(state.cities['city-river']), productionQueue: queue } } };
}

describe('city queues', () => {
  it('appends new city builds up to the active item plus three follow-ups', () => {
    const { state, unit } = fixture();
    const withActive = withQueue(state, [unit]);
    const queued = enqueueCityProduction(withActive, 'city-river', 'library');
    expect(queued.ok).toBe(true);
    expect(queued.ok && fixtureValue(queued.state.cities['city-river']).productionQueue).toEqual([unit, 'library']);
  });

  it('allows three follow-up city queue items beyond the active build', () => {
    const { state, unit } = fixture();
    const queued = enqueueCityProduction(withQueue(state, [unit, 'library', unit]), 'city-river', 'shrine');
    expect(queued.ok && fixtureValue(queued.state.cities['city-river']).productionQueue).toEqual([unit, 'library', unit, 'shrine']);
  });

  it('reorders queue items without dropping them', () => {
    expect(moveQueuedId(['warrior', 'shrine', 'worker'], 2, 0)).toEqual(['worker', 'warrior', 'shrine']);
  });

  it('resets progress when reordering changes the active production item', () => {
    const city = {
      productionQueue: ['warrior', 'shrine', 'worker'],
      productionProgress: 7,
    } as any;

    const reordered = reorderCityProduction(city, 1, 0);

    expect(reordered.productionQueue).toEqual(['shrine', 'warrior', 'worker']);
    expect(reordered.productionProgress).toBe(0);
  });

  it('removes queue items cleanly', () => {
    expect(removeQueuedId(['warrior', 'shrine', 'worker'], 1)).toEqual(['warrior', 'worker']);
  });

  it('starts research immediately and queues follow-up techs after that', () => {
    const techState = createTechState();

    const started = enqueueResearch(techState, 'fire');
    const queued = enqueueResearch(started, 'writing');

    expect(started.currentResearch).toBe('fire');
    expect(queued.researchQueue).toEqual(['writing']);
  });

  it('promotes a valid queued head when no research is active', () => {
    const state = {
      ...createTechState(),
      researchQueue: ['fire', 'writing'],
      researchProgress: 8,
    };

    expect(activateNextQueuedResearch(state)).toMatchObject({
      currentResearch: 'fire',
      researchQueue: ['writing'],
      researchProgress: 8,
    });
  });

  it('cleans only unknown, completed, duplicate, and dependency-invalid queue entries', () => {
    const state = {
      ...createTechState(),
      completed: ['gathering'],
      researchQueue: [
        'unknown',
        'gathering',
        'writing',
        'fire',
        'fire',
        'writing',
        'pottery',
      ],
    };

    expect(activateNextQueuedResearch(state)).toMatchObject({
      currentResearch: 'fire',
      researchQueue: ['writing', 'pottery'],
      researchProgress: 0,
    });
  });

  it('allows three queued follow-up techs beyond the active research', () => {
    const techState = createTechState();

    const started = enqueueResearch(techState, 'fire');
    const first = enqueueResearch(started, 'writing');
    const second = enqueueResearch(first, 'wheel');
    const third = enqueueResearch(second, 'gathering');

    expect(third.researchQueue).toEqual(['writing', 'wheel', 'gathering']);
  });

  it('#1755: removeQueuedResearch cascades removal to transitive dependents while keeping independent queued techs', () => {
    const techState = {
      ...createTechState(),
      currentResearch: 'fire',
      researchQueue: ['writing', 'mathematics', 'astronomy', 'wheel'],
    };

    const afterRemovingWriting = removeQueuedResearch(techState, 0);
    expect(afterRemovingWriting.researchQueue).toEqual(['wheel']);
  });

  it('#1755: moveQueuedResearch refuses a reorder that places a tech ahead of its queued prerequisite', () => {
    const techState = {
      ...createTechState(),
      currentResearch: 'fire',
      researchQueue: ['writing', 'mathematics', 'wheel'],
    };

    expect(moveQueuedResearch(techState, 1, 0)).toBe(techState);
    expect(moveQueuedResearch(techState, 2, 0).researchQueue).toEqual(['wheel', 'writing', 'mathematics']);
  });

  it('does not queue research whose prerequisites are outside the planned chain', () => {
    const techState = {
      ...createTechState(),
      currentResearch: 'fire',
      researchQueue: [],
    };

    const result = enqueueResearch(techState, 'banking');

    expect(result.researchQueue).toEqual([]);
    expect(result.currentResearch).toBe('fire');
  });

  it('allows the same unit type to appear multiple times in the queue', () => {
    const { state, unit } = fixture();
    const queued = enqueueCityProduction(withQueue(state, [unit]), 'city-river', unit);
    expect(queued.ok && fixtureValue(queued.state.cities['city-river']).productionQueue).toEqual([unit, unit]);
  });

  it('prevents queuing a building that is already in the queue (typed, state untouched)', () => {
    const { state, unit } = fixture();
    const queuedState = withQueue(state, [unit, 'shrine']);
    const result = enqueueCityProduction(queuedState, 'city-river', 'shrine');
    expect(result.ok).toBe(false);
    expect(result.ok ? null : result.reason).toBe('duplicate');
    expect(result.state).toBe(queuedState);
  });

  it('refuses a bare legendary wonder id: wonders are queued by startLegendaryWonderBuild with its own eligibility', () => {
    const { state } = fixture();
    const result = enqueueCityProduction(state, 'city-river', 'legendary:colosseum');
    expect(result.ok ? null : result.reason).toBe('legendary-wonder');
  });

  it('#545: a consumedOnCompletion building (warhead) is never refused as a duplicate, unlike a normal building', () => {
    const { state } = fixture();
    const result = enqueueCityProduction(withQueue(state, ['warhead']), 'city-river', 'warhead');
    // Without a Manhattan Project it is (correctly) unavailable; the point is that it is not a duplicate.
    expect(result.ok ? null : result.reason).not.toBe('duplicate');
  });

  it('recommends a truly fast opening option instead of the first registered building', () => {
    const state = createNewGame(undefined, 'idle-choice-seed', 'small');
    const playerId = state.currentPlayer;
    const settlerId = fixtureValue(state.civilizations[playerId]).units.find(unitId => state.units[unitId]?.type === 'settler');

    const city = foundCity(playerId, fixtureValue(state.units[settlerId!]).position, state.map, state.idCounters);
    state.cities[city.id] = city;
    owned(state.civilizations, playerId).cities.push(city.id);

    const choice = getRecommendedIdleCityChoice(state, playerId, city.id);

    expect(choice!.itemId).not.toBe('herbalist');
  });

  it('recommends something the civilization does not already have (#1692)', () => {
    const state = createNewGame(undefined, 'idle-choice-variety', 'small');
    const playerId = state.currentPlayer;
    const settlerId = fixtureValue(state.civilizations[playerId]).units.find(unitId => state.units[unitId]?.type === 'settler')!;
    const city = foundCity(playerId, fixtureValue(state.units[settlerId]).position, state.map, state.idCounters);
    state.cities[city.id] = city;
    owned(state.civilizations, playerId).cities.push(city.id);

    const first = getRecommendedIdleCityChoice(state, playerId, city.id)!;
    // Hand the civilization one of whatever was recommended; the next recommendation must differ.
    const template = fixtureValue(state.units[settlerId]);
    state.units['owned-copy'] = { ...template, id: 'owned-copy', type: first.itemId as typeof template.type };
    owned(state.civilizations, playerId).units.push('owned-copy');

    const second = getRecommendedIdleCityChoice(state, playerId, city.id)!;
    expect(second.itemId).not.toBe(first.itemId);
  });

  it('estimates the recommended build with carried progress and dormant idle conversion', () => {
    const state = createNewGame(undefined, 'idle-choice-carry', 'small');
    const playerId = state.currentPlayer;
    const settlerId = fixtureValue(state.civilizations[playerId]).units.find(unitId => state.units[unitId]?.type === 'settler')!;
    const city = foundCity(playerId, fixtureValue(state.units[settlerId]).position, state.map, state.idCounters);
    state.cities[city.id] = city;
    owned(state.civilizations, playerId).cities.push(city.id);
    city.idleProduction = 'science';
    city.productionProgress = 15;

    expect(getRecommendedIdleCityChoice(state, playerId, city.id)?.turns).toBe(1);
  });

  it('asks for research only once the civilization has a city (#1692)', () => {
    const state = createNewGame(undefined, 'research-needs-city', 'small');
    const playerId = state.currentPlayer;
    expect(fixtureValue(state.civilizations[playerId]).cities).toHaveLength(0);
    expect(needsResearchChoice(state, playerId)).toBe(false);

    const settlerId = fixtureValue(state.civilizations[playerId]).units.find(unitId => state.units[unitId]?.type === 'settler')!;
    const city = foundCity(playerId, fixtureValue(state.units[settlerId]).position, state.map, state.idCounters);
    state.cities[city.id] = city;
    owned(state.civilizations, playerId).cities.push(city.id);
    expect(needsResearchChoice(state, playerId)).toBe(true);
  });

  it('prices recommended Settler production with the current era cost table', () => {
    const state = createNewGame(undefined, 'idle-settler-era-seed', 'small');
    const playerId = state.currentPlayer;
    state.era = 4;
    owned(owned(state.civilizations, playerId), 'techState').completed = TECH_TREE
      .filter(tech => tech.era <= 4 && tech.countsForEraAdvancement !== false)
      .map(tech => tech.id);
    const settlerId = fixtureValue(state.civilizations[playerId]).units.find(unitId => state.units[unitId]?.type === 'settler');

    const city = {
      ...foundCity(playerId, fixtureValue(state.units[settlerId!]).position, state.map, state.idCounters),
      buildings: Object.keys(BUILDINGS),
    };
    state.cities[city.id] = city;
    owned(state.civilizations, playerId).cities.push(city.id);

    const originalUnits = [...TRAINABLE_UNITS];
    const settlerEntry = fixtureValue(TRAINABLE_UNITS.find(unit => unit.type === 'settler'));
    TRAINABLE_UNITS.splice(0, TRAINABLE_UNITS.length, settlerEntry);

    try {
      const choice = getRecommendedIdleCityChoice(state, playerId, city.id);

      expect(choice).toMatchObject({
        itemId: 'settler',
        cost: 48,
      });
    } finally {
      TRAINABLE_UNITS.splice(0, TRAINABLE_UNITS.length, ...originalUnits);
    }
  });
});

describe('setIdleProduction', () => {
  it('sets idleProduction mode on the city', () => {
    const city = { productionQueue: [], idleProduction: null } as any;
    const updated = setIdleProduction(city, 'gold');
    expect(updated.idleProduction).toBe('gold');
    expect(updated.productionQueue).toEqual([]);
  });

  it('clears idleProduction when mode is null', () => {
    const city = { productionQueue: [], idleProduction: 'science' } as any;
    const cleared = setIdleProduction(city, null);
    expect(cleared.idleProduction).toBeNull();
  });
});

describe('getIdleCityIds idle-production exclusion', () => {
  it('excludes cities that have idleProduction set even if queue is empty', () => {
    const state = createNewGame(undefined, 'idle-exclude-seed', 'small');
    const playerId = state.currentPlayer;
    const map = generateMap(20, 20, 'idle-exclude');
    const tile = Object.values(map.tiles).find(t => t.terrain === 'grassland')!;
    const city = { ...foundCity(playerId, tile.coord, map, mkC()), productionQueue: [], idleProduction: 'gold' as const };
    state.cities = { [city.id]: city };
    owned(state.civilizations, playerId).cities = [city.id];

    const ids = getIdleCityIds(state, playerId);
    expect(ids).not.toContain(city.id);
  });

  it('includes cities with empty queue and no idleProduction set', () => {
    const state = createNewGame(undefined, 'idle-include-seed', 'small');
    const playerId = state.currentPlayer;
    const map = generateMap(20, 20, 'idle-include');
    const tile = Object.values(map.tiles).find(t => t.terrain === 'grassland')!;
    const city = { ...foundCity(playerId, tile.coord, map, mkC()), productionQueue: [], idleProduction: null };
    state.cities = { [city.id]: city };
    owned(state.civilizations, playerId).cities = [city.id];

    const ids = getIdleCityIds(state, playerId);
    expect(ids).toContain(city.id);
  });

  it('rejects enqueue and queue-edit commands for cities of an eliminated civilization', async () => {
    const { enqueueCityProduction, reorderCityProductionCommand } = await import('@/domain/cities/production-queue.commands');
    const state = createNewGame(undefined, 'planning-elim-seed', 'small');
    const playerId = state.currentPlayer;
    const map = generateMap(20, 20, 'planning-elim-map');
    const tile = Object.values(map.tiles).find(t => t.terrain === 'grassland')!;
    const city = { ...foundCity(playerId, tile.coord, map, mkC()), productionQueue: ['warrior', 'scout'] };
    state.cities = { [city.id]: city };
    owned(state.civilizations, playerId).cities = [city.id];
    owned(state.civilizations, playerId).isEliminated = true;

    expect(enqueueCityProduction(state, city.id, 'scout')).toEqual({ ok: false, state, reason: 'city-not-found' });
    expect(reorderCityProductionCommand(state, city.id, 0, 1, 0)).toEqual({ ok: false, state, reason: 'city-not-found' });

    const { needsResearchChoice } = await import('@/domain/cities/research-queue.queries');
    state.cities[city.id] = { ...city, productionQueue: [], idleProduction: null };
    expect(getIdleCityIds(state, playerId)).toEqual([]);
    expect(needsResearchChoice(state, playerId)).toBe(false);
  });
});
