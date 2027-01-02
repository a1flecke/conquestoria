import type { WorkingState } from '@/core/working-state';
import { owned } from '../helpers/owned-state';
import { fixtureValue } from '../helpers/fixture-value';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import type { Spy } from '@/core/types';
import { handOverCity } from '@/systems/city-handover';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { createSpyFromUnit } from '@/systems/espionage-spy-lifecycle';
import { resolveMajorCityCapture, transferCapturedCityOwnership } from '@/systems/city-capture-system';
import { canToggleGovernor, isCityGoverned } from '@/domain/governance/governor.queries';
import { assertNationalProjectUniqueness } from '@/engine/state-invariants/relationship-invariants';

function worldWithCity(): { state: WorkingState; cityId: string } {
  const state = createNewGame({ civType: 'rome', seed: 'city-handover', mapSize: 'small', opponentCount: 2, gameTitle: 't' });
  const anchor = state.units[fixtureValue(fixtureValue(state.civilizations['ai-1']).units[0])];
  const city = foundCity('ai-1', fixtureValue(anchor).position, state.map, state.idCounters);
  state.cities[city.id] = city;
  owned(state.civilizations, 'ai-1').cities.push(city.id);
  return { state, cityId: city.id };
}

function plantSpy(state: WorkingState, owner: string, spyId: string, cityId: string, status: Spy['status']): void {
  const { state: esp, spy } = createSpyFromUnit(fixtureValue(state.espionage![owner]), spyId, owner, 'spy_scout', spyId);
  const targeted = { ...spy, targetCivId: 'ai-1', targetCityId: cityId, infiltrationCityId: cityId };
  const assigned: Spy = status === 'on_mission'
    ? { ...targeted, status, currentMission: { type: 'scout_area', turnsRemaining: 1, turnsTotal: 1, targetCivId: 'ai-1', targetCityId: cityId } }
    : { ...targeted, status };
  state.espionage![owner] = {
    ...esp,
    spies: { ...esp.spies, [spy.id]: assigned },
  };
}

