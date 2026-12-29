import type { WorkingState } from '@/core/working-state';
import { draftOf } from '@/kernel/immutability';
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { postScouts, startRecoveryJourneys, startSideSettlerJourney, stationHomeGuards } from '@/engine/ai/ai-standing-journeys';
import { createNewGame } from '@/engine/setup/game-state';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { hexKey, mapDistance, mapHexesInRange, mapNeighbors } from '@/kernel/hex-utils';
import { EventBus } from '@/kernel/event-bus';
import { createUnit } from '@/domain/units/unit-creation.commands';
import type { HexCoord, UnitLandSupplyStatus } from '@/core/types';
import { createLastSeenTilePresentation } from '@/domain/visibility/last-seen.queries';
import { owned, ownedDiplomacy } from '../../helpers/owned-state';

describe('startRecoveryJourneys (#1934)', () => {
  function recoveryState(): { state: WorkingState; civId: string; city: HexCoord; field: HexCoord } {
    const state = createNewGame(undefined, 'recovery-journey', 'small');
    const civ = owned(state.civilizations, 'ai-1');
    const anchor = civ.units.map(id => state.units[id]).find(Boolean)!.position;
    for (const coord of mapHexesInRange(state.map, anchor, 6)) {
      owned(state, 'map').tiles[hexKey(coord)] = { ...draftOf(state.map.tiles[hexKey(coord)]!), terrain: 'grassland', owner: null, wonder: null };
      owned(civ, 'visibility').tiles[hexKey(coord)] = 'visible';
    }
    for (const id of Object.keys(state.units)) {
      if (mapDistance(state.map, state.units[id]!.position, anchor) <= 6 || state.units[id]!.owner === civ.id) delete state.units[id];
    }
    civ.units = [];
    const city = foundCity(civ.id, anchor, state.map, state.idCounters);
    state.cities[city.id] = city;
    civ.cities = [city.id];
    const field = mapHexesInRange(state.map, anchor, 4)
      .filter(coord => mapDistance(state.map, coord, anchor) === 4)
      .sort((left, right) => hexKey(left).localeCompare(hexKey(right)))[0]!;
    return { state, civId: civ.id, city: anchor, field };
  }
  const supply = (state: UnitLandSupplyStatus['state']): UnitLandSupplyStatus =>
    ({ state, hostileUnsupportedTurns: 5, suppliedTurnsSinceRecovery: 0 });
  const place = (state: WorkingState, civId: string, id: string, position: HexCoord, landSupply: UnitLandSupplyStatus) => {
    state.units[id] = { ...createUnit('warrior', civId, position, state.idCounters), id, health: 37, landSupply };
    owned(state.civilizations, civId).units.push(id);
  };

  it('walks a recovering unit that cannot heal where it stands home to its city', () => {
    // lh-hotseat-medium: a warrior at 37 health in severe supply stood beside the city ai-2 was besieging. Below the
    // retreat line no plan takes it, and out of supply it never heals, so it held the only approach for 150 rounds.
    const { state, civId, city, field } = recoveryState();
    place(state, civId, 'wounded', field, supply('severe'));

    const { state: next, journeyingUnitIds } = startRecoveryJourneys(state, civId, new Set(['wounded']));

    expect(next.units['wounded']!.automation).toEqual({ mode: 'journey', destination: city });
    expect([...journeyingUnitIds]).toEqual(['wounded']);
  });

  it('leaves a recovering unit that heals where it stands, and a unit that is not recovering', () => {
    const { state, civId, field } = recoveryState();
    place(state, civId, 'resting', field, supply('full'));
    place(state, civId, 'healthy', mapNeighbors(state.map, field)[0]!, supply('severe'));

    const { state: next, journeyingUnitIds } = startRecoveryJourneys(state, civId, new Set(['resting']));

    expect(next.units['resting']!.automation).toBeUndefined();
    expect(next.units['healthy']!.automation).toBeUndefined();
    expect(journeyingUnitIds.size).toBe(0);
  });

  it('keeps a journey already under way', () => {
    const { state, civId, field } = recoveryState();
    place(state, civId, 'walking', field, supply('severe'));
    const elsewhere = mapNeighbors(state.map, field)[0]!;
    state.units['walking'] = { ...state.units['walking']!, automation: { mode: 'journey', destination: elsewhere } };

    const { state: next } = startRecoveryJourneys(state, civId, new Set(['walking']));

    expect(next.units['walking']!.automation).toEqual({ mode: 'journey', destination: elsewhere });
  });
});

