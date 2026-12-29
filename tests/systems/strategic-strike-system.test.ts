import { fixtureValue } from '../helpers/fixture-value';
import { describe, it, expect } from 'vitest';
import type { City, Civilization, GameState, HexCoord, HexTile } from '@/core/types';
import {
  resolveStrategicStrike,
  getStrategicStrikeBlastRadiusPreview,
  getStrategicStrikePreviewEffect,
  STRIKE_BLAST_RADIUS,
} from '@/systems/strategic-strike-system';
import { hexKey } from '@/kernel/hex-utils';
import { hexesInRange } from '@/kernel/deterministic-hex-plane';

const ACTOR_CITY_POS: HexCoord = { q: -10, r: -10 };
const TARGET_POS: HexCoord = { q: 0, r: 0 };

const AT_PEACE = {
  relationships: {}, treaties: [], events: [], atWarWith: [], treacheryScore: 0,
  vassalage: { overlord: null, vassals: [], protectionScore: 0, protectionTimers: [], peakCities: 0, peakMilitary: 0 },
};
const attackerAtWar = { ...AT_PEACE, atWarWith: ['defender'] };
const defenderAtWar = { ...AT_PEACE, atWarWith: ['attacker'] };

function makeTile(coord: HexCoord, owner: string | null, overrides: Partial<HexTile> = {}): HexTile {
  return {
    coord, terrain: 'hills', elevation: 'lowland', resource: null, improvement: 'none',
    owner, improvementTurnsLeft: 0, hasRiver: false, wonder: null, ...overrides,
  };
}

function makeCiv(overrides: Partial<Civilization> = {}): Civilization {
  return {
    id: 'attacker', name: 'Attacker', color: '#fff', isHuman: true, civType: 'generic',
    cities: [], units: [], gold: 1000, visibility: { tiles: {}, lastSeen: {} }, score: 0,
    techState: { completed: [], currentResearch: null, researchQueue: [], researchProgress: 0, trackPriorities: {} as any },
    diplomacy: AT_PEACE,
    ...overrides,
  } as Civilization;
}

function makeCity(overrides: Partial<City> = {}): City {
  return {
    id: 'target', name: 'Target', owner: 'defender', position: TARGET_POS,
    population: 5, food: 0, foodNeeded: 20, buildings: [], productionQueue: [],
    productionProgress: 0, ownedTiles: [], workedTiles: [], focus: 'balanced', maturity: 'city',
    ...overrides,
  } as City;
}

// Owns every tile within radius 4 of the target city (so the blast-radius-3
// boundary test has both included and excluded tiles to check) plus the attacker's
// own silo-city tile far away. p1 (attacker) can see the target (visibility fixture
// below) and is at war with the defender; the defender is undefended (no garrison
// unit) unless a test overrides `units`.
function makeStrikeState(overrides: Partial<GameState> = {}): GameState {
  const tiles: Record<string, HexTile> = {};
  for (const coord of hexesInRange(TARGET_POS, 4)) {
    tiles[hexKey(coord)] = makeTile(coord, 'defender');
  }
  tiles[hexKey(ACTOR_CITY_POS)] = makeTile(ACTOR_CITY_POS, 'attacker');

  return {
    turn: 50, era: 10, currentPlayer: 'attacker', gameOver: false, winner: null,
    map: { width: 60, height: 60, tiles, wrapsHorizontally: false, rivers: [] },
    units: {},
    cities: {
      silo: { id: 'silo', name: 'Silo City', owner: 'attacker', position: ACTOR_CITY_POS, buildings: ['missile_silo'] } as any,
      target: makeCity(),
    },
    civilizations: {
      attacker: makeCiv({
        id: 'attacker', cities: ['silo'], strategicArsenal: 1, diplomacy: attackerAtWar,
        visibility: { tiles: { [hexKey(TARGET_POS)]: 'visible' as const }, lastSeen: {} },
      }),
      defender: makeCiv({ id: 'defender', name: 'Defender', gold: 1000, cities: ['target'], diplomacy: defenderAtWar }),
    },
    minorCivs: {}, techDiscoveries: {}, completedLegendaryWonders: {},
    legendaryWonderProjects: {}, legendaryWonderHistory: { races: {}, completions: {} },
    diplomacyState: { relationships: {} }, pirateState: null, tradeRoutes: {},
    espionage: {}, embargoes: [], defensiveLeagues: [],
    settings: { superweapons: 'on' } as any, tribalVillages: {}, discoveredWonders: {}, wonderDiscoverers: {},
    idCounters: { nextUnitId: 1, nextCityId: 1, nextRouteId: 1 },
    ...overrides,
  } as GameState;
}

