import { shortOf } from '../../helpers/force-demand';
import { workingStateOf, type WorkingState } from '@/core/working-state';
import { fixtureValue } from '../../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { applyAIProductionWithReport, chooseAIIdleProductionMode, generateAIProductionCandidates } from '@/engine/ai/ai-production';
import { applyAIProduction } from '../../helpers/ai-production';
import { EventBus } from '@/kernel/event-bus';
import { processTurn } from '@/engine/turn/turn-manager';
import { BUILDINGS } from '@/domain/production/buildings.catalog';
import { TECH_TREE } from '@/domain/research/tech-definitions.catalog';
import { grantTestResourceAccess } from '../../helpers/resource-access-fixtures';
import { getAvailableTechs } from '@/domain/research/tech.queries';
import { setIdleProduction } from '@/domain/cities/production-queue.commands';
import type { AIForceDemand } from '@/engine/ai/ai-unit-assignment';
import type { GameState, PersonalityTraits } from '@/core/types';
import { createNewGame } from '@/engine/setup/game-state';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { hexKey } from '@/kernel/hex-utils';
import { hexNeighbors } from '@/kernel/deterministic-hex-plane';
import { resourceGoodId } from '@/domain/resources/trade-goods.catalog';
import { owned } from '../../helpers/owned-state';

const calm: PersonalityTraits = { traits: [], warLikelihood: 0, diplomacyFocus: 0, expansionDrive: 0 };

/** Real stone stock; #1506 selection needs the whole recipe funded, not just purchased access. */
function grantStoneStock(state: WorkingState): void {
  const ledger = state.materialReservesByCiv?.['ai-1'] ?? {
    balances: {}, reservations: [], incoming: [], lastAccruedTurn: -1,
  };
  state.materialReservesByCiv = {
    ...(state.materialReservesByCiv ?? {}),
    'ai-1': {
      ...ledger,
      balances: { ...ledger.balances, [resourceGoodId('stone')]: { native: 10, imported: 0 } },
    },
  };
}

function setupState(completed: string[] = []): GameState {
  const state = createNewGame(undefined, 'ai-idle-fallback', 'small');
  const civ = owned(state.civilizations, 'ai-1');
  const settler = civ.units.map(id => state.units[id]).find(unit => unit?.type === 'settler')!;
  civ.cities = [];
  const city = foundCity(civ.id, settler.position, state.map, state.idCounters);
  city.id = 'city-a';
  city.population = 4;
  city.productionQueue = [];
  state.cities['city-a'] = city;
  civ.cities.push('city-a');
  for (const coord of [city.position, ...hexNeighbors(city.position)]) {
    const tile = owned(state, 'map').tiles[hexKey(coord)];
    if (tile && (tile.terrain === 'coast' || tile.terrain === 'ocean')) tile.terrain = 'plains';
  }
  owned(civ, 'techState').completed = [...completed];
  // Sufficient treasury so synthetic all-buildings fixtures (200+ advanced buildings across 2 cities)
  // stay unstrained unless the test explicitly injects strain().
  civ.gold = 2000;
  return state;
}


/** A mature city: every building already built, so ordinary selection has nothing to enqueue. */
function setupMatureState(completed: string[] = []): WorkingState {
  const state = setupState(completed);
  owned(state.cities, 'city-a').buildings = Object.keys(BUILDINGS);
  return workingStateOf(state);
}

function demand(role: AIForceDemand['role'], priority = 100, sources = ['primary']): AIForceDemand {
  return { role, desired: 1, assigned: 0, missing: 1, priority, shortfallBySource: shortOf(sources) };
}

/** Strain is derived from unpaid/total maintenance, so seed a status whose whole upkeep is unpaid. */
function strain(state: WorkingState): void {
  state.economyStatusByCiv = {
    'ai-1': {
      turn: state.turn, grossGoldIncome: 0, buildingMaintenance: 10, unitMaintenance: 0,
      netGoldPerTurn: -10, unpaidMaintenance: 10, strainLevel: 'critical',
    },
  };
}

function withResearch(state: GameState): void {
  const civ = owned(state.civilizations, 'ai-1');
  // The costliest tech in the tree, so one turn's science cannot finish it and progress stays comparable.
  owned(civ, 'techState').currentResearch = fixtureValue([...TECH_TREE].sort((a, b) => b.cost - a.cost)[0]).id;
  owned(civ, 'techState').researchProgress = 0;
}

