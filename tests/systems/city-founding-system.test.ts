import { draftOf } from '@/kernel/immutability';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, expect, it, vi } from 'vitest';
import { EventBus } from '@/kernel/event-bus';
import { createNewGame } from '@/engine/setup/game-state';
import type { GameState, HexCoord } from '@/core/types';
import { applyAutoRoadsForNewCity, foundCityInState } from '@/systems/city-founding-system';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { canFoundCityAt } from '@/domain/cities/founding-site.queries';
import { cityDistance } from '@/domain/cities/city-coords.queries';
import { hexKey } from '@/kernel/hex-utils';
import { tagLandmassRegions } from '@/domain/world/landmasses.commands';
import { owned, withOwnedState } from '../helpers/owned-state';

function getSettlerId(state: GameState, civId: string): string {
  const settlerId = fixtureValue(state.civilizations[civId]).units
    .find(unitId => state.units[unitId]?.type === 'settler');
  if (!settlerId) throw new Error(`missing settler for ${civId}`);
  return settlerId;
}

function findDistantLand(
  state: GameState,
  from: HexCoord,
  minimumDistance = 4,
): HexCoord {
  const tile = Object.values(state.map.tiles).find(candidate =>
    candidate.terrain !== 'ocean'
    && candidate.terrain !== 'coast'
    && candidate.terrain !== 'mountain'
    && cityDistance(candidate.coord, from, state.map) >= minimumDistance);
  if (!tile) throw new Error('missing distant land tile');
  return tile.coord;
}

function findFoundableLand(state: GameState): HexCoord {
  const tile = Object.values(state.map.tiles).find(candidate =>
    candidate.terrain !== 'ocean'
    && candidate.terrain !== 'coast'
    && candidate.terrain !== 'mountain'
    && canFoundCityAt(state, candidate.coord));
  if (!tile) throw new Error('missing foundable land tile');
  return tile.coord;
}