describe('resolveStrategicStrike (#545 MR3 §7)', () => {
  it('legal strike against an undefended city: floors HP to 1, applies sack-equivalent gold loss, spends one warhead', () => {
    const state = makeStrikeState();
    const result = resolveStrategicStrike(state, 'attacker', 'target');
    if (!result.ok) throw new Error(`expected ok, got reason=${result.reason}`);
    expect(result.cityResult.outcome).toBe('damaged');
    expect(result.cityResult.newHp).toBe(1);
    expect(fixtureValue(result.state.cities.target).hp).toBe(1);
    // gold loss is applied by this resolver, not by cityResult.goldLost (see plan header).
    expect(result.cityResult.goldLost).toBe(0);
    expect(result.goldLost).toBe(150); // 1000 * 0.15
    expect(fixtureValue(result.state.civilizations.defender).gold).toBe(850);
    expect(fixtureValue(result.state.civilizations.attacker).strategicArsenal).toBe(0);
  });

  const garrisonUnit = (overrides: Record<string, unknown> = {}) => ({
    garrison: { id: 'garrison', type: 'warrior', owner: 'defender', position: TARGET_POS, health: 100, ...overrides } as any,
  });

  it.each([
    ['no defenses', [] as string[], [] as string[]],
    ['full late-game defenses', ['walls', 'star_fort', 'bunker'], ['fortification-engineering', 'professional-army']],
  ])('a garrisoned city with %s ends at half HP and loses half the gold (#2340)', (_label, buildings, techs) => {
    const base = makeStrikeState({ units: garrisonUnit() });
    const state = makeStrikeState({
      units: garrisonUnit(),
      cities: { ...base.cities, target: makeCity({ buildings }) },
      civilizations: {
        ...base.civilizations,
        defender: makeCiv({
          id: 'defender', name: 'Defender', gold: 1000, cities: ['target'], diplomacy: defenderAtWar,
          techState: { completed: techs, currentResearch: null, researchQueue: [], researchProgress: 0, trackPriorities: {} as any },
        }),
      },
    });

    const result = resolveStrategicStrike(state, 'attacker', 'target');

    if (!result.ok) throw new Error(`expected ok, got reason=${result.reason}`);
    expect(fixtureValue(result.state.cities.target).hp).toBe(50);
    expect(result.goldLost).toBe(75);
    expect(fixtureValue(result.state.civilizations.defender).gold).toBe(925);
    expect(fixtureValue(result.state.civilizations.attacker).strategicArsenal).toBe(0);
  });

  it('the garrison takes 50 damage, survives at 1 HP or more, and gives no kill reward (#2340)', () => {
    for (const [health, after] of [[100, 50], [30, 1]] as const) {
      const state = makeStrikeState({ units: garrisonUnit({ health }) });
      const result = resolveStrategicStrike(state, 'attacker', 'target');
      if (!result.ok) throw new Error(`expected ok, got reason=${result.reason}`);
      expect(fixtureValue(result.state.units.garrison).health).toBe(after);
      expect(result.garrison).toEqual({ unitId: 'garrison', hpLost: health - after, observedByActor: true });
      expect(fixtureValue(result.state.civilizations.attacker).generalProgress).toBeUndefined();
      expect(fixtureValue(state.units.garrison).health).toBe(health);
    }
  });

  it('never destroys the city, even at an era past the normal destruction threshold', () => {
    // Defender has exactly one city ('target') and era 12 is well past every
    // difficulty's citySiegeDestructionEra -- both conditions that would normally
    // reach resolveCitySiegeDamage's 'destroyed' branch. preventDestruction: true
    // intercepts before that branch is ever reached, regardless.
    const state = makeStrikeState({ era: 12 });
    const result = resolveStrategicStrike(state, 'attacker', 'target');
    if (!result.ok) throw new Error(`expected ok, got reason=${result.reason}`);
    expect(result.cityResult.outcome).not.toBe('destroyed');
    expect(fixtureValue(result.state.cities.target).hp).toBe(1);
  });

  it('rejects an illegal strike (no-arsenal) without touching state, reusing the MR2 legality resolver', () => {
    const state = makeStrikeState({
      civilizations: {
        ...makeStrikeState().civilizations,
        attacker: makeCiv({ id: 'attacker', cities: ['silo'], strategicArsenal: 0, diplomacy: attackerAtWar, visibility: { tiles: { [hexKey(TARGET_POS)]: 'visible' as const }, lastSeen: {} } }),
      },
    });
    const result = resolveStrategicStrike(state, 'attacker', 'target');
    expect(result).toEqual({ ok: false, reason: 'no-arsenal' });
  });

  it('rejects an illegal strike (not-at-war) — the hot-seat-accident guardrail', () => {
    const state = makeStrikeState({
      civilizations: {
        ...makeStrikeState().civilizations,
        attacker: makeCiv({ id: 'attacker', cities: ['silo'], strategicArsenal: 1, diplomacy: AT_PEACE, visibility: { tiles: { [hexKey(TARGET_POS)]: 'visible' as const }, lastSeen: {} } }),
      },
    });
    const result = resolveStrategicStrike(state, 'attacker', 'target');
    expect(result).toEqual({ ok: false, reason: 'not-at-war' });
  });

  it('rejects an unknown target city', () => {
    const result = resolveStrategicStrike(makeStrikeState(), 'attacker', 'nobody');
    expect(result).toEqual({ ok: false, reason: 'unknown-target-city' });
  });

  it('rejects with target-not-discovered when the target city has not been explored', () => {
    const state = makeStrikeState({
      civilizations: {
        ...makeStrikeState().civilizations,
        attacker: makeCiv({ id: 'attacker', cities: ['silo'], strategicArsenal: 1, diplomacy: attackerAtWar, visibility: { tiles: {}, lastSeen: {} } }),
      },
    });
    const result = resolveStrategicStrike(state, 'attacker', 'target');
    expect(result).toEqual({ ok: false, reason: 'target-not-discovered' });
  });

  it('rejects with no-eligible-platform when arsenal/war/discovery are satisfied but no platform is in range', () => {
    const state = makeStrikeState({
      cities: {
        // no silo/sub anywhere -- 'silo' city has no capability-granting building
        silo: { id: 'silo', name: 'Silo City', owner: 'attacker', position: ACTOR_CITY_POS, buildings: [] } as any,
        target: makeCity(),
      },
    });
    const result = resolveStrategicStrike(state, 'attacker', 'target');
    expect(result).toEqual({ ok: false, reason: 'no-eligible-platform' });
  });

  it('does not mutate the input state on a successful strike', () => {
    const state = makeStrikeState();
    resolveStrategicStrike(state, 'attacker', 'target');
    expect(fixtureValue(state.cities.target).hp).toBeUndefined();
    expect(fixtureValue(state.civilizations.defender).gold).toBe(1000);
    expect(fixtureValue(state.civilizations.attacker).strategicArsenal).toBe(1);
  });

  it('is deterministic -- identical input produces an identical result', () => {
    const state = makeStrikeState();
    const first = resolveStrategicStrike(state, 'attacker', 'target');
    const second = resolveStrategicStrike(state, 'attacker', 'target');
    expect(first).toEqual(second);
  });
});

