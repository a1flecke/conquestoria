import { owned } from '../../helpers/owned-state';
import { describe, it, expect } from 'vitest';
import { chooseWarGarrisons, planHomeGuardStations, planScoutWatch } from '@/engine/ai/ai-home-guard';
import type { HomeGuardWorld } from '@/engine/ai/ai-home-guard';

/**
 * #1704 (A2): the home guard is the decision layer that keeps a land combat
 * unit standing in each AI city. All generated maps wrap horizontally, so
 * "nearest free unit" must be measured across the seam.
 */
function makeGuardWorld(wrapsHorizontally: boolean): HomeGuardWorld {
  return {
    map: { width: 20, wrapsHorizontally },
    civilizations: {
      'civ-1': { cities: ['city-unguarded'], units: ['guard-middle', 'guard-seam'] },
    },
    cities: {
      'city-unguarded': { id: 'city-unguarded', owner: 'civ-1', position: { q: 2, r: 5 } },
    },
    units: {
      // Seam-adjacent: raw distance 16 from the city, wrapped distance 4.
      'guard-seam': { type: 'warrior', position: { q: 18, r: 5 } },
      // Actually farther: raw distance 8, wrapped distance 8.
      'guard-middle': { type: 'warrior', position: { q: 10, r: 5 } },
    },
  };
}

describe('planHomeGuardStations (#1704 A2)', () => {
  it('sends the guard nearest across the wrap seam, not the one far around the map', () => {
    const result = planHomeGuardStations(makeGuardWorld(true), 'civ-1', new Set());
    expect(result.orders).toEqual([{ unitId: 'guard-seam', cityId: 'city-unguarded' }]);
  });

  it('on a non-wrapping map the straight-line nearest guard still wins', () => {
    const result = planHomeGuardStations(makeGuardWorld(false), 'civ-1', new Set());
    expect(result.orders).toEqual([{ unitId: 'guard-middle', cityId: 'city-unguarded' }]);
  });

  it('keeps one unit roaming instead of garrisoning the last free guard', () => {
    const world: HomeGuardWorld = {
      map: { width: 20, wrapsHorizontally: true },
      civilizations: {
        'civ-1': { cities: ['city-unguarded'], units: ['only-guard'] },
      },
      cities: {
        'city-unguarded': { id: 'city-unguarded', owner: 'civ-1', position: { q: 2, r: 5 } },
      },
      units: {
        'only-guard': { type: 'warrior', position: { q: 18, r: 5 } },
      },
    };
    const result = planHomeGuardStations(world, 'civ-1', new Set());
    expect(result.orders).toEqual([]);
  });

  it('sends the nearest guard that can reach the city, not the nearest one (#1934)', () => {
    // lh-veteran-small: ai-1's nearest free warriors could reach their cities only through a peaceful neighbour's
    // closed territory. Each was ordered there, refused, and ordered again, every round for the rest of the campaign.
    const world = makeGuardWorld(false);
    owned(world.civilizations, 'civ-1').units.push('guard-far');
    world.units['guard-far'] = { type: 'warrior', position: { q: 2, r: 15 } };
    const unreachable = new Set(['guard-middle']);
    const result = planHomeGuardStations(world, 'civ-1', new Set(), unitId => !unreachable.has(unitId));
    expect(result.orders).toEqual([{ unitId: 'guard-far', cityId: 'city-unguarded' }]);

    unreachable.add('guard-far');
    unreachable.add('guard-seam');
    expect(planHomeGuardStations(world, 'civ-1', new Set(), unitId => !unreachable.has(unitId)).orders).toEqual([]);
  });

  it('sends nobody the army has ordered this round, and counts one that stands in a city as its guard (#2308)', () => {
    const world = makeGuardWorld(false);
    owned(world.civilizations, 'civ-1').units.push('guard-far');
    world.units['guard-far'] = { type: 'warrior', position: { q: 2, r: 15 } };
    const plan = (ordered: string[]) => planHomeGuardStations(world, 'civ-1', new Set(), undefined, undefined, () => true, new Set(ordered));
    expect(plan(['guard-middle']).orders).toEqual([{ unitId: 'guard-far', cityId: 'city-unguarded' }]);
    expect(plan(['guard-middle', 'guard-seam', 'guard-far']).orders).toEqual([]);
    world.units['guard-seam'] = { type: 'warrior', position: { q: 2, r: 5 } };
    expect(plan(['guard-seam'])).toEqual({ stationedUnitIds: ['guard-seam'], orders: [] });
  });

  it('sends the unit kept roaming to a city an enemy can strike this turn (#2133)', () => {
    // lh-late-era-medium: ai-3's only soldier roamed seven tiles off while an ai-1 tank razed its new city. The roamer
    // finds the next city site; a city about to be struck needs it more. An unthreatened city still keeps it roaming.
    const world: HomeGuardWorld = {
      map: { width: 20, wrapsHorizontally: true },
      civilizations: {
        'civ-1': { cities: ['city-safe', 'city-struck'], units: ['only-guard'] },
      },
      cities: {
        'city-safe': { id: 'city-safe', owner: 'civ-1', position: { q: 2, r: 5 } },
        'city-struck': { id: 'city-struck', owner: 'civ-1', position: { q: 8, r: 5 } },
      },
      units: {
        'only-guard': { type: 'warrior', position: { q: 12, r: 5 } },
      },
    };
    const struck = (position: { q: number; r: number }) => position.q === 8;
    expect(planHomeGuardStations(world, 'civ-1', new Set(), () => true, () => false, struck).orders)
      .toEqual([{ unitId: 'only-guard', cityId: 'city-struck' }]);
    expect(planHomeGuardStations(world, 'civ-1', new Set(), () => true, () => false, () => false).orders).toEqual([]);
  });

  it('keeps the only unit in a city an enemy can strike this turn, instead of letting it roam (#2133)', () => {
    const world: HomeGuardWorld = {
      map: { width: 20, wrapsHorizontally: true },
      civilizations: { 'civ-1': { cities: ['city-struck'], units: ['only-guard'] } },
      cities: { 'city-struck': { id: 'city-struck', owner: 'civ-1', position: { q: 8, r: 5 } } },
      units: { 'only-guard': { type: 'warrior', position: { q: 8, r: 5 } } },
    };
    expect(planHomeGuardStations(world, 'civ-1', new Set(), () => true, () => false, () => true))
      .toEqual({ stationedUnitIds: ['only-guard'], orders: [] });
    expect(planHomeGuardStations(world, 'civ-1', new Set(), () => true, () => false, () => false).stationedUnitIds)
      .toEqual([]);
  });
});