describe('stationHomeGuards (#1704, #1934)', () => {
  it('keeps a city\'s only soldier in it at war, where at peace it roams (#1934)', () => {
    // lh-veteran-small: the unit kept roaming walked out of the civ's last guarded city in a war.
    const state = createNewGame(undefined, 'home-guard-war', 'small');
    const civ = owned(state.civilizations, 'ai-1');
    const anchor = civ.units.map(id => state.units[id]).find(Boolean)!.position;
    for (const id of Object.keys(state.units)) {
      if (state.units[id]!.owner !== 'player' || mapDistance(state.map, state.units[id]!.position, anchor) <= 10) delete state.units[id];
    }
    civ.units = [];
    const city = foundCity(civ.id, anchor, state.map, state.idCounters);
    state.cities[city.id] = city;
    civ.cities = [city.id];
    state.units['guard'] = { ...createUnit('warrior', civ.id, anchor, state.idCounters), id: 'guard' };
    civ.units.push('guard');

    expect(stationHomeGuards(state, civ.id, new Set()).guardUnitIds.has('guard')).toBe(false);
    ownedDiplomacy(civ).atWarWith = ['player'];
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = [civ.id];
    expect(stationHomeGuards(state, civ.id, new Set()).guardUnitIds.has('guard')).toBe(true);
  });

  it('calls an exploring scout back into an empty city at war, and lets it roam at peace (#2570)', () => {
    const state = createNewGame(undefined, 'scout-watch', 'small');
    const civ = owned(state.civilizations, 'ai-1');
    const anchor = civ.units.map(id => state.units[id]).find(Boolean)!.position;
    for (const id of Object.keys(state.units)) {
      if (mapDistance(state.map, state.units[id]!.position, anchor) <= 10 || state.units[id]!.owner === civ.id) delete state.units[id];
    }
    const city = foundCity(civ.id, anchor, state.map, state.idCounters);
    state.cities[city.id] = city;
    civ.cities = [city.id];
    state.units['scout'] = {
      ...createUnit('scout', civ.id, anchor, state.idCounters), id: 'scout', automation: { mode: 'auto-explore', startedTurn: 1, lastTargets: [] },
    };
    civ.units = ['scout'];

    expect(postScouts(state, civ.id, new Set(), new EventBus())).toEqual({ state, watchingUnitIds: new Set() });
    ownedDiplomacy(civ).atWarWith = ['player'];
    const posted = postScouts(state, civ.id, new Set(), new EventBus());
    expect(posted.watchingUnitIds).toEqual(new Set(['scout']));
    expect(posted.state.units['scout']).toMatchObject({ position: anchor, automation: undefined });
  });

  it('sends a guard that has a way to the city, not a nearer one with none', () => {
    // lh-veteran-small: ai-1's nearest free warriors had no way to their cities but through a neighbour's closed
    // territory. Each was ordered there, refused and ordered again, every round for the rest of the campaign.
    const state = createNewGame(undefined, 'home-guard-reach', 'small');
    const civ = owned(state.civilizations, 'ai-1');
    const anchor = civ.units.map(id => state.units[id]).find(Boolean)!.position;
    for (const coord of mapHexesInRange(state.map, anchor, 6)) {
      owned(state, 'map').tiles[hexKey(coord)] = { ...draftOf(state.map.tiles[hexKey(coord)]!), terrain: 'grassland', owner: null, wonder: null };
      owned(civ, 'visibility').tiles[hexKey(coord)] = 'visible';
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
      owned(state, 'map').tiles[hexKey(coord)] = { ...draftOf(state.map.tiles[hexKey(coord)]!), terrain: 'ocean' };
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

  it('sends no guard into a city another civ\'s unit stands in, and still guards the next one', () => {
    // lh-veteran-large: another civ's missionary stood in ai-2's empty city. The guard's walk there was refused at the
    // city tile and ordered again every round until the missionary left. The other empty city still gets its guard.
    const state = createNewGame(undefined, 'home-guard-held', 'small');
    const civ = owned(state.civilizations, 'ai-1');
    const anchor = civ.units.map(id => state.units[id]).find(Boolean)!.position;
    for (const id of Object.keys(state.units)) {
      if (mapDistance(state.map, state.units[id]!.position, anchor) <= 8 || state.units[id]!.owner === civ.id) {
        delete state.units[id];
      }
    }
    civ.units = [];
    for (const coord of mapHexesInRange(state.map, anchor, 8)) {
      owned(state, 'map').tiles[hexKey(coord)] = { ...draftOf(state.map.tiles[hexKey(coord)]!), terrain: 'grassland', owner: null, wonder: null };
      owned(civ, 'visibility').tiles[hexKey(coord)] = 'visible';
    }
    const second = mapHexesInRange(state.map, anchor, 5)
      .filter(coord => mapDistance(state.map, coord, anchor) === 5)
      .sort((left, right) => hexKey(left).localeCompare(hexKey(right)))[0]!;
    const capital = foundCity(civ.id, anchor, state.map, state.idCounters);
    const other = foundCity(civ.id, second, state.map, state.idCounters);
    state.cities[capital.id] = capital;
    state.cities[other.id] = other;
    civ.cities = [capital.id, other.id];
    state.units['visitor'] = { ...createUnit('missionary', 'player', anchor, state.idCounters), id: 'visitor' };
    const between = mapHexesInRange(state.map, anchor, 3)
      .filter(coord => mapDistance(state.map, coord, anchor) === 3)
      .sort((left, right) => hexKey(left).localeCompare(hexKey(right)))[0]!;
    for (const id of ['guard', 'guard-2', 'roamer']) {
      state.units[id] = { ...createUnit('warrior', civ.id, between, state.idCounters), id };
      civ.units.push(id);
    }

    const { state: next } = stationHomeGuards(state, civ.id, new Set());

    const destinations = civ.units.flatMap(id => {
      const automation = next.units[id]!.automation;
      return automation?.mode === 'journey' ? [hexKey(automation.destination)] : [];
    });
    expect(destinations).not.toContain(hexKey(capital.position));
    expect(destinations).toContain(hexKey(other.position));
  });

  it('walks a guard only as far as its civ can see toward a city out of sight', () => {
    // lh-standard-small: ai-1's hound was sent home across land ai-1 remembered from fog. A camp or city had closed
    // the way since, so the journey was refused before the hound moved, it never saw why, and it was sent again every
    // round. Like a scout, the guard walks the part of the way its civ can see and plans again from there.
    const state = createNewGame(undefined, 'home-guard-sight', 'small');
    const civ = owned(state.civilizations, 'ai-1');
    const anchor = civ.units.map(id => state.units[id]).find(Boolean)!.position;
    for (const id of Object.keys(state.units)) {
      if (mapDistance(state.map, state.units[id]!.position, anchor) <= 8 || state.units[id]!.owner === civ.id) {
        delete state.units[id];
      }
    }
    civ.units = [];
    for (const coord of mapHexesInRange(state.map, anchor, 8)) {
      owned(state, 'map').tiles[hexKey(coord)] = { ...draftOf(state.map.tiles[hexKey(coord)]!), terrain: 'grassland', owner: null, wonder: null };
    }
    const city = foundCity(civ.id, anchor, state.map, state.idCounters);
    state.cities[city.id] = city;
    civ.cities = [city.id];
    const far = mapHexesInRange(state.map, anchor, 6)
      .filter(coord => mapDistance(state.map, coord, anchor) === 6)
      .sort((left, right) => hexKey(left).localeCompare(hexKey(right)))[0]!;
    owned(civ, 'visibility').tiles = {};
    owned(civ, 'visibility').lastSeen = {};
    for (const coord of mapHexesInRange(state.map, anchor, 8)) {
      const key = hexKey(coord);
      const inSight = mapDistance(state.map, coord, far) <= 2 || mapDistance(state.map, coord, anchor) <= 1;
      owned(civ, 'visibility').tiles[key] = inSight ? 'visible' : 'fog';
      if (!inSight) owned(civ, 'visibility').lastSeen![key] = draftOf(createLastSeenTilePresentation(state, civ.id, state.map.tiles[key]!));
    }
    for (const id of ['walker', 'walker-2']) {
      state.units[id] = { ...createUnit('warrior', civ.id, far, state.idCounters), id };
      civ.units.push(id);
    }

    const { state: next } = stationHomeGuards(state, civ.id, new Set());

    const automation = next.units['walker']!.automation;
    expect(automation?.mode).toBe('journey');
    const destination = automation?.mode === 'journey' ? automation.destination : far;
    expect(hexKey(destination)).not.toBe(hexKey(city.position));
    expect(civ.visibility.tiles[hexKey(destination)]).toBe('visible');
    expect(mapDistance(state.map, destination, anchor)).toBeLessThan(mapDistance(state.map, far, anchor));
  });

  it('sends a settler only as far as its civ can see toward a site out of sight', () => {
    // lh-standard-small: ai-2's settler was sent from its city to a side site across land ai-2 remembered from fog. The
    // way had closed since, so the journey was refused before the settler moved, and it was sent again every round.
    const state = createNewGame(undefined, 'settler-sight', 'small');
    const civ = owned(state.civilizations, 'ai-1');
    const anchor = civ.units.map(id => state.units[id]).find(Boolean)!.position;
    for (const id of Object.keys(state.units)) {
      if (mapDistance(state.map, state.units[id]!.position, anchor) <= 8 || state.units[id]!.owner === civ.id) {
        delete state.units[id];
      }
    }
    for (const coord of mapHexesInRange(state.map, anchor, 8)) {
      owned(state, 'map').tiles[hexKey(coord)] = { ...draftOf(state.map.tiles[hexKey(coord)]!), terrain: 'grassland', owner: null, wonder: null };
    }
    const site = mapHexesInRange(state.map, anchor, 6)
      .filter(coord => mapDistance(state.map, coord, anchor) === 6)
      .sort((left, right) => hexKey(left).localeCompare(hexKey(right)))[0]!;
    owned(civ, 'visibility').tiles = {};
    owned(civ, 'visibility').lastSeen = {};
    for (const coord of mapHexesInRange(state.map, anchor, 8)) {
      const key = hexKey(coord);
      const inSight = mapDistance(state.map, coord, anchor) <= 2;
      owned(civ, 'visibility').tiles[key] = inSight ? 'visible' : 'fog';
      if (!inSight) owned(civ, 'visibility').lastSeen![key] = draftOf(createLastSeenTilePresentation(state, civ.id, state.map.tiles[key]!));
    }
    state.units['settler'] = { ...createUnit('settler', civ.id, anchor, state.idCounters), id: 'settler' };
    civ.units = ['settler'];

    const next = startSideSettlerJourney(state, civ.id, { unitId: 'settler', destination: site });

    const automation = next.units['settler']!.automation;
    expect(automation?.mode).toBe('journey');
    const destination = automation?.mode === 'journey' ? automation.destination : anchor;
    expect(civ.visibility.tiles[hexKey(destination)]).toBe('visible');
    expect(hexKey(destination)).not.toBe(hexKey(anchor));
    expect(mapDistance(state.map, destination, site)).toBeLessThan(mapDistance(state.map, anchor, site));
  });

  it('is the only AI module that gives a unit the journey order', () => {
    // #1934: three AI journey writers (scouts, home guards, settlers) each had to learn on its own not to send a unit
    // past what its civ can see. A new writer goes through this module, which walks only the leg in sight.
    const aiDir = join(process.cwd(), 'src', 'engine', 'ai');
    const writers = readdirSync(aiDir, { recursive: true, encoding: 'utf8' })
      .filter(file => file.endsWith('.ts'))
      .filter(file => /mode:\s*['"]journey['"]/.test(readFileSync(join(aiDir, file), 'utf8')));
    expect(writers).toEqual(['ai-standing-journeys.ts']);
  });
});