describe('resolveStrategicStrike fallout (#545 MR3 §8)', () => {
  it('devastates the defender\'s owned tiles within blast radius 3, using standard devastationTurns (14)', () => {
    const state = makeStrikeState();
    const result = resolveStrategicStrike(state, 'attacker', 'target');
    if (!result.ok) throw new Error(`expected ok, got reason=${result.reason}`);

    const withinRadius3 = hexesInRange(TARGET_POS, 3).map(hexKey);
    expect(result.devastatedTileKeys.sort()).toEqual(withinRadius3.sort());
    for (const key of withinRadius3) {
      expect(fixtureValue(result.state.map.tiles[key]).devastatedUntilTurn).toBe(state.turn + 14);
    }
  });

  it('does not devastate tiles beyond blast radius 3 (boundary check)', () => {
    const state = makeStrikeState();
    const result = resolveStrategicStrike(state, 'attacker', 'target');
    if (!result.ok) throw new Error(`expected ok, got reason=${result.reason}`);

    const beyondRadius3 = hexesInRange(TARGET_POS, 4)
      .map(hexKey)
      .filter(key => !hexesInRange(TARGET_POS, 3).map(hexKey).includes(key));
    expect(beyondRadius3.length).toBeGreaterThan(0);
    for (const key of beyondRadius3) {
      expect(fixtureValue(result.state.map.tiles[key]).devastatedUntilTurn).toBeUndefined();
    }
  });

  it('never devastates a tile owned by another civ or unowned land, even within blast radius', () => {
    const enemyTilePos = hexesInRange(TARGET_POS, 2)[0]!;
    const state = makeStrikeState({
      map: {
        width: 60, height: 60, wrapsHorizontally: false, rivers: [],
        tiles: (() => {
          const base = makeStrikeState().map.tiles;
          const key = hexKey(enemyTilePos);
          return { ...base, [key]: { ...base[key]!, owner: 'someone-else' } };
        })(),
      },
    });
    const result = resolveStrategicStrike(state, 'attacker', 'target');
    if (!result.ok) throw new Error(`expected ok, got reason=${result.reason}`);
    expect(result.devastatedTileKeys).not.toContain(hexKey(enemyTilePos));
    expect(fixtureValue(result.state.map.tiles[hexKey(enemyTilePos)]).devastatedUntilTurn).toBeUndefined();
  });

  it('applies fallout unconditionally on a legal strike against a garrisoned city', () => {
    const state = makeStrikeState({
      units: { garrison: { id: 'garrison', type: 'warrior', owner: 'defender', position: TARGET_POS } as any },
    });
    const result = resolveStrategicStrike(state, 'attacker', 'target');
    if (!result.ok) throw new Error(`expected ok, got reason=${result.reason}`);
    expect(result.devastatedTileKeys.length).toBeGreaterThan(0);
    expect(fixtureValue(result.state.map.tiles[hexKey(TARGET_POS)]).devastatedUntilTurn).toBe(state.turn + 14);
  });

  it('resolves devastation turns from the defending civ\'s own challenge, not the attacker\'s', () => {
    const state = makeStrikeState({
      civilizations: {
        ...makeStrikeState().civilizations,
        defender: makeCiv({ id: 'defender', name: 'Defender', gold: 1000, cities: ['target'], diplomacy: defenderAtWar, isHuman: true, challenge: 'veteran' as any }),
      },
    });
    const result = resolveStrategicStrike(state, 'attacker', 'target');
    if (!result.ok) throw new Error(`expected ok, got reason=${result.reason}`);
    expect(fixtureValue(result.state.map.tiles[hexKey(TARGET_POS)]).devastatedUntilTurn).toBe(state.turn + 18); // veteran
  });

  it('devastates nothing when the defending civ owns no tile in blast radius (mirrors crisis-system.ts\'s identical epicenter-ownership edge case)', () => {
    const base = makeStrikeState();
    const tiles = Object.fromEntries(
      Object.entries(base.map.tiles).map(([key, tile]) => [key, tile.owner === 'defender' ? { ...tile, owner: null } : tile]),
    );
    const state = makeStrikeState({ map: { ...base.map, tiles } });
    const result = resolveStrategicStrike(state, 'attacker', 'target');
    if (!result.ok) throw new Error(`expected ok, got reason=${result.reason}`);
    expect(result.devastatedTileKeys).toEqual([]);
    expect(fixtureValue(result.state.map.tiles[hexKey(TARGET_POS)]).devastatedUntilTurn).toBeUndefined();
  });

  it('does not mutate the input state\'s map tiles on a successful strike', () => {
    const state = makeStrikeState();
    resolveStrategicStrike(state, 'attacker', 'target');
    expect(fixtureValue(state.map.tiles[hexKey(TARGET_POS)]).devastatedUntilTurn).toBeUndefined();
  });

  it('preserves a longer existing devastatedUntilTurn instead of shortening it', () => {
    const base = makeStrikeState();
    const targetKey = hexKey(TARGET_POS);
    const existingExpiry = base.turn + 30;
    const state = makeStrikeState({
      map: {
        ...base.map,
        tiles: {
          ...base.map.tiles,
          [targetKey]: { ...base.map.tiles[targetKey]!, devastatedUntilTurn: existingExpiry },
        },
      },
    });
    const result = resolveStrategicStrike(state, 'attacker', 'target');
    if (!result.ok) throw new Error(`expected ok, got reason=${result.reason}`);
    expect(fixtureValue(result.state.map.tiles[targetKey]).devastatedUntilTurn).toBe(existingExpiry);
  });
});