describe('foundCityInState', () => {
  it.each(['player', 'ai-1'])(
    'applies the same complete founding mutation for %s',
    civId => {
      const state = createNewGame(undefined, `founding-parity-${civId}`, 'small');
      const settlerId = getSettlerId(state, civId);
      const settlerPosition = { ...fixtureValue(state.units[settlerId]).position };
      const before = structuredClone(state);
      const bus = new EventBus();
      const founded = vi.fn();
      bus.on('city:founded', founded);

      const result = foundCityInState(state, settlerId, bus);
      const city = result.state.cities[result.cityId];

      expect(state).toEqual(before);
      expect(fixtureValue(city).owner).toBe(civId);
      expect(result.state.units[settlerId]).toBeUndefined();
      expect(fixtureValue(result.state.civilizations[civId]).units).not.toContain(settlerId);
      expect(fixtureValue(result.state.civilizations[civId]).cities).toContain(result.cityId);
      expect(fixtureValue(result.state.map.tiles[hexKey(settlerPosition)]).owner).toBe(civId);
      expect(Object.values(result.state.legendaryWonderProjects ?? {})
        .some(project => project.cityId === result.cityId && project.ownerId === civId))
        .toBe(true);
      expect(founded).toHaveBeenCalledOnce();
      expect(founded).toHaveBeenCalledWith({
        city: result.state.cities[result.cityId],
        founderId: civId,
      });
    },
  );

  it('clears near-defeat and emits recovery when founding restores a second city', () => {
    const state = createNewGame(undefined, 'founding-recovery', 'small');
    const civId = 'ai-1';
    const settlerId = getSettlerId(state, civId);
    const existingPosition = findDistantLand(
      state,
      fixtureValue(state.units[settlerId]).position,
    );
    const existing = foundCity(
      civId,
      existingPosition,
      state.map,
      state.idCounters,
    );
    state.cities[existing.id] = existing;
    owned(state.civilizations, civId).cities = [existing.id];
    owned(state.civilizations, civId).nearDefeat = true;
    const bus = new EventBus();
    const recovered = vi.fn();
    bus.on('civ:recovered-from-near-defeat', recovered);

    const result = foundCityInState(state, settlerId, bus);

    expect(fixtureValue(result.state.civilizations[civId]).cities).toHaveLength(2);
    expect(fixtureValue(result.state.civilizations[civId]).nearDefeat).toBe(false);
    expect(recovered).toHaveBeenCalledOnce();
    expect(recovered).toHaveBeenCalledWith({ civId });
  });

  it('does not emit recovery from a stale city roster entry', () => {
    const state = createNewGame(undefined, 'founding-stale-roster', 'small');
    const civId = 'ai-1';
    const settlerId = getSettlerId(state, civId);
    owned(state.civilizations, civId).cities = ['missing-city'];
    owned(state.civilizations, civId).nearDefeat = true;
    const bus = new EventBus();
    const recovered = vi.fn();
    bus.on('civ:recovered-from-near-defeat', recovered);

    const result = foundCityInState(state, settlerId, bus);

    expect(fixtureValue(result.state.civilizations[civId]).nearDefeat).toBe(true);
    expect(fixtureValue(result.state.civilizations[civId]).cities).toEqual([result.cityId]);
    expect(recovered).not.toHaveBeenCalled();
  });

  it('enforces canonical city spacing without consuming the settler', () => {
    const state = createNewGame(undefined, 'founding-spacing', 'small');
    const civId = 'player';
    const settlerId = getSettlerId(state, civId);
    const nearby = foundCity(
      civId,
      { ...fixtureValue(state.units[settlerId]).position },
      state.map,
      state.idCounters,
    );
    state.cities[nearby.id] = nearby;
    owned(state.civilizations, civId).cities = [nearby.id];
    const before = structuredClone(state);

    expect(() => foundCityInState(state, settlerId, new EventBus()))
      .toThrow('City cannot be founded here');
    expect(state).toEqual(before);
  });

  it('rejects an exhausted settler without mutating the input', () => {
    const state = createNewGame(undefined, 'founding-exhausted', 'small');
    const settlerId = getSettlerId(state, 'player');
    owned(state.units, settlerId).hasActed = true;
    const before = structuredClone(state);

    expect(() => foundCityInState(state, settlerId, new EventBus()))
      .toThrow('Settler has already acted');
    expect(state).toEqual(before);
  });

  it('rejects a settler aboard a transport without mutating the input', () => {
    const state = createNewGame(undefined, 'founding-cargo-settler', 'small');
    const settlerId = getSettlerId(state, 'player');
    owned(state.units, settlerId).transportId = 'missing-transport';
    const before = structuredClone(state);

    expect(() => foundCityInState(state, settlerId, new EventBus()))
      .toThrow('Settler cannot found a city while aboard a transport');
    expect(state).toEqual(before);
  });

  it('rejects a terminally eliminated owner without mutating the input', () => {
    const state = createNewGame(undefined, 'founding-eliminated-owner', 'small');
    const settlerId = getSettlerId(state, 'player');
    owned(state.civilizations, 'player').isEliminated = true;
    const before = structuredClone(state);

    expect(() => foundCityInState(state, settlerId, new EventBus()))
      .toThrow('Settler owner is not living');
    expect(state).toEqual(before);
  });

  it('emits one resettlement transition when a cityless civilization founds', () => {
    const state = createNewGame(undefined, 'founding-resettled', 'small');
    const civId = 'ai-1';
    const settlerId = getSettlerId(state, civId);
    const bus = new EventBus();
    const resettled = vi.fn();
    bus.on('civ:resettled', resettled);

    const result = foundCityInState(state, settlerId, bus);

    expect(fixtureValue(result.state.cities[result.cityId]).owner).toBe(civId);
    expect(resettled).toHaveBeenCalledOnce();
    expect(resettled).toHaveBeenCalledWith({ civId });
  });
});