function allTechIds(): string[] {
  return TECH_TREE.map(tech => tech.id);
}

describe('AI idle-production fallback', () => {
  it('precondition: the mature fixture really has no candidate', () => {
    expect(generateAIProductionCandidates(setupMatureState(), 'ai-1', 'city-a', [], calm)).toEqual([]);
  });

  it('converts to science when research remains, and a processed turn credits real research', () => {
    const state = setupMatureState();
    withResearch(state);
    const before = fixtureValue(state.civilizations['ai-1']).techState.researchProgress;

    const after = applyAIProduction(state, 'ai-1', [], calm);

    expect(fixtureValue(after.cities['city-a']).productionQueue).toEqual([]);
    expect(fixtureValue(after.cities['city-a']).idleProduction).toBe('science');
    expect(fixtureValue(state.cities['city-a']).idleProduction ?? null).toBeNull(); // input untouched

    const fixed = processTurn(structuredClone(after), new EventBus());
    const wasted = processTurn(structuredClone(state), new EventBus()); // pre-fix behaviour
    expect(fixtureValue(fixed.civilizations['ai-1']).techState.researchProgress)
      .toBeGreaterThan(fixtureValue(wasted.civilizations['ai-1']).techState.researchProgress);
    expect(fixtureValue(wasted.civilizations['ai-1']).techState.researchProgress).toBeGreaterThanOrEqual(before);
  });

  it('converts to gold under treasury strain, and a processed turn credits real gold', () => {
    const state = setupMatureState();
    withResearch(state);
    strain(state);

    const after = applyAIProduction(state, 'ai-1', [], calm);
    expect(fixtureValue(after.cities['city-a']).idleProduction).toBe('gold');

    const fixed = processTurn(structuredClone(after), new EventBus());
    const wasted = processTurn(structuredClone(state), new EventBus());
    expect(fixtureValue(fixed.civilizations['ai-1']).gold).toBeGreaterThan(fixtureValue(wasted.civilizations['ai-1']).gold);
  });

  it('does not strand output in science when no research remains', () => {
    const state = setupMatureState(allTechIds());
    owned(owned(state.civilizations, 'ai-1'), 'techState').currentResearch = null;
    expect(getAvailableTechs(fixtureValue(state.civilizations['ai-1']).techState)).toEqual([]);
    expect(chooseAIIdleProductionMode(state, 'ai-1')).toBe('gold');
    expect(generateAIProductionCandidates(state, 'ai-1', 'city-a', [], calm)).toEqual([]);
    expect(fixtureValue(applyAIProduction(state, 'ai-1', [], calm).cities['city-a']).idleProduction).toBe('gold');
  });

  it('leaves a city with a candidate to ordinary selection and sets no conversion', () => {
    const state = setupState();
    withResearch(state);
    const { state: after, report } = applyAIProductionWithReport(state, 'ai-1', [], calm);
    expect(fixtureValue(after.cities['city-a']).productionQueue.length).toBe(1);
    expect(fixtureValue(after.cities['city-a']).idleProduction ?? null).toBeNull();
    expect(report.converted).toEqual({});
  });

  it('an emergency force demand still beats conversion', () => {
    const state = setupMatureState(['gathering', 'siege-warfare']);
    grantTestResourceAccess(state, 'ai-1', ['stone']);
    grantStoneStock(state);
    withResearch(state);
    const after = applyAIProduction(state, 'ai-1', [demand('siege', 900, ['defend:city-a'])], calm);
    expect(fixtureValue(after.cities['city-a']).productionQueue).toEqual(['catapult']);
    expect(fixtureValue(after.cities['city-a']).idleProduction ?? null).toBeNull();
  });

  it('with two idle cities and one demand, the loser converts instead of wasting output', () => {
    const state = setupMatureState(['gathering', 'siege-warfare']);
    grantTestResourceAccess(state, 'ai-1', ['stone']);
    grantStoneStock(state);
    withResearch(state);
    const civ = owned(state.civilizations, 'ai-1');
    const second = { ...fixtureValue(state.cities['city-a']), id: 'city-b', productionQueue: [] as string[] };
    second.position = { q: fixtureValue(second.position).q + 6, r: fixtureValue(second.position).r };
    state.cities['city-b'] = second;
    fixtureValue(civ).cities.push('city-b');

    const { state: after, report } = applyAIProductionWithReport(state, 'ai-1', [demand('siege')], calm);
    const queued = ['city-a', 'city-b'].filter(id => fixtureValue(after.cities[id]).productionQueue.length > 0);
    expect(queued).toHaveLength(1);
    const other = ['city-a', 'city-b'].find(id => !queued.includes(id))!;
    expect(fixtureValue(after.cities[other]).idleProduction).toBe('science');
    expect(Object.keys(report.converted)).toEqual([other]);
  });

  it('leaves an already queued city untouched, even one carrying a dormant idle mode', () => {
    const state = setupMatureState();
    withResearch(state);
    state.cities['city-a'] = { ...setIdleProduction(fixtureValue(state.cities['city-a']), 'gold'), productionQueue: ['library'] };
    const after = applyAIProduction(state, 'ai-1', [], calm);
    expect(after).toBe(state);
  });

  it('a dormant idle mode earns nothing while a queue is active (no double credit)', () => {
    const state = setupMatureState();
    withResearch(state);
    const dormant = workingStateOf(state);
    dormant.cities['city-a'] = { ...setIdleProduction(fixtureValue(dormant.cities['city-a']), 'gold'), productionQueue: ['library'] };
    const plain = workingStateOf(state);
    plain.cities['city-a'] = { ...fixtureValue(plain.cities['city-a']), productionQueue: ['library'] };
    expect(fixtureValue(processTurn(dormant, new EventBus()).civilizations['ai-1']).gold)
      .toBe(fixtureValue(processTurn(plain, new EventBus()).civilizations['ai-1']).gold);
  });

  it('resumes ordinary construction when a candidate appears, with the conversion dormant', () => {
    const mature = setupMatureState();
    withResearch(mature);
    const converted = applyAIProduction(mature, 'ai-1', [], calm);
    expect(fixtureValue(converted.cities['city-a']).idleProduction).toBe('science');

    const reopened = structuredClone(converted);
    owned(reopened.cities, 'city-a').buildings = [];
    const resumed = applyAIProduction(reopened, 'ai-1', [], calm);
    expect(fixtureValue(resumed.cities['city-a']).productionQueue.length).toBe(1);
  });

  it('re-chooses the mode when conditions change, and is idempotent otherwise', () => {
    const state = setupMatureState();
    withResearch(state);
    const once = workingStateOf(applyAIProduction(state, 'ai-1', [], calm));
    expect(applyAIProduction(once, 'ai-1', [], calm)).toBe(once);
    strain(once);
    expect(fixtureValue(applyAIProduction(once, 'ai-1', [], calm).cities['city-a']).idleProduction).toBe('gold');
  });

  it('is deterministic and leaves the input state untouched', () => {
    const state = setupMatureState();
    withResearch(state);
    const snapshot = structuredClone(state);
    const a = applyAIProduction(state, 'ai-1', [], calm);
    const b = applyAIProduction(state, 'ai-1', [], calm);
    expect(a).toEqual(b);
    expect(state).toEqual(snapshot);
  });

  it('never touches human-owned or other civs\' cities', () => {
    const state = setupMatureState();
    withResearch(state);
    const humanId = Object.keys(state.civilizations).find(id => id !== 'ai-1')!;
    const humanCityIds = fixtureValue(state.civilizations[humanId]).cities;
    const after = applyAIProduction(state, 'ai-1', [], calm);
    for (const id of humanCityIds) expect(after.cities[id]).toBe(state.cities[id]);
  });

  it('survives a JSON save/reload round trip unchanged (no schema change)', () => {
    const state = setupMatureState();
    withResearch(state);
    const after = applyAIProduction(state, 'ai-1', [], calm);
    const reloaded = JSON.parse(JSON.stringify(after)) as GameState;
    expect(fixtureValue(reloaded.cities['city-a']).idleProduction).toBe('science');
    expect(applyAIProduction(reloaded, 'ai-1', [], calm)).toEqual(reloaded);
  });
});