describe('chooseWarGarrisons (#1934)', () => {
  // lh-veteran-small: at war, plans claimed every soldier and 30% of the AI's city-rounds had no defender in them.
  const world = (): HomeGuardWorld => ({
    map: { width: 20, wrapsHorizontally: true },
    civilizations: { 'civ-1': { cities: ['capital', 'port', 'empty'], units: ['tank', 'warrior', 'scout', 'aboard', 'field'] } },
    cities: {
      capital: { id: 'capital', owner: 'civ-1', position: { q: 2, r: 5 } },
      port: { id: 'port', owner: 'civ-1', position: { q: 8, r: 5 } },
      empty: { id: 'empty', owner: 'civ-1', position: { q: 14, r: 5 } },
    },
    units: {
      tank: { type: 'tank', position: { q: 2, r: 5 } },
      warrior: { type: 'warrior', position: { q: 2, r: 5 } },
      scout: { type: 'scout', position: { q: 8, r: 5 } },
      aboard: { type: 'warrior', position: { q: 8, r: 5 }, transportId: 'ship' },
      field: { type: 'warrior', position: { q: 13, r: 5 } },
    },
  });

  it('holds the weakest guard standing in each city, one per city', () => {
    expect([...chooseWarGarrisons(world(), 'civ-1')]).toEqual([['warrior', 'capital']]);
  });

  it('holds no scout, no unit aboard a ship and no unit outside a city', () => {
    const held = [...chooseWarGarrisons(world(), 'civ-1').keys()];
    expect(held).not.toContain('scout');
    expect(held).not.toContain('aboard');
    expect(held).not.toContain('field');
  });
});


describe('planScoutWatch (#2570)', () => {
  const at = (q: number, r: number) => ({ q, r });
  const watchWorld = (units: HomeGuardWorld['units'], cities = { near: at(4, 5), far: at(12, 5) }): HomeGuardWorld => ({
    map: { width: 20, wrapsHorizontally: false },
    civilizations: { 'civ-1': { cities: Object.keys(cities), units: Object.keys(units) } },
    cities: Object.fromEntries(Object.entries(cities).map(([id, position]) => [id, { id, owner: 'civ-1', position }])),
    units,
  });
  const watch = (world: HomeGuardWorld, taken: string[] = [], canReach = (_: string, __: { q: number; r: number }) => true, isHeld = () => false) =>
    planScoutWatch(world, 'civ-1', new Set(taken), canReach, isHeld);

  it('keeps a scout in the city it stands in, and sends the other to the other city', () => {
    const world = watchWorld({ roaming: { type: 'scout', position: at(7, 5) }, inside: { type: 'scout', position: at(4, 5) } });
    expect(watch(world)).toEqual([{ unitId: 'inside', cityId: 'near' }, { unitId: 'roaming', cityId: 'far' }]);
  });

  it('leaves the scout free where a soldier already stands in the city', () => {
    const world = watchWorld({ lookout: { type: 'scout', position: at(4, 5) }, soldier: { type: 'warrior', position: at(4, 5) } }, { near: at(4, 5), far: at(4, 5) });
    expect(watch(world)).toEqual([]);
  });

  it('sends the next nearest when the nearest has no way there', () => {
    const world = watchWorld({ island: { type: 'scout', position: at(5, 5) }, walker: { type: 'scout', position: at(8, 5) } });
    expect(watch(world, [], unitId => unitId !== 'island')).toEqual([{ unitId: 'walker', cityId: 'far' }]);
  });

  it('takes no scout another task has, none at sea, no soldier, and enters no city a foreign unit stands in', () => {
    expect(watch(watchWorld({ busy: { type: 'scout', position: at(4, 5) } }), ['busy'])).toEqual([]);
    expect(watch(watchWorld({ aboard: { type: 'scout', position: at(4, 5), transportId: 'boat' } }))).toEqual([]);
    expect(watch(watchWorld({ soldier: { type: 'warrior', position: at(5, 5) } }))).toEqual([]);
    expect(watch(watchWorld({ lookout: { type: 'scout', position: at(4, 5) } }), [], undefined, () => true)).toEqual([]);
  });
});
