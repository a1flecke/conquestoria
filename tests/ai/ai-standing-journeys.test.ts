import { describe, expect, it } from 'vitest';
import { stationHomeGuards } from '@/ai/ai-standing-journeys';
import { createNewGame } from '@/core/game-state';
import { foundCity } from '@/systems/city-system';
import { hexKey, mapDistance, mapHexesInRange, mapNeighbors } from '@/systems/hex-utils';
import { createUnit } from '@/systems/unit-lifecycle';
import type { HexCoord } from '@/core/types';

describe('stationHomeGuards (#1704, #1934)', () => {
  it('sends a guard that has a way to the city, not a nearer one with none', () => {
    // lh-veteran-small: ai-1's nearest free warriors had no way to their cities but through a neighbour's closed
    // territory. Each was ordered there, refused and ordered again, every round for the rest of the campaign.
    const state = createNewGame(undefined, 'home-guard-reach', 'small');
    const civ = state.civilizations['ai-1']!;
    const anchor = civ.units.map(id => state.units[id]).find(Boolean)!.position;
    for (const coord of mapHexesInRange(state.map, anchor, 6)) {
      state.map.tiles[hexKey(coord)] = { ...state.map.tiles[hexKey(coord)]!, terrain: 'grassland', owner: null, wonder: null };
      civ.visibility.tiles[hexKey(coord)] = 'visible';
    }
    for (const id of Object.keys(state.units)) {
      if (mapDistance(state.map, state.units[id]!.position, anchor) <= 6 || state.units[id]!.owner === civ.id) {
        delete state.units[id];
      }
    }
    civ.units = [];
    const city = foundCity(civ.id, anchor, state.map, state.idCounters);
    state.cities[city.id] = city;
    civ.cities = [city.id];
    // Two tiles away, but alone in the sea.
    const island = mapHexesInRange(state.map, anchor, 2).find(coord => mapDistance(state.map, coord, anchor) === 2)!;
    for (const coord of mapNeighbors(state.map, island)) {
      state.map.tiles[hexKey(coord)] = { ...state.map.tiles[hexKey(coord)]!, terrain: 'ocean' };
    }
    const far = mapHexesInRange(state.map, anchor, 4)
      .filter(coord => mapDistance(state.map, coord, anchor) === 4 && mapDistance(state.map, coord, island) >= 4)
      .sort((left, right) => hexKey(left).localeCompare(hexKey(right)))[0]!;
    const place = (id: string, position: HexCoord) => {
      state.units[id] = { ...createUnit('warrior', civ.id, position, state.idCounters), id };
      civ.units.push(id);
    };
    place('stranded', island);
    place('walker', far);
    // A third, beside it, stays free to roam (`HOME_GUARD_ROAMERS`); ties go to the unit id.
    place('walker-2', far);

    const { state: next } = stationHomeGuards(state, civ.id, new Set());
    expect(next.units['stranded']!.automation).toBeUndefined();
    expect(next.units['walker']!.automation).toEqual({ mode: 'journey', destination: city.position });
    expect(next.units['walker-2']!.automation).toBeUndefined();
  });
});
