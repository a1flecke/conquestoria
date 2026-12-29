import { draftOf, type Draft } from '@/kernel/immutability';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { GameMap, HexCoord, TerrainType } from '@/core/types';
import type { KnownMap } from '@/domain/visibility/actor-perception.types';
import { fullyKnown } from '../../helpers/known-map';
import {
  EXPANSION_SEARCH_RADIUS,
  getExpansionCitySoftCap,
  getKnownExpansionSites,
} from '@/engine/ai/ai-expansion-sites';
import { hexKey } from '@/kernel/hex-utils';
import { MAX_CULTURAL_TERRITORY_RADIUS } from '@/domain/cities/territory-claims.queries';
import { MIN_CITY_CENTER_DISTANCE } from '@/domain/world/city-sites.queries';

/** A flat known map. Only the tiles listed exist — absence models fog. */
function knownMap(
  tiles: Array<{ q: number; r: number; terrain: TerrainType }>,
  options: { wrapsHorizontally?: boolean; width?: number } = {},
): Draft<KnownMap> {
  return draftOf(fullyKnown({
    width: options.width ?? 40,
    height: 40,
    wrapsHorizontally: options.wrapsHorizontally ?? false,
    rivers: [],
    tiles: Object.fromEntries(tiles.map(tile => [
      hexKey({ q: tile.q, r: tile.r }),
      {
        coord: { q: tile.q, r: tile.r },
        terrain: tile.terrain,
        elevation: 0,
        resource: null,
        improvement: null,
        owner: null,
        hasRiver: false,
      },
    ])),
  } as unknown as GameMap));
}

/** A square-ish patch of one terrain, centred on (cq, cr). */
function patch(cq: number, cr: number, radius: number, terrain: TerrainType) {
  const out: Array<{ q: number; r: number; terrain: TerrainType }> = [];
  for (let q = cq - radius; q <= cq + radius; q++) {
    for (let r = cr - radius; r <= cr + radius; r++) out.push({ q, r, terrain });
  }
  return out;
}

const ORIGIN: HexCoord = { q: 0, r: 0 };