describe('foundCityInState — colonial-charter founding production bonus', () => {
  function setUpTwoLandmassCiv(seed: string) {
    const state = createNewGame(undefined, seed, 'small');
    const civId = 'player';
    const settlerId = getSettlerId(state, civId);
    const settlerPosition = fixtureValue(state.units[settlerId]).position;
    fixtureValue(owned(state, 'map').tiles[hexKey(settlerPosition)]).regionKey = 'continent-new';

    const existingPosition = findDistantLand(state, settlerPosition);
    const existing = foundCity(civId, existingPosition, state.map, state.idCounters);
    fixtureValue(owned(state, 'map').tiles[hexKey(existing.position)]).regionKey = 'continent-home';
    state.cities[existing.id] = existing;
    owned(state.civilizations, civId).cities = [existing.id];

    return { state, civId, settlerId };
  }

  it('grants +5 production founding on a foreign landmass with colonial-charter', () => {
    const { state, settlerId } = setUpTwoLandmassCiv('founding-colonial-foreign');
    owned(owned(state.civilizations, 'player'), 'techState').completed.push('colonial-charter');

    const result = foundCityInState(state, settlerId, new EventBus());

    expect(fixtureValue(result.state.cities[result.cityId]).productionProgress).toBe(5);
  });

  it('does not grant the bonus founding on the home landmass', () => {
    const { state, settlerId } = setUpTwoLandmassCiv('founding-colonial-home');
    owned(owned(state.civilizations, 'player'), 'techState').completed.push('colonial-charter');
    const settlerPosition = fixtureValue(state.units[settlerId]).position;
    fixtureValue(owned(state, 'map').tiles[hexKey(settlerPosition)]).regionKey = 'continent-home';

    const result = foundCityInState(state, settlerId, new EventBus());

    expect(fixtureValue(result.state.cities[result.cityId]).productionProgress).toBe(0);
  });

  it('does not grant the bonus without colonial-charter researched', () => {
    const { state, settlerId } = setUpTwoLandmassCiv('founding-colonial-no-tech');

    const result = foundCityInState(state, settlerId, new EventBus());

    expect(fixtureValue(result.state.cities[result.cityId]).productionProgress).toBe(0);
  });

  it('does not grant the bonus for a second city on an already-owned foreign landmass', () => {
    const { state, civId, settlerId } = setUpTwoLandmassCiv('founding-colonial-second');
    owned(owned(state.civilizations, 'player'), 'techState').completed.push('colonial-charter');

    const firstResult = withOwnedState(foundCityInState(state, settlerId, new EventBus()));
    expect(fixtureValue(firstResult.state.cities[firstResult.cityId]).productionProgress).toBe(5);

    const secondPosition = findFoundableLand(firstResult.state);
    firstResult.state.units['second-settler'] = {
      id: 'second-settler', type: 'settler', owner: civId,
      position: secondPosition, movementPointsLeft: 2,
      health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false,
    };
    owned(firstResult.state.civilizations, civId).units.push('second-settler');
    fixtureValue(owned(firstResult.state, 'map').tiles[hexKey(secondPosition)]).regionKey = 'continent-new';

    const secondResult = foundCityInState(firstResult.state, 'second-settler', new EventBus());
    expect(fixtureValue(secondResult.state.cities[secondResult.cityId]).productionProgress).toBe(0);
  });

  // One continent crossing the horizontal seam: an ocean channel down the middle of the map leaves only the seam
  // joining the left and right edges. The real tagger decides the regions, so a seam-blind tagger fails this.
  function setUpSeamContinent(seed: string, wrapsHorizontally: boolean) {
    const state = createNewGame(undefined, seed, 'small');
    const civId = 'player';
    const { width } = state.map;
    const channel = Math.floor(width / 2);
    for (const tile of Object.values(owned(state, 'map').tiles)) {
      tile.terrain = Math.abs(tile.coord.q - channel) <= 1 ? 'ocean' : 'grassland';
      tile.wonder = null;
      tile.regionKey = undefined;
    }
    owned(state, 'map').wrapsHorizontally = wrapsHorizontally;
    owned(state, 'map').tiles = draftOf(tagLandmassRegions(state.map));

    const settlerId = getSettlerId(state, civId);
    owned(state.units, settlerId).position = { q: width - 3, r: 5 };
    const existing = foundCity(civId, { q: 2, r: 5 }, state.map, state.idCounters);
    state.cities[existing.id] = existing;
    owned(state.civilizations, civId).cities = [existing.id];
    owned(owned(state.civilizations, civId), 'techState').completed.push('colonial-charter');
    return { state, settlerId };
  }

  it('does not grant the bonus founding across the seam on the home continent', () => {
    const { state, settlerId } = setUpSeamContinent('founding-colonial-seam', true);

    const result = foundCityInState(state, settlerId, new EventBus());

    expect(fixtureValue(result.state.cities[result.cityId]).productionProgress).toBe(0);
  });

  it('control: without the wrap the far edge is a different landmass and earns the bonus', () => {
    const { state, settlerId } = setUpSeamContinent('founding-colonial-seam-flat', false);

    const result = foundCityInState(state, settlerId, new EventBus());

    expect(fixtureValue(result.state.cities[result.cityId]).productionProgress).toBe(5);
  });

  it('leaves the input state and idCounters completely unmutated without whole-state cloning (#1956)', () => {
    const { state, settlerId } = setUpSeamContinent('founding-immutability-no-clone', false);
    const beforeNextCityId = state.idCounters.nextCityId;
    const beforeCityCount = Object.keys(state.cities).length;
    const beforeCivCities = [...fixtureValue(state.civilizations.player).cities];

    const result = foundCityInState(state, settlerId, new EventBus());

    expect(state.idCounters.nextCityId).toBe(beforeNextCityId);
    expect(result.state.idCounters.nextCityId).toBe(beforeNextCityId + 1);
    expect(Object.keys(state.cities)).toHaveLength(beforeCityCount);
    expect(state.cities[result.cityId]).toBeUndefined();
    expect(state.units[settlerId]?.id).toBe(settlerId);
    expect(result.state.units[settlerId]).toBeUndefined();
    expect(fixtureValue(state.civilizations.player).cities).toEqual(beforeCivCities);
    expect(fixtureValue(result.state.civilizations.player).cities).toContain(result.cityId);
  });

  it('applyAutoRoadsForNewCity clears in-progress roadTurnsLeft and roadOwner when laying a road', () => {
    const state = createNewGame(undefined, 'auto-road-clear-timer', 'small');
    for (const tile of Object.values(owned(state, 'map').tiles)) {
      tile.terrain = 'grassland';
      tile.hasRoad = false;
      tile.roadTurnsLeft = 0;
      tile.roadOwner = undefined;
      tile.owner = null;
    }
    const existing = foundCity('player', { q: 2, r: 2 }, state.map, state.idCounters);
    const created = foundCity('player', { q: 5, r: 2 }, state.map, state.idCounters);
    state.cities[existing.id] = existing;
    state.cities[created.id] = created;
    owned(state.civilizations, 'player').civType = 'rome';
    owned(state.civilizations, 'player').cities = [existing.id, created.id];
    owned(owned(state.civilizations, 'player'), 'techState').completed.push('road-building');
    const midTile = fixtureValue(owned(state, 'map').tiles['3,2']);
    midTile.roadTurnsLeft = 2;
    midTile.roadOwner = 'player';

    const result = applyAutoRoadsForNewCity(state, created.id);
    expect(result.roadTiles.length).toBeGreaterThan(0);
    for (const coord of result.roadTiles) {
      const tile = fixtureValue(result.state.map.tiles[hexKey(coord)]);
      expect(tile.hasRoad).toBe(true);
      expect(tile.roadTurnsLeft).toBe(0);
      expect(tile.roadOwner).toBeUndefined();
    }
  });

  it('rejects dead, non-finite-health, air-based, or non-finite-movement settlers in foundCityInState', () => {
    const base = setUpSeamContinent('founding-invalid-settler', false);
    const dead = structuredClone(base.state);
    owned(dead.units, base.settlerId).health = 0;
    expect(() => foundCityInState(dead, base.settlerId, new EventBus())).toThrow();

    const nanHp = structuredClone(base.state);
    owned(nanHp.units, base.settlerId).health = Number.NaN;
    expect(() => foundCityInState(nanHp, base.settlerId, new EventBus())).toThrow();

    const airBased = structuredClone(base.state);
    owned(airBased.units, base.settlerId).airBase = { kind: 'city', cityId: 'c1' };
    expect(() => foundCityInState(airBased, base.settlerId, new EventBus())).toThrow();

    const nanMp = structuredClone(base.state);
    owned(nanMp.units, base.settlerId).movementPointsLeft = Number.NaN;
    expect(() => foundCityInState(nanMp, base.settlerId, new EventBus())).toThrow();
  });
});