describe('handOverCity (#1934)', () => {
  it('moves the city\'s wonders and brings the new owner\'s spies home', () => {
    const { state, cityId } = worldWithCity();
    state.completedLegendaryWonders = { 'great-pyramid': { ownerId: 'ai-1', cityId, turnCompleted: 5 } };
    plantSpy(state, 'player', 'spy-stationed', cityId, 'stationed');

    const next = handOverCity(state, cityId, 'player');

    expect(fixtureValue(next.completedLegendaryWonders?.['great-pyramid']).ownerId).toBe('player');
    expect(fixtureValue(next.espionage!.player).spies['spy-stationed']).toMatchObject({
      status: 'cooldown', cooldownTurns: 5, targetCivId: null, targetCityId: null, infiltrationCityId: null,
    });
    expect(fixtureValue(fixtureValue(state.espionage!.player).spies['spy-stationed']).status).toBe('stationed');
  });

  it('leaves a third civ\'s spy to its owner\'s espionage turn, which tells that owner why it left', () => {
    const { state, cityId } = worldWithCity();
    plantSpy(state, 'ai-2', 'spy-third', cityId, 'on_mission');

    const next = handOverCity(state, cityId, 'player');

    expect(fixtureValue(fixtureValue(next.espionage!['ai-2']).spies['spy-third']).status).toBe('on_mission');
  });

  it('changes nothing for a city with no wonder and no spy of the new owner', () => {
    const { state, cityId } = worldWithCity();
    plantSpy(state, 'player', 'spy-idle', cityId, 'idle');
    expect(handOverCity(state, cityId, 'player')).toBe(state);
  });

  it('ends the governor assignment and lock when a city is captured and later recovered', () => {
    const { state, cityId } = worldWithCity();
    const defender = owned(state.civilizations, 'ai-1');
    defender.governorAssignments = { [cityId]: true, 'other-city': true };
    defender.governorAssignmentChangedTurn = { [cityId]: state.turn, 'other-city': state.turn };
    owned(state.civilizations, 'player').governorAssignments = { [cityId]: true };

    const occupied = resolveMajorCityCapture(state, cityId, 'player', 'occupy', state.turn).state;
    expect.soft(isCityGoverned(occupied, cityId)).toBe(false);
    expect.soft(occupied.civilizations['ai-1']?.governorAssignments).toEqual({ 'other-city': true });
    expect.soft(occupied.civilizations['ai-1']?.governorAssignmentChangedTurn).toEqual({ 'other-city': state.turn });

    const restored = transferCapturedCityOwnership(occupied, cityId, 'ai-1', state.turn);

    expect(restored.cities[cityId]?.owner).toBe('ai-1');
    expect.soft(isCityGoverned(restored, cityId)).toBe(false);
    expect(canToggleGovernor(restored, 'ai-1', cityId)).toBe(true);
    expect(state.civilizations['ai-1']?.governorAssignments?.[cityId]).toBe(true);
  });

  describe('a one-per-empire project in the queue that came with the city', () => {
    const PROJECT = 'tribal_muster_ground';

    /** The player builds the project at home; the city about to fall has it queued as well. */
    function bothBuildingIt(queue: string[]): { state: WorkingState; cityId: string; homeId: string } {
      const { state, cityId } = worldWithCity();
      const settler = state.units[fixtureValue(fixtureValue(state.civilizations.player).units[0])];
      const home = foundCity('player', fixtureValue(settler).position, state.map, state.idCounters);
      state.cities[home.id] = { ...home, productionQueue: [PROJECT] };
      owned(state.civilizations, 'player').cities.push(home.id);
      state.cities[cityId] = { ...fixtureValue(state.cities[cityId]), productionQueue: queue, productionProgress: 7 };
      return { state, cityId, homeId: home.id };
    }

    it('leaves it, with the work done on it, when the new owner is building it elsewhere', () => {
      const { state, cityId, homeId } = bothBuildingIt([PROJECT, 'warrior']);

      const next = resolveMajorCityCapture(state, cityId, 'player', 'occupy', state.turn).state;

      expect(next.cities[cityId]).toMatchObject({ owner: 'player', productionQueue: ['warrior'], productionProgress: 0 });
      expect(fixtureValue(next.cities[homeId]).productionQueue).toEqual([PROJECT]);
      assertNationalProjectUniqueness(next);
    });

    it('leaves it when the new owner has it already', () => {
      const { state, cityId, homeId } = bothBuildingIt(['warrior', PROJECT]);
      state.cities[homeId] = { ...fixtureValue(state.cities[homeId]), productionQueue: [], buildings: [PROJECT] };
      state.builtNationalProjects = { [`player:${PROJECT}`]: { civId: 'player', cityId: homeId, eraBuilt: 1 } };

      const next = handOverCity(state, cityId, 'player');

      // Only the head's work is stored, and the head stays.
      expect(next.cities[cityId]).toMatchObject({ productionQueue: ['warrior'], productionProgress: 7 });
    });

    it('goes on with it when the new owner has it nowhere else', () => {
      const { state, cityId, homeId } = bothBuildingIt([PROJECT]);
      state.cities[homeId] = { ...fixtureValue(state.cities[homeId]), productionQueue: ['warrior'] };

      const next = resolveMajorCityCapture(state, cityId, 'player', 'occupy', state.turn).state;

      expect(next.cities[cityId]).toMatchObject({ productionQueue: [PROJECT], productionProgress: 7 });
    });
  });

  it('is the only importer of the wonder transfer, so every ownership path hands over everything', () => {
    // A path that imported transferLegendaryWondersForCity directly would move the wonders and leave the new owner's
    // spies infiltrated in its own city. (architecture/ is owner-signed, so this pin lives here, not in module-rules.)
    const srcRoot = resolve(__dirname, '../../src');
    const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
      const full = resolve(dir, entry.name);
      return entry.isDirectory() ? walk(full) : /\.tsx?$/.test(entry.name) ? [full] : [];
    });
    const importers = walk(srcRoot)
      .filter(file => !file.includes('/domain/wonders/') && /\btransferLegendaryWondersForCity\b/.test(readFileSync(file, 'utf8')))
      .map(file => file.slice(srcRoot.length + 1))
      .sort();
    expect(importers).toEqual(['systems/city-handover.ts']);
  });
});