describe('getKnownExpansionSites', () => {
  it('returns a legal site outside MIN_CITY_CENTER_DISTANCE of every known city', () => {
    const map = knownMap(patch(0, 0, 8, 'grassland'));
    const sites = getKnownExpansionSites(map, [ORIGIN], [ORIGIN], 5);

    expect(sites.length).toBeGreaterThan(0);
    for (const site of sites) {
      expect(Math.abs(site.anchor.q) + Math.abs(site.anchor.r)).toBeGreaterThan(0);
    }
  });

  it('orders by score descending, then hexKey ascending', () => {
    const map = knownMap([
      ...patch(0, 0, 8, 'desert'),
      ...patch(6, 0, 2, 'grassland'),
    ]);
    const sites = getKnownExpansionSites(map, [ORIGIN], [ORIGIN], 10);

    for (let i = 1; i < sites.length; i++) {
      const previous = sites[i - 1]!;
      const current = sites[i]!;
      if (previous.score === current.score) {
        expect(hexKey(previous.anchor) < hexKey(current.anchor)).toBe(true);
      } else {
        expect(previous.score).toBeGreaterThan(current.score);
      }
    }
  });

  it('respects the limit', () => {
    const map = knownMap(patch(0, 0, 8, 'grassland'));
    expect(getKnownExpansionSites(map, [ORIGIN], [ORIGIN], 3)).toHaveLength(3);
  });

  it('prefers a grassland neighbourhood over a desert one', () => {
    const map = knownMap([
      ...patch(0, 0, 8, 'desert'),
      ...patch(5, 0, 2, 'grassland'),
    ]);
    const best = getKnownExpansionSites(map, [ORIGIN], [ORIGIN], 1)[0]!;
    const tile = map.tiles[hexKey(best.anchor)]!;

    expect(tile.terrain).toBe('grassland');
  });

  it('rejects a seam-adjacent site too close to a known city ACROSS the wrap', () => {
    // Width 10. A known city at q=1 and a candidate at q=9 are 2 apart across the
    // seam, well inside MIN_CITY_CENTER_DISTANCE=4 -- but 8 apart if you (wrongly)
    // use hexDistance. This test fails if cityDistance is not used.
    const map = knownMap(
      Array.from({ length: 10 }, (_, q) => ({ q, r: 0, terrain: 'grassland' as TerrainType })),
      { wrapsHorizontally: true, width: 10 },
    );
    const sites = getKnownExpansionSites(map, [{ q: 1, r: 0 }], [{ q: 1, r: 0 }], 20);

    expect(sites.map(site => site.anchor.q)).not.toContain(9);
  });

  it('never returns a tile failing the city-centre terrain rule', () => {
    const map = knownMap([
      ...patch(0, 0, 8, 'ocean'),
      ...patch(0, 0, 0, 'grassland'),
      { q: 6, r: 0, terrain: 'mountain' },
      { q: 6, r: 1, terrain: 'coast' },
    ]);
    const sites = getKnownExpansionSites(map, [ORIGIN], [ORIGIN], 20);

    for (const site of sites) {
      expect(['ocean', 'coast', 'mountain']).not.toContain(map.tiles[hexKey(site.anchor)]!.terrain);
    }
  });

  it('never returns a tile within MIN_CITY_CENTER_DISTANCE of a known city', () => {
    const map = knownMap(patch(0, 0, 8, 'grassland'));
    const sites = getKnownExpansionSites(map, [ORIGIN, { q: 6, r: 0 }], [ORIGIN], 50);

    for (const site of sites) {
      expect(hexKey(site.anchor)).not.toBe(hexKey({ q: 6, r: 0 }));
      expect(hexKey(site.anchor)).not.toBe(hexKey({ q: 5, r: 0 }));
    }
  });

  it('never returns a tile the civ can see is claimed territory, even with no known city near it', () => {
    // The city that owns (6,0) stands out of sight. Territory reaches at most
    // MAX_CULTURAL_TERRITORY_RADIUS from its city, which is inside MIN_CITY_CENTER_DISTANCE,
    // so a claimed tile is never a legal city site. Without this a settler walked to
    // (6,0), was refused, and was sent straight back to it every round (observer-seat
    // explorer campaign: 60+ rounds standing on the same rival-owned plains tile).
    const map = knownMap(patch(0, 0, 8, 'grassland'));
    for (const key of [hexKey({ q: 6, r: 0 }), hexKey({ q: 6, r: 1 })]) map.tiles[key]!.owner = 'ai-2';
    const sites = getKnownExpansionSites(map, [ORIGIN], [ORIGIN], 200);

    expect(sites.length).toBeGreaterThan(0);
    expect(sites.map(site => hexKey(site.anchor))).not.toContain(hexKey({ q: 6, r: 0 }));
    expect(sites.map(site => hexKey(site.anchor))).not.toContain(hexKey({ q: 6, r: 1 }));
  });

  it('never pins a site the civ can see is claimed territory', () => {
    const map = knownMap(patch(0, 0, 8, 'grassland'));
    map.tiles[hexKey({ q: 6, r: 0 })]!.owner = 'ai-2';
    const sites = getKnownExpansionSites(map, [ORIGIN], [ORIGIN], 1, false, { q: 6, r: 0 });

    expect(sites.map(site => hexKey(site.anchor))).not.toContain(hexKey({ q: 6, r: 0 }));
  });

  it('a claimed tile is never a legal city site: territory radius stays inside the founding distance', () => {
    expect(MAX_CULTURAL_TERRITORY_RADIUS).toBeLessThan(MIN_CITY_CENTER_DISTANCE);
  });

  it('never returns a tile absent from the known map, however good it would be', () => {
    // The perfect site at (6,0) is simply not in tiles -- the civ has not seen it.
    const map = knownMap([...patch(0, 0, 8, 'desert')].filter(t => !(t.q === 6 && t.r === 0)));
    const sites = getKnownExpansionSites(map, [ORIGIN], [ORIGIN], 50);

    expect(sites.map(site => hexKey(site.anchor))).not.toContain(hexKey({ q: 6, r: 0 }));
  });

  it('never returns a tile beyond EXPANSION_SEARCH_RADIUS of every anchor', () => {
    const map = knownMap(patch(0, 0, EXPANSION_SEARCH_RADIUS + 6, 'grassland'));
    const sites = getKnownExpansionSites(map, [ORIGIN], [ORIGIN], 500);

    for (const site of sites) {
      const ring = Math.max(
        Math.abs(site.anchor.q),
        Math.abs(site.anchor.r),
        Math.abs(site.anchor.q + site.anchor.r),
      );
      expect(ring).toBeLessThanOrEqual(EXPANSION_SEARCH_RADIUS);
    }
  });

  it('returns [] when there is no anchor', () => {
    expect(getKnownExpansionSites(knownMap(patch(0, 0, 8, 'grassland')), [], [], 5)).toEqual([]);
  });

  it('returns [] when no legal site exists', () => {
    const map = knownMap(patch(0, 0, 8, 'ocean'));
    expect(getKnownExpansionSites(map, [ORIGIN], [ORIGIN], 5)).toEqual([]);
  });

  describe('#1107 — needsCoastalAccess bonus', () => {
    // Site A (6,0): all-grassland radius-2 neighbourhood, not coastal. 19 tiles
    // * grassland(+3) = 57.
    // Site B (-6,0): plains radius-2 neighbourhood but its OWN immediate ring
    // includes one ocean tile, making it isPositionCoastal. 18 tiles * plains
    // (+2.5) + 1 tile * ocean(-2) = 43. So A outscores B on raw terrain alone.
    function biasMap(): Draft<KnownMap> {
      return knownMap([
        ...patch(0, 0, 8, 'desert'),
        ...patch(6, 0, 2, 'grassland'),
        ...patch(-6, 0, 2, 'plains'),
        { q: -5, r: 0, terrain: 'ocean' }, // immediate neighbour of (-6,0)
      ]);
    }

    it('does not change ranking when needsCoastalAccess is false (default)', () => {
      const sites = getKnownExpansionSites(biasMap(), [ORIGIN], [ORIGIN], 3);
      expect(hexKey(sites[0]!.anchor)).toBe(hexKey({ q: 6, r: 0 }));
    });

    it('promotes the genuinely coastal site when needsCoastalAccess is true', () => {
      const withoutBonus = getKnownExpansionSites(biasMap(), [ORIGIN], [ORIGIN], 3, false);
      expect(withoutBonus.map(s => hexKey(s.anchor))).not.toContain(hexKey({ q: -6, r: 0 }));

      const withBonus = getKnownExpansionSites(biasMap(), [ORIGIN], [ORIGIN], 3, true);
      expect(hexKey(withBonus[0]!.anchor)).toBe(hexKey({ q: -6, r: 0 }));
    });

    it('never promotes a coastal site inside MIN_CITY_CENTER_DISTANCE even with needsCoastalAccess', () => {
      // (3,0) is desert (city-centre legal) with an ocean neighbour at (3,-1),
      // so it IS coastal -- but only hexDistance 3 from the known city at ORIGIN,
      // inside MIN_CITY_CENTER_DISTANCE(4). Must never appear regardless of bonus.
      const map = knownMap([
        ...patch(0, 0, 8, 'desert'),
        { q: 3, r: -1, terrain: 'ocean' },
      ]);
      const sites = getKnownExpansionSites(map, [ORIGIN], [ORIGIN], 50, true);
      expect(sites.map(s => hexKey(s.anchor))).not.toContain(hexKey({ q: 3, r: 0 }));
    });

    it('has no effect on a civ that already has coastal access (needsCoastalAccess: false is the caller-supplied answer, not derived here)', () => {
      // getKnownExpansionSites itself is GameState-free -- it trusts whatever
      // needsCoastalAccess the caller passes. This test just pins that omitting
      // the argument entirely defaults to false (same as passing it explicitly).
      const withDefault = getKnownExpansionSites(biasMap(), [ORIGIN], [ORIGIN], 3);
      const withExplicitFalse = getKnownExpansionSites(biasMap(), [ORIGIN], [ORIGIN], 3, false);
      expect(withDefault).toEqual(withExplicitFalse);
    });
  });

  describe('pinnedAnchor (oscillation fix — keeps a committed target considered)', () => {
    it('includes the pinned site even when it would not make the top-N shortlist', () => {
      // Three DISTINCT grassland sites at (6,0), (-6,0), (0,6) all outscore a
      // lone desert site at (0,-6) -- with limit 3, the desert site would
      // normally be truncated away entirely.
      const map = knownMap([
        ...patch(0, 0, 8, 'desert'),
        ...patch(6, 0, 2, 'grassland'),
        ...patch(-6, 0, 2, 'grassland'),
        ...patch(0, 6, 2, 'grassland'),
      ]);
      const withoutPin = getKnownExpansionSites(map, [ORIGIN], [ORIGIN], 3);
      expect(withoutPin.map(s => hexKey(s.anchor))).not.toContain(hexKey({ q: 0, r: -6 }));

      const withPin = getKnownExpansionSites(map, [ORIGIN], [ORIGIN], 3, false, { q: 0, r: -6 });
      expect(withPin.map(s => hexKey(s.anchor))).toContain(hexKey({ q: 0, r: -6 }));
      // The pin is additive -- it does not push out any of the 3 genuinely
      // top-scoring sites.
      expect(withPin).toHaveLength(4);
    });

    it('does not duplicate the pinned site when it already made the shortlist', () => {
      const map = knownMap(patch(0, 0, 8, 'grassland'));
      const sites = getKnownExpansionSites(map, [ORIGIN], [ORIGIN], 3, false, { q: 6, r: 0 });
      const matches = sites.filter(s => hexKey(s.anchor) === hexKey({ q: 6, r: 0 }));
      expect(matches).toHaveLength(1);
    });

    it('never pins an illegal site (too close to a known city)', () => {
      const map = knownMap(patch(0, 0, 8, 'grassland'));
      const sites = getKnownExpansionSites(map, [ORIGIN], [ORIGIN], 50, false, { q: 1, r: 0 });
      expect(sites.map(s => hexKey(s.anchor))).not.toContain(hexKey({ q: 1, r: 0 }));
    });

    it('never pins a site absent from the known map', () => {
      const map = knownMap([...patch(0, 0, 8, 'desert')].filter(t => !(t.q === 6 && t.r === 0)));
      const sites = getKnownExpansionSites(map, [ORIGIN], [ORIGIN], 50, false, { q: 6, r: 0 });
      expect(sites.map(s => hexKey(s.anchor))).not.toContain(hexKey({ q: 6, r: 0 }));
    });
  });
});