describe('getStrategicStrikeBlastRadiusPreview (#545 MR4 stage-2 preview)', () => {
  it('matches the exact tile set a real strike would devastate, without mutating state', () => {
    const state = makeStrikeState();
    const preview = getStrategicStrikeBlastRadiusPreview(state, 'target');
    const real = resolveStrategicStrike(state, 'attacker', 'target');
    if (!real.ok) throw new Error(`expected ok, got reason=${real.reason}`);
    expect(new Set(preview)).toEqual(new Set(real.devastatedTileKeys));
  });

  it('does not mutate the input state', () => {
    const state = makeStrikeState();
    const before = JSON.stringify(state.map.tiles);
    getStrategicStrikeBlastRadiusPreview(state, 'target');
    expect(JSON.stringify(state.map.tiles)).toBe(before);
  });

  it('exports STRIKE_BLAST_RADIUS as 3', () => {
    expect(STRIKE_BLAST_RADIUS).toBe(3);
  });

  it('is empty for an unknown city', () => {
    expect(getStrategicStrikeBlastRadiusPreview(makeStrikeState(), 'nope')).toEqual([]);
  });
});

describe('getStrategicStrikePreviewEffect (#545 MR4 stage-2 preview)', () => {
  const garrisoned = () => makeStrikeState({
    units: { garrison: { id: 'garrison', type: 'warrior', owner: 'defender', position: TARGET_POS, health: 80 } as any },
  });

  it.each([['an undefended', makeStrikeState], ['a visibly garrisoned', garrisoned]])('matches a real strike on %s target', (_label, make) => {
    const state = make();
    const preview = getStrategicStrikePreviewEffect(state, 'target', 'attacker');
    const real = resolveStrategicStrike(state, 'attacker', 'target');
    if (!real.ok) throw new Error(`expected ok, got reason=${real.reason}`);
    expect(preview?.goldLost).toBe(real.goldLost);
    expect(preview?.cityHpAfter).toBe(fixtureValue(real.state.cities.target).hp);
    expect(preview?.garrisonHpAfter).toBe(real.state.units.garrison?.health);
    expect(preview?.hasGarrison).toBe(real.garrison !== null);
  });

  it('does not reveal a garrison the viewer cannot see (#2340)', () => {
    const state = garrisoned();
    const attacker = fixtureValue(state.civilizations.attacker);
    const fogged = makeStrikeState({
      units: state.units,
      civilizations: {
        ...state.civilizations,
        attacker: { ...attacker, visibility: { tiles: { [hexKey(TARGET_POS)]: 'fog' as const }, lastSeen: {} } },
      },
    });

    expect(getStrategicStrikePreviewEffect(fogged, 'target', 'attacker'))
      .toEqual(getStrategicStrikePreviewEffect(makeStrikeState({ civilizations: fogged.civilizations }), 'target', 'attacker'));
    // The defender, handed the same screen, sees their own garrison.
    expect(getStrategicStrikePreviewEffect(fogged, 'target', 'defender')?.hasGarrison).toBe(true);
  });

  it('is null for an unknown city', () => {
    expect(getStrategicStrikePreviewEffect(makeStrikeState(), 'nope', 'attacker')).toBeNull();
  });

  it('returns empty blast preview and null effect preview when the target civilization is eliminated', () => {
    const state = makeStrikeState();
    const defender = fixtureValue(state.civilizations.defender);
    const eliminated = makeStrikeState({
      civilizations: {
        ...state.civilizations,
        defender: { ...defender, isEliminated: true },
      },
    });
    expect(getStrategicStrikeBlastRadiusPreview(eliminated, 'target')).toEqual([]);
    expect(getStrategicStrikePreviewEffect(eliminated, 'target', 'attacker')).toBeNull();
  });

  it('clamps negative defender gold to zero goldLost in both preview and resolution', () => {
    const base = makeStrikeState();
    const inDebt = makeStrikeState({
      civilizations: {
        ...base.civilizations,
        defender: { ...fixtureValue(base.civilizations.defender), gold: -50 },
      },
    });
    expect(getStrategicStrikePreviewEffect(inDebt, 'target', 'attacker')?.goldLost).toBe(0);
    const resolved = resolveStrategicStrike(inDebt, 'attacker', 'target');
    if (!resolved.ok) throw new Error(`expected ok, got reason=${resolved.reason}`);
    expect(resolved.goldLost).toBe(0);
    expect(fixtureValue(resolved.state.civilizations.defender).gold).toBe(-50);
  });

  it('recovers cleanly when an existing tile devastatedUntilTurn is NaN', () => {
    const base = makeStrikeState();
    const key = hexKey(TARGET_POS);
    const corrupted = makeStrikeState({
      map: {
        ...base.map,
        tiles: {
          ...base.map.tiles,
          [key]: { ...fixtureValue(base.map.tiles[key]), devastatedUntilTurn: Number.NaN },
        },
      },
    });
    const resolved = resolveStrategicStrike(corrupted, 'attacker', 'target');
    if (!resolved.ok) throw new Error(`expected ok, got reason=${resolved.reason}`);
    expect(Number.isFinite(resolved.state.map.tiles[key]?.devastatedUntilTurn)).toBe(true);
    expect(resolved.state.map.tiles[key]?.devastatedUntilTurn).toBeGreaterThan(corrupted.turn);

    const nanCityHp = makeStrikeState({
      units: { garrison: { id: 'garrison', type: 'warrior', owner: 'defender', position: TARGET_POS, health: 80 } as any },
      cities: {
        target: { ...fixtureValue(base.cities.target), hp: Number.NaN },
      },
    });
    expect(getStrategicStrikePreviewEffect(nanCityHp, 'target', 'attacker')?.cityHpAfter).toBe(50);

    const infGoldState = makeStrikeState({
      civilizations: {
        ...base.civilizations,
        defender: { ...fixtureValue(base.civilizations.defender), gold: Number.NaN },
      },
    });
    const afterInfGold = resolveStrategicStrike(infGoldState, 'attacker', 'target');
    expect(afterInfGold.ok).toBe(true);
    if (afterInfGold.ok) {
      expect(Number.isFinite(fixtureValue(afterInfGold.state.civilizations.defender).gold)).toBe(false);
    }
  });

  it('does not corrupt tile devastatedUntilTurn when state.turn is non-finite', () => {
    const base = makeStrikeState();
    const key = hexKey(TARGET_POS);
    const nanTurnState = makeStrikeState({
      turn: Number.NaN,
      map: {
        ...base.map,
        tiles: {
          ...base.map.tiles,
          [key]: { ...fixtureValue(base.map.tiles[key]), devastatedUntilTurn: 25 },
        },
      },
    });
    const res = resolveStrategicStrike(nanTurnState, 'attacker', 'target');
    if (!res.ok) throw new Error(`expected ok, got reason=${res.reason}`);
    expect(res.devastatedTileKeys).toEqual([]);
    expect(res.state.map.tiles[key]?.devastatedUntilTurn).toBe(25);
  });
});