// #1922: Babylon's six best-scoring sites lay across water from its cities, so the shortlist of three held no site a
// settler could walk to. Without a reachable site there was no expand candidate, no settler demand, and Babylon stayed
// at two cities for the whole game beside dozens of legal sites on its own continent.
describe('getKnownExpansionSites ranks a site on its own landmass before one across water (#1922)', () => {
  /** A desert home landmass around ORIGIN and a richer grassland island to the east, each tagged with its landmass. */
  function twoLandmasses(homeSites = true): Draft<KnownMap> {
    const home = [...patch(0, 0, 1, 'desert'), ...(homeSites ? patch(-5, 0, 1, 'desert') : [])];
    const island = patch(6, 0, 1, 'grassland');
    const map = knownMap([...home, ...island]);
    for (const tile of home) map.tiles[hexKey(tile)]!.regionKey = 'continent-home';
    for (const tile of island) map.tiles[hexKey(tile)]!.regionKey = 'island-far';
    return map;
  }

  it('shortlists a home site even when every site across water scores higher', () => {
    const map = twoLandmasses();
    const unranked = knownMap([...patch(0, 0, 1, 'desert'), ...patch(-5, 0, 1, 'desert'), ...patch(6, 0, 1, 'grassland')]);
    expect(map.tiles[hexKey(getKnownExpansionSites(unranked, [ORIGIN], [ORIGIN], 1)[0]!.anchor)]!.regionKey)
      .toBe('island-far');

    const sites = getKnownExpansionSites(map, [ORIGIN], [ORIGIN], 3);

    expect(sites.map(site => map.tiles[hexKey(site.anchor)]!.regionKey)).toEqual(['continent-home', 'continent-home', 'continent-home']);
  });

  it('still offers a site across water when its own landmass has none left', () => {
    const map = twoLandmasses(false);

    const sites = getKnownExpansionSites(map, [ORIGIN], [ORIGIN], 3);

    expect(sites.length).toBeGreaterThan(0);
    expect(sites.every(site => map.tiles[hexKey(site.anchor)]!.regionKey === 'island-far')).toBe(true);
  });
});

describe('getExpansionCitySoftCap', () => {
  it('returns 2 at expansionDrive 0 and 6 at 1', () => {
    expect(getExpansionCitySoftCap(0)).toBe(2);
    expect(getExpansionCitySoftCap(1)).toBe(6);
  });

  it('is monotonic in expansionDrive', () => {
    const caps = [0, 0.25, 0.5, 0.75, 1].map(drive => getExpansionCitySoftCap(drive));
    for (let i = 1; i < caps.length; i++) {
      expect(caps[i]!).toBeGreaterThanOrEqual(caps[i - 1]!);
    }
  });
});

describe('getKnownExpansionSites around held tiles (#1934)', () => {
  // Home land, a two-tile land bridge east, and good land past it. lh-veteran-medium: another civ's scout stood on the
  // only way across for 120 rounds and ai-1's settler waited behind it for a site past the bridge, while 59 legal
  // sites lay on its own side.
  const bridged = () => knownMap([
    ...patch(0, 0, 2, 'grassland'),
    { q: 3, r: 0, terrain: 'grassland' },
    { q: 4, r: 0, terrain: 'grassland' },
    ...patch(7, 0, 2, 'grassland'),
  ]);
  const pastBridge = (site: { anchor: HexCoord }) => site.anchor.q >= 5;

  it('offers sites past the bridge when no unit holds it', () => {
    const sites = getKnownExpansionSites(bridged(), [ORIGIN], [ORIGIN], 100, false, undefined, { hexKeys: new Set() });
    expect(sites.some(pastBridge)).toBe(true);
  });

  it('skips sites the civ can reach only through a tile another civ\'s unit holds', () => {
    const held = new Set([hexKey({ q: 3, r: 0 })]);
    const sites = getKnownExpansionSites(bridged(), [ORIGIN], [ORIGIN], 100, false, undefined, { hexKeys: held });
    expect(sites.length).toBeGreaterThan(0);
    expect(sites.some(pastBridge)).toBe(false);
  });

  it('keeps a site a held tile does not wall off, and never offers the held tile', () => {
    const held = new Set([hexKey({ q: 7, r: 0 })]);
    const sites = getKnownExpansionSites(bridged(), [ORIGIN], [ORIGIN], 100, false, undefined, { hexKeys: held });
    expect(sites.some(pastBridge)).toBe(true);
    expect(sites.some(site => hexKey(site.anchor) === hexKey({ q: 7, r: 0 }))).toBe(false);
  });

  it('measures the way from where the settlers stand, not from a city past the held tile', () => {
    // lh-veteran-medium: ai-1 had a city past the scout, so a site there still counted as reachable, and its settler
    // on the near side walked toward it for 170 rounds without moving.
    const held = new Set([hexKey({ q: 3, r: 0 })]);
    const farCity = { q: 8, r: 0 };
    const fromCities = getKnownExpansionSites(bridged(), [ORIGIN, farCity], [ORIGIN, farCity], 100, false, undefined,
      { hexKeys: held });
    expect(fromCities.some(pastBridge)).toBe(true);
    const fromSettler = getKnownExpansionSites(bridged(), [ORIGIN, farCity], [ORIGIN, farCity], 100, false, undefined,
      { hexKeys: held, walkFrom: [ORIGIN] });
    expect(fromSettler.length).toBeGreaterThan(0);
    expect(fromSettler.some(pastBridge)).toBe(false);
  });
});

describe('module purity', () => {
  it('never imports or references the GameState type', () => {
    // Purity is the contract, not a convention: a pure function over an
    // already-fog-bounded map cannot leak hidden information, because the
    // omniscient state is not in scope to read. Checked against CODE, not raw
    // text -- the module's own doc comment explains this contract in prose and
    // legitimately says the word "GameState" while doing so.
    const source = readFileSync('src/engine/ai/ai-expansion-sites.ts', 'utf8');
    const withoutComments = source
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    expect(withoutComments).not.toContain('GameState');
  });
});

describe('getExpansionCitySoftCap challenge scaling (#1956)', () => {
  it('leaves explorer and omitted challenge unchanged while adding +1 on standard and veteran', () => {
    for (const drive of [0, 0.5, 1]) {
      const base = getExpansionCitySoftCap(drive);
      expect(getExpansionCitySoftCap(drive, 'explorer')).toBe(base);
      expect(getExpansionCitySoftCap(drive, 'standard')).toBe(base + 1);
      expect(getExpansionCitySoftCap(drive, 'veteran')).toBe(base + 1);
    }
  });
});
