import { draftOf } from '@/kernel/immutability';
import { owned } from '../helpers/owned-state';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, it, expect } from 'vitest';
import { BEAST_OWNER } from '@/kernel/owner-kind';
import { placeBeastLairs, LAIR_COUNTS, processBeasts, recordBeastSlain, getBeastHoardGold, getBeastTrophyGoldPerTurn, applyHoardChoice, getHoardChoicePreview, getClaimedTrophyGoldPerTurn, chooseAiHoardChoice, isTerrainPassableForBeast, canUnitAttackBeast, isCivUnitInBeastTerritory, applyBeastRampage, collectThreatenedCivIdsForLair, tryRespawnWildBeastLair } from '@/systems/beast-system';
import { routeNpcUnitFullTurn } from '@/domain/combat/npc-tactics-shared.queries';
import { openNpcSenses } from '../helpers/open-npc-senses';
import { BEAST_DEFINITIONS, getEffectiveBeastLeashRadius } from '@/domain/roster/beast-definitions.catalog';
import { generateMap } from '@/engine/worldgen/map-generator';
import { hexKey } from '@/kernel/hex-utils';
import { hexDistance } from '@/kernel/deterministic-hex-plane';
import { createMicroBoard } from '../helpers/micro-board';
import { startResearch } from '@/domain/research/research.commands';
import type { BeastLair, Unit } from '@/core/types';

describe('placeBeastLairs', () => {
  const map = generateMap(40, 30, 'beast-test-seed');
  const starts = [{ q: 5, r: 5 }, { q: 30, r: 20 }];

  it('places lairs only on matching habitat terrain, away from starts', () => {
    const lairs = placeBeastLairs(map, starts, 'medium', 'beast-test-seed');
    for (const lair of Object.values(lairs)) {
      const def = BEAST_DEFINITIONS[lair.beastId];
      const tile = map.tiles[hexKey(lair.position)];
      expect(def.habitatTerrains).toContain(fixtureValue(tile).terrain);
      expect(fixtureValue(tile).wonder).toBeNull();
      for (const start of starts) {
        expect(hexDistance(lair.position, start)).toBeGreaterThanOrEqual(6);
      }
      expect(lair.status).toBe('dormant');
      expect(lair.unitIds).toEqual([]);
      expect(lair.strength).toBe(0);
    }
  });

  it('is deterministic for the same seed', () => {
    const a = placeBeastLairs(map, starts, 'medium', 'beast-test-seed');
    const b = placeBeastLairs(map, starts, 'medium', 'beast-test-seed');
    expect(a).toEqual(b);
  });

  it('never places more lairs than the map-size budget', () => {
    const lairs = placeBeastLairs(map, starts, 'small', 'beast-test-seed');
    expect(Object.keys(lairs).length).toBeLessThanOrEqual(LAIR_COUNTS.small);
  });

  it('rejects the only habitat tile when it is adjacent across the wrap seam to a start (issue #520)', () => {
    const wrapMap = generateMap(30, 12, 'beast-wrap-placement');
    wrapMap.wrapsHorizontally = true;
    for (const tile of Object.values(wrapMap.tiles)) tile.terrain = 'ocean';
    fixtureValue(wrapMap.tiles['29,5']).terrain = 'forest';
    const startPositions = [{ q: 0, r: 5 }];

    const lairs = placeBeastLairs(wrapMap, startPositions, 'small', 'beast-wrap-seed');

    expect(Object.values(lairs).some(l => hexKey(l.position) === '29,5')).toBe(false);
  });

  it('exports the beasts owner constant', () => {
    expect(BEAST_OWNER).toBe('beasts');
  });
});

// ---- Helpers shared across behavior + slay tests ----

function makeLair(overrides: Partial<BeastLair> = {}): BeastLair {
  return {
    id: 'lair-giant_boar', beastId: 'giant_boar',
    position: { q: 10, r: 10 }, status: 'dormant',
    strength: 0, unitIds: [], ...overrides,
  };
}

function makeUnit(overrides: Partial<Unit> = {}): Unit {
  return {
    id: 'u1', type: 'warrior', owner: 'player', position: { q: 12, r: 10 },
    movementPointsLeft: 2, health: 100, experience: 0,
    hasMoved: false, hasActed: false, isResting: false, ...overrides,
  } as Unit;
}

function tinyMap(terrainAt: Record<string, string>) {
  const tiles: Record<string, any> = {};
  for (const [key, terrain] of Object.entries(terrainAt)) {
    const [q, r] = key.split(',').map(Number);
    tiles[key] = { coord: { q, r }, terrain, elevation: 'flat', resource: null, improvement: 'none', owner: null, improvementTurnsLeft: 0, hasRiver: false, wonder: null };
  }
  return { width: 40, height: 30, tiles, rivers: [], wrapsHorizontally: false } as any;
}

const behaviorMap = generateMap(40, 30, 'beast-test-seed');

describe('processBeasts', () => {
  it('awakens a dormant lair once the era requirement is met (seeded chance)', () => {
    let awakened = 0;
    // 10% chance per turn — run 200 seeds to guarantee at least one awakening
    for (let seed = 1; seed <= 200; seed++) {
      const result = processBeasts([makeLair()], behaviorMap, [], [], 1, 'wild', seed, openNpcSenses(behaviorMap));
      if (result.awakenings.length > 0) awakened++;
    }
    expect(awakened).toBeGreaterThan(0);
    expect(awakened).toBeLessThan(200);
  });

  it('never spawns a beast onto a barbarian unit that is not an attack intruder', () => {
    const barbarian = makeUnit({ id: 'barb-1', owner: 'barbarian', position: { q: 10, r: 10 } });
    let sawSpawn = false;
    for (let seed = 1; seed <= 200 && !sawSpawn; seed++) {
      const result = processBeasts(
        [makeLair()],
        behaviorMap,
        [], // the turn phase excludes barbarians from `intruders`
        [],
        1,
        'wild',
        seed, openNpcSenses(behaviorMap),
        new Set(),
        [barbarian],
      );
      if (result.spawnOrders.length > 0) {
        sawSpawn = true;
        expect(result.spawnOrders.some(order => hexKey(order.position) === '10,10')).toBe(false);
      }
    }
    expect(sawSpawn).toBe(true);
  });

  it('never awakens before the awaken era', () => {
    for (let seed = 1; seed <= 40; seed++) {
      const result = processBeasts([makeLair()], behaviorMap, [], [], 0, 'wild', seed, openNpcSenses(behaviorMap));
      expect(result.awakenings).toEqual([]);
    }
  });

  it('does nothing in off mode', () => {
    const result = processBeasts([makeLair()], behaviorMap, [], [], 3, 'off', 7, openNpcSenses(behaviorMap));
    expect(result.awakenings).toEqual([]);
    expect(result.spawnOrders).toEqual([]);
  });

  it('orders an attack when an intruder is adjacent, in wild mode only', () => {
    const lair = makeLair({ status: 'awake', unitIds: ['beast-1'] });
    const beast = makeUnit({ id: 'beast-1', type: 'beast_boar', owner: 'beasts', position: { q: 10, r: 10 } });
    const intruder = makeUnit({ id: 'u1', position: { q: 11, r: 10 } });
    const wild = processBeasts([lair], behaviorMap, [intruder], [beast], 1, 'wild', 7, openNpcSenses(behaviorMap));
    expect(wild.attackOrders).toEqual([{ attackerUnitId: 'beast-1', defenderUnitId: 'u1' }]);
    const calm = processBeasts([lair], behaviorMap, [intruder], [beast], 1, 'calm', 7, openNpcSenses(behaviorMap));
    expect(calm.attackOrders).toEqual([]);
  });

  it('never moves a beast beyond its leash radius', () => {
    // leashRadius = 3; beast at edge (q:13,r:10 is distance 3 from lair at q:10,r:10)
    const lair = makeLair({ status: 'awake', unitIds: ['beast-1'] });
    const beast = makeUnit({ id: 'beast-1', type: 'beast_boar', owner: 'beasts', position: { q: 13, r: 10 } });
    const farIntruder = makeUnit({ id: 'u1', position: { q: 17, r: 10 } });
    const result = processBeasts([lair], behaviorMap, [farIntruder], [beast], 1, 'wild', 7, openNpcSenses(behaviorMap));
    for (const order of result.moveOrders) {
      expect(hexDistance(order.toCoord, lair.position)).toBeLessThanOrEqual(3);
    }
  });

  it('attacks an intruder that is adjacent only across the horizontal wrap seam (issue #520)', () => {
    const wrapMap = generateMap(10, 6, 'beast-wrap-attack');
    wrapMap.wrapsHorizontally = true;
    for (const tile of Object.values(wrapMap.tiles)) tile.terrain = 'plains';
    const lair = makeLair({ position: { q: 0, r: 2 }, status: 'awake', unitIds: ['beast-1'] });
    const beast = makeUnit({ id: 'beast-1', type: 'beast_boar', owner: 'beasts', position: { q: 0, r: 2 } });
    const intruder = makeUnit({ id: 'u1', position: { q: 9, r: 2 } });

    const result = processBeasts([lair], wrapMap, [intruder], [beast], 1, 'wild', 7, openNpcSenses(wrapMap));

    expect(result.attackOrders).toEqual([{ attackerUnitId: 'beast-1', defenderUnitId: 'u1' }]);
  });
});

// #994: a real live-play beast walked onto a foreign city tile (caught by
// assertNoIllegalBlockingOccupancy in the AI-playability simulation) because processBeasts had
// no awareness of canonical movement-blocking entities (foreign city / barbarian camp / pirate
// enclave) at all -- only of other units via its own `occupied` map. `blockedHexKeys` (computed
// by the caller from `getBlockingMapEntityKeysForOwner(state, BEAST_OWNER)`) closes that gap for
// both step selection and spawn-tile selection, the same defect shape in both places.
describe('beast step around a wall (#2301)', () => {
  it('goes round a wall with one gap instead of stepping back and forth', () => {
    const rubble = ['6,4', '0,0', '0,1', '6,2', '0,2', '0,3', '6,1'];
    const wall = [0, 1, 2, 4, 5, 6, 7, 8].map(r => `5,${r}`);
    const { map } = createMicroBoard({
      seed: 'beast-wall', width: 12, height: 9,
      tiles: Object.fromEntries([...rubble, ...wall].map(key => [key, { terrain: 'mountain' as const }])),
    });
    const goal = { q: 6, r: 0 };
    let at = { q: 4, r: 3 };
    const visited = [hexKey(at)];

    for (let step = 0; step < 8 && hexKey(at) !== hexKey(goal); step++) {
      const boar = makeUnit({ id: 'beast-1', type: 'beast_boar', owner: 'beasts', position: at });
      const route = routeNpcUnitFullTurn(map, boar, goal, {
        canEnter: coord => isTerrainPassableForBeast('beast_boar', map.tiles[hexKey(coord)]?.terrain ?? 'mountain'),
      });
      if (!route) break;
      at = route.destination;
      visited.push(hexKey(at));
    }

    expect(new Set(visited).size).toBe(visited.length);
    expect(at).toEqual(goal);
  });
});

describe('processBeasts blocking-entity awareness (#994)', () => {
  it('does not step a beast onto a hex blocked by canonical movement legality', () => {
    const lair = makeLair({ position: { q: 0, r: 0 }, status: 'awake', unitIds: ['beast-1'] });
    const beast = makeUnit({ id: 'beast-1', type: 'beast_boar', owner: 'beasts', position: { q: 0, r: 0 }, movementPointsLeft: 1 });
    const intruder = makeUnit({ id: 'u1', position: { q: 2, r: 0 } });
    const map = tinyMap({ '0,0': 'plains', '1,0': 'plains', '2,0': 'plains' });
    const blockedHexKeys = new Set([hexKey({ q: 1, r: 0 })]);

    const result = processBeasts([lair], map, [intruder], [beast], 1, 'wild', 7, openNpcSenses(map), blockedHexKeys);

    expect(result.moveOrders.some(order => hexKey(order.toCoord) === '1,0')).toBe(false);
  });

  it('still steps toward the intruder when the blocked-hex set is empty (no behavior change for existing callers)', () => {
    const lair = makeLair({ position: { q: 0, r: 0 }, status: 'awake', unitIds: ['beast-1'] });
    const beast = makeUnit({ id: 'beast-1', type: 'beast_boar', owner: 'beasts', position: { q: 0, r: 0 }, movementPointsLeft: 1 });
    const intruder = makeUnit({ id: 'u1', position: { q: 2, r: 0 } });
    const map = tinyMap({ '0,0': 'plains', '1,0': 'plains', '2,0': 'plains' });

    const result = processBeasts([lair], map, [intruder], [beast], 1, 'wild', 7, openNpcSenses(map));

    expect(result.moveOrders).toEqual([expect.objectContaining({ unitId: 'beast-1', toCoord: { q: 1, r: 0 } })]);
  });

  it('never spawns a beast onto a hex blocked by canonical movement legality', () => {
    const map = tinyMap({
      '10,10': 'plains', '11,10': 'plains', '11,9': 'plains',
      '10,9': 'plains', '9,10': 'plains', '9,11': 'plains', '10,11': 'plains',
    });
    const blockedHexKeys = new Set([hexKey({ q: 10, r: 10 })]); // the lair tile itself is blocked
    let sawAnySpawn = false;
    for (let seed = 1; seed <= 200; seed++) {
      const result = processBeasts([makeLair()], map, [], [], 1, 'wild', seed, openNpcSenses(map), blockedHexKeys);
      if (result.spawnOrders.length > 0) sawAnySpawn = true;
      for (const spawn of result.spawnOrders) {
        expect(hexKey(spawn.position)).not.toBe('10,10');
      }
    }
    expect(sawAnySpawn).toBe(true); // sanity: this seed sweep does exercise awakening/spawn
  });
});

// ---- Task 6: slay reward tests ----

describe('recordBeastSlain', () => {
  function stateWithSlainBoar() {
    const state = createMicroBoard({ seed: 'beast-test-seed', width: 20, height: 20, civs: { player: { civType: 'rome' } } });
    const beast: Unit = makeUnit({ id: 'beast-1', type: 'beast_boar', owner: 'beasts', position: { q: 10, r: 10 } });
    const victor: Unit = makeUnit({ id: 'hero-1', owner: state.currentPlayer, health: 40, position: { q: 11, r: 10 } });
    state.units[beast.id] = beast;
    state.units[victor.id] = victor;
    state.beasts = {
      mode: 'wild',
      lairs: { 'lair-giant_boar': makeLair({ status: 'awake', unitIds: ['beast-1'] }) },
      sightingsByCiv: {},
    };
    return { state, beast, victor };
  }

  it('marks the lair slain, awards hoard gold, and fully heals the victor', () => {
    const { state, beast, victor } = stateWithSlainBoar();
    const goldBefore = fixtureValue(state.civilizations[victor.owner]).gold;
    const { state: next, slain } = recordBeastSlain(state, beast, victor);
    expect(fixtureValue(next.beasts!.lairs['lair-giant_boar']).status).toBe('slain');
    expect(fixtureValue(next.beasts!.lairs['lair-giant_boar']).slainBy).toBe(victor.owner);
    expect(fixtureValue(next.civilizations[victor.owner]).gold).toBe(goldBefore + slain!.goldAwarded);
    expect(fixtureValue(next.units['hero-1']).health).toBe(100);
    // immutability: input state untouched
    expect(fixtureValue(state.beasts!.lairs['lair-giant_boar']).status).toBe('awake');
  });

  it('sanitizes non-finite slayer gold before awarding hoard gold', () => {
    const { state, beast, victor } = stateWithSlainBoar();
    owned(state.civilizations, victor.owner).gold = Number.NaN;
    const { state: next, slain } = recordBeastSlain(state, beast, victor);
    expect(slain?.goldAwarded).toBeGreaterThan(0);
    expect(fixtureValue(next.civilizations[victor.owner]).gold).toBe(slain!.goldAwarded);
  });

  it('uses the slayer personal era for hoard rewards, not a distant World Age', () => {
    const { state, beast, victor } = stateWithSlainBoar();
    state.era = 12;

    const { slain } = recordBeastSlain(state, beast, victor);

    expect(slain!.goldAwarded).toBe(getBeastHoardGold(BEAST_DEFINITIONS.giant_boar, 1));
  });

  it('returns no slain payload for non-beast defenders', () => {
    const { state, victor } = stateWithSlainBoar();
    const barb = makeUnit({ id: 'barb-1', owner: 'barbarian' });
    expect(recordBeastSlain(state, barb, victor).slain).toBeUndefined();
  });

  it('only marks the lair slain when its last unit dies', () => {
    const { state, beast, victor } = stateWithSlainBoar();
    fixtureValue(owned(state, 'beasts').lairs['lair-giant_boar']).unitIds = ['beast-1', 'beast-2'];
    const { state: next, slain } = recordBeastSlain(state, beast, victor);
    expect(slain).toBeUndefined();
    expect(fixtureValue(next.beasts!.lairs['lair-giant_boar']).status).toBe('awake');
    expect(fixtureValue(next.beasts!.lairs['lair-giant_boar']).unitIds).toEqual(['beast-2']);
  });

  it('scales hoard gold with era', () => {
    const def = BEAST_DEFINITIONS.giant_boar;
    expect(getBeastHoardGold(def, 1)).toBe(40);
    expect(getBeastHoardGold(def, 3)).toBeGreaterThan(getBeastHoardGold(def, 1));
  });
});

describe('hoard choices', () => {
  function stateWithSlainBasilisk() {
    const state = createMicroBoard({ seed: 'beast-test-seed', width: 20, height: 20, civs: { player: { civType: 'rome' } } });
    state.era = 2;
    state.beasts = {
      mode: 'wild',
      lairs: {
        'lair-emerald_basilisk': makeLair({ id: 'lair-emerald_basilisk', beastId: 'emerald_basilisk', status: 'awake', unitIds: ['beast-1'] }),
      },
      sightingsByCiv: {},
    };
    const beast = makeUnit({ id: 'beast-1', type: 'beast_basilisk', owner: 'beasts' });
    const victor = makeUnit({ id: 'hero-1', owner: state.currentPlayer, position: { q: 11, r: 10 } });
    state.units[beast.id] = beast;
    state.units[victor.id] = victor;
    return { state, beast, victor };
  }

  it('tier >= 2 slay queues a pending choice and awards NO automatic gold', () => {
    const { state, beast, victor } = stateWithSlainBasilisk();
    const goldBefore = fixtureValue(state.civilizations[victor.owner]).gold;
    const { state: next, slain } = recordBeastSlain(state, beast, victor);
    expect(slain!.goldAwarded).toBe(0);
    expect(fixtureValue(next.civilizations[victor.owner]).gold).toBe(goldBefore);
    expect(next.beasts!.pendingHoardChoices).toEqual([{ lairId: 'lair-emerald_basilisk', civId: victor.owner }]);
  });

  it('tier 1 slay still auto-pays gold and queues nothing', () => {
    const { state, victor } = stateWithSlainBasilisk();
    owned(state, 'beasts').lairs['lair-giant_boar'] = draftOf(makeLair({ status: 'awake', unitIds: ['boar-1'] }));
    const boar = makeUnit({ id: 'boar-1', type: 'beast_boar', owner: 'beasts' });
    state.units[boar.id] = boar;
    const { state: next, slain } = recordBeastSlain(state, boar, victor);
    expect(slain!.goldAwarded).toBeGreaterThan(0);
    expect(next.beasts!.pendingHoardChoices ?? []).toEqual([]);
  });

  it('uses zero for a tier 1 trophy in both the preview and claimed income', () => {
    const { state, victor } = stateWithSlainBasilisk();
    const lair = makeLair({ beastId: 'giant_boar', status: 'claimed', claimedBy: victor.owner });
    owned(state, 'beasts').lairs[lair.id] = draftOf(lair);
    expect(getHoardChoicePreview(state, lair.id).trophyGoldPerTurn).toBe(0);
    expect(getClaimedTrophyGoldPerTurn(state, victor.owner)).toBe(0);
  });

  it('preview exposes concrete numbers for all three options', () => {
    const { state } = stateWithSlainBasilisk();
    const preview = getHoardChoicePreview(state, 'lair-emerald_basilisk');
    expect(preview.gold).toBeGreaterThan(0);
    expect(preview.lore).toBeGreaterThan(0);
    expect(preview.trophyGoldPerTurn).toBeGreaterThan(0);
  });

  it('applyHoardChoice gold pays out and clears the pending entry', () => {
    const { state, beast, victor } = stateWithSlainBasilisk();
    const { state: slainState } = recordBeastSlain(state, beast, victor);
    const goldBefore = fixtureValue(slainState.civilizations[victor.owner]).gold;
    const preview = getHoardChoicePreview(slainState, 'lair-emerald_basilisk');
    const next = applyHoardChoice(slainState, 'lair-emerald_basilisk', victor.owner, 'gold');
    expect(fixtureValue(next.civilizations[victor.owner]).gold).toBe(goldBefore + preview.gold);
    expect(next.beasts!.pendingHoardChoices).toEqual([]);
    expect(fixtureValue(next.beasts!.lairs['lair-emerald_basilisk']).status).toBe('slain');
  });

  it('applyHoardChoice lore advances research progress and clears the pending entry', () => {
    const { state, beast, victor } = stateWithSlainBasilisk();
    const { state: slainState } = recordBeastSlain(state, beast, victor);
    const civId = victor.owner;
    const civ = slainState.civilizations[civId];
    const withResearch = {
      ...slainState,
      civilizations: {
        ...slainState.civilizations,
        [civId]: { ...fixtureValue(civ), techState: startResearch(fixtureValue(civ).techState, 'stone-weapons') },
      },
    };
    const next = applyHoardChoice(withResearch, 'lair-emerald_basilisk', civId, 'lore');
    expect(next.beasts!.pendingHoardChoices).toEqual([]);
    const nextTech = fixtureValue(next.civilizations[civId]).techState;
    // lore bonus >> stone-weapons cost (4), so the tech should complete
    expect(nextTech.completed).toContain('stone-weapons');
  });

  it('applyHoardChoice lore converts to its weight in gold when no research is active', () => {
    const { state, beast, victor } = stateWithSlainBasilisk();
    const { state: slainState } = recordBeastSlain(state, beast, victor);
    const civId = victor.owner;
    // Fixture prerequisite: the slayer's civ has no active research to speed up.
    expect(fixtureValue(slainState.civilizations[civId]).techState.currentResearch).toBeNull();
    const goldBefore = fixtureValue(slainState.civilizations[civId]).gold;
    const preview = getHoardChoicePreview(slainState, 'lair-emerald_basilisk', civId);

    const next = applyHoardChoice(slainState, 'lair-emerald_basilisk', civId, 'lore');

    expect(next.beasts!.pendingHoardChoices).toEqual([]);
    // The panel promises lore "speeds your current research"; with none active the
    // prize pays its weight in gold (the village/natural-wonder fallback) instead of
    // evaporating into researchProgress that no system can ever spend.
    expect(fixtureValue(next.civilizations[civId]).gold).toBe(goldBefore + preview.lore);
    expect(fixtureValue(next.civilizations[civId]).techState.researchProgress).toBe(0);
  });

  it('applyHoardChoice trophy claims the lair and produces per-turn income', () => {
    const { state, beast, victor } = stateWithSlainBasilisk();
    const { state: slainState } = recordBeastSlain(state, beast, victor);
    const next = applyHoardChoice(slainState, 'lair-emerald_basilisk', victor.owner, 'trophy');
    expect(fixtureValue(next.beasts!.lairs['lair-emerald_basilisk']).status).toBe('claimed');
    expect(fixtureValue(next.beasts!.lairs['lair-emerald_basilisk']).claimedBy).toBe(victor.owner);
    expect(getClaimedTrophyGoldPerTurn(next, victor.owner)).toBeGreaterThan(0);
    expect(getClaimedTrophyGoldPerTurn(next, 'someone-else')).toBe(0);
  });

  it('applyHoardChoice refuses the wrong civ', () => {
    const { state, beast, victor } = stateWithSlainBasilisk();
    const { state: slainState } = recordBeastSlain(state, beast, victor);
    const next = applyHoardChoice(slainState, 'lair-emerald_basilisk', 'ai-1', 'gold');
    expect(next).toBe(slainState);
  });
});

describe('pack spawning', () => {
  it('spawns up to packSize wolves on awakening, never stacking', () => {
    const map = generateMap(40, 30, 'beast-test-seed');
    const tundraTile = Object.values(map.tiles).find(t => t.terrain === 'tundra');
    if (!tundraTile) throw new Error('fixture precondition failed: tundraTile');
    const lair = makeLair({ id: 'lair-dire_wolf', beastId: 'dire_wolf', position: tundraTile.coord });
    for (let seed = 1; seed <= 60; seed++) {
      const result = processBeasts([lair], map, [], [], 1, 'wild', seed, openNpcSenses(map));
      if (result.awakenings.length === 0) continue;
      expect(result.spawnOrders.length).toBeGreaterThanOrEqual(1);
      expect(result.spawnOrders.length).toBeLessThanOrEqual(3);
      const keys = result.spawnOrders.map(o => `${o.position.q},${o.position.r}`);
      expect(new Set(keys).size).toBe(keys.length);
      return;
    }
    throw new Error('no seed awakened the wolf lair in 60 tries');
  });
});

describe('beast passability', () => {
  it('naval beasts move only on water; land beasts only on land', () => {
    expect(isTerrainPassableForBeast('beast_sea_serpent', 'ocean')).toBe(true);
    expect(isTerrainPassableForBeast('beast_sea_serpent', 'coast')).toBe(true);
    expect(isTerrainPassableForBeast('beast_sea_serpent', 'grassland')).toBe(false);
    expect(isTerrainPassableForBeast('beast_boar', 'ocean')).toBe(false);
    expect(isTerrainPassableForBeast('beast_boar', 'forest')).toBe(true);
    expect(isTerrainPassableForBeast('beast_boar', 'mountain')).toBe(false);
  });

  it('attacks the ship, never the passenger aboard it (#2299)', () => {
    const map = tinyMap({ '10,10': 'ocean', '11,10': 'ocean' });
    const lair = makeLair({ id: 'lair-sea_serpent', beastId: 'sea_serpent', position: { q: 10, r: 10 }, status: 'awake', unitIds: ['serp-1'] });
    const serpent = makeUnit({ id: 'serp-1', type: 'beast_sea_serpent', owner: 'beasts', position: { q: 10, r: 10 } });
    const passenger = makeUnit({ id: 'a-passenger', type: 'warrior', position: { q: 11, r: 10 }, transportId: 'b-ship' });
    const ship = makeUnit({ id: 'b-ship', type: 'galley', position: { q: 11, r: 10 } });
    const { attackOrders } = processBeasts([lair], map, [passenger, ship], [serpent], 3, 'wild', 7, openNpcSenses(map));
    expect(attackOrders).toEqual([{ attackerUnitId: 'serp-1', defenderUnitId: 'b-ship' }]);
  });

  it('serpent move orders never target land (no beaching)', () => {
    const map = tinyMap({
      '10,10': 'ocean', '11,10': 'ocean', '12,10': 'grassland',
      '9,10': 'ocean', '10,9': 'ocean', '10,11': 'coast', '11,9': 'grassland', '9,11': 'ocean',
    });
    const lair = makeLair({ id: 'lair-sea_serpent', beastId: 'sea_serpent', position: { q: 10, r: 10 }, status: 'awake', unitIds: ['serp-1'] });
    const serpent = makeUnit({ id: 'serp-1', type: 'beast_sea_serpent', owner: 'beasts', position: { q: 10, r: 10 } });
    const ship = makeUnit({ id: 'ship-1', type: 'galley', position: { q: 11, r: 10 } });
    const result = processBeasts([lair], map, [ship], [serpent], 3, 'wild', 7, openNpcSenses(map));
    for (const order of result.moveOrders) {
      const terrain = map.tiles[`${order.toCoord.q},${order.toCoord.r}`].terrain;
      expect(['ocean', 'coast']).toContain(terrain);
    }
  });
});

describe('canUnitAttackBeast', () => {
  const serpent = makeUnit({ id: 's', type: 'beast_sea_serpent', owner: 'beasts' });
  const boar = makeUnit({ id: 'b', type: 'beast_boar', owner: 'beasts' });

  it('land melee cannot attack a navalOnly beast', () => {
    expect(canUnitAttackBeast(makeUnit({ type: 'warrior' }), serpent).allowed).toBe(false);
    expect(canUnitAttackBeast(makeUnit({ type: 'warrior' }), serpent).reason).toContain('ships and ranged');
  });

  it('naval, ranged, and bombard units can attack a navalOnly beast', () => {
    expect(canUnitAttackBeast(makeUnit({ type: 'galley' }), serpent).allowed).toBe(true);
    expect(canUnitAttackBeast(makeUnit({ type: 'archer' }), serpent).allowed).toBe(true);
    expect(canUnitAttackBeast(makeUnit({ type: 'stealth_bomber' }), serpent).allowed).toBe(true);
  });

  it('everything can attack normal beasts', () => {
    expect(canUnitAttackBeast(makeUnit({ type: 'warrior' }), boar).allowed).toBe(true);
    const roc = makeUnit({ id: 'r', type: 'beast_roc', owner: 'beasts' });
    expect(canUnitAttackBeast(makeUnit({ type: 'warrior' }), roc).allowed).toBe(true);
    expect(canUnitAttackBeast(makeUnit({ type: 'galley' }), roc).allowed).toBe(true);
  });
});

describe('flying and regen', () => {
  it('the roc may move onto mountains; land beasts may not', () => {
    expect(isTerrainPassableForBeast('beast_roc', 'mountain')).toBe(true);
    expect(isTerrainPassableForBeast('beast_roc', 'grassland')).toBe(true);
    expect(isTerrainPassableForBeast('beast_roc', 'ocean')).toBe(false);
    expect(isTerrainPassableForBeast('beast_roc', 'coast')).toBe(false);
    expect(isTerrainPassableForBeast('beast_boar', 'mountain')).toBe(false);
  });

  it('processBeasts emits regen orders for wounded hydras only', () => {
    const map = tinyMap({ '10,10': 'swamp', '11,10': 'swamp', '9,10': 'swamp' });
    const lair = makeLair({ id: 'lair-swamp_hydra', beastId: 'swamp_hydra', position: { q: 10, r: 10 }, status: 'awake', unitIds: ['hydra-1'] });
    const wounded = makeUnit({ id: 'hydra-1', type: 'beast_hydra', owner: 'beasts', position: { q: 10, r: 10 }, health: 60 });
    const result = processBeasts([lair], map, [], [wounded], 3, 'wild', 7, openNpcSenses(map));
    expect(result.regenOrders).toEqual([{ unitId: 'hydra-1', amount: 10 }]);

    const healthy = { ...wounded, health: 100 };
    const none = processBeasts([lair], map, [], [healthy], 3, 'wild', 7, openNpcSenses(map));
    expect(none.regenOrders).toEqual([]);
  });

  it('regen orders are emitted in calm mode too', () => {
    const map = tinyMap({ '10,10': 'swamp' });
    const lair = makeLair({ id: 'lair-swamp_hydra', beastId: 'swamp_hydra', position: { q: 10, r: 10 }, status: 'awake', unitIds: ['hydra-1'] });
    const wounded = makeUnit({ id: 'hydra-1', type: 'beast_hydra', owner: 'beasts', position: { q: 10, r: 10 }, health: 50 });
    const result = processBeasts([lair], map, [], [wounded], 3, 'calm', 7, openNpcSenses(map));
    expect(result.regenOrders).toEqual([{ unitId: 'hydra-1', amount: 10 }]);
  });

  it('non-regen beasts never appear in regen orders', () => {
    const map = tinyMap({ '10,10': 'forest', '11,10': 'forest' });
    const lair = makeLair({ id: 'lair-giant_boar', beastId: 'giant_boar', position: { q: 10, r: 10 }, status: 'awake', unitIds: ['boar-1'] });
    const wounded = makeUnit({ id: 'boar-1', type: 'beast_boar', owner: 'beasts', position: { q: 10, r: 10 }, health: 50 });
    const result = processBeasts([lair], map, [], [wounded], 1, 'wild', 7, openNpcSenses(map));
    expect(result.regenOrders).toEqual([]);
  });
});

describe('apex reward (tier 4)', () => {
  function makeApexState() {
    const state = createMicroBoard({ seed: 'apex-test-seed', width: 20, height: 20, civs: { player: { civType: 'rome' } } });
    const dragon = makeUnit({ id: 'drg-apex', type: 'beast_dragon', owner: 'beasts', position: { q: 5, r: 5 } });
    const victor = makeUnit({ id: 'hero-1', owner: state.currentPlayer, position: { q: 4, r: 5 }, experience: 0 });
    const lair: BeastLair = makeLair({
      id: 'lair-ancient_dragon', beastId: 'ancient_dragon',
      position: { q: 5, r: 5 }, status: 'awake', unitIds: ['drg-apex'],
    });
    const withBeasts: typeof state = {
      ...state,
      era: 4,
      beasts: { mode: 'wild', lairs: { 'lair-ancient_dragon': lair }, sightingsByCiv: {} },
      units: { ...state.units, [dragon.id]: dragon, [victor.id]: victor },
    };
    return { state: withBeasts, dragon, victor };
  }

  it('grants gold + lore + trophy-claim + max veterancy with NO pending choice', () => {
    const { state: baseState, dragon, victor } = makeApexState();
    // give the civ an active research so lore progress is measurable
    const civId = victor.owner;
    const withResearch: typeof baseState = {
      ...baseState,
      civilizations: {
        ...baseState.civilizations,
        [civId]: {
          ...fixtureValue(baseState.civilizations[civId]),
          techState: startResearch(fixtureValue(baseState.civilizations[civId]).techState, 'stone-weapons'),
        },
      },
    };
    const goldBefore = fixtureValue(withResearch.civilizations[civId]).gold;
    const progressBefore = fixtureValue(withResearch.civilizations[civId]).techState.researchProgress;
    const { state: next, slain } = recordBeastSlain(withResearch, dragon, victor);

    // gold awarded is positive (gold ×2 formula)
    expect(slain!.goldAwarded).toBeGreaterThan(0);
    // gold deposited in treasury
    expect(fixtureValue(next.civilizations[civId]).gold).toBe(goldBefore + slain!.goldAwarded);
    // lair is claimed (not just slain), credited to victor's civ
    expect(fixtureValue(next.beasts!.lairs['lair-ancient_dragon']).status).toBe('claimed');
    expect(fixtureValue(next.beasts!.lairs['lair-ancient_dragon']).claimedBy).toBe(civId);
    // NO pending hoard choice — apex gets everything automatically
    expect(next.beasts!.pendingHoardChoices ?? []).toEqual([]);
    // hero reaches max veterancy (experience at or above elite threshold = 50)
    expect(fixtureValue(next.units['hero-1']).experience).toBeGreaterThanOrEqual(50);
    // lore applied — research progress must advance (or tech completes)
    const progressAfter = fixtureValue(next.civilizations[civId]).techState.researchProgress;
    const completedAfter = fixtureValue(next.civilizations[civId]).techState.completed;
    const loreApplied = progressAfter > progressBefore || completedAfter.includes('stone-weapons');
    expect(loreApplied).toBe(true);
  });

  it('pays an idle-research apex lore as gold instead of parking it in progress nothing can spend', () => {
    const { state: baseState, dragon, victor } = makeApexState();
    const civId = victor.owner;
    // Fixture prerequisite: no active research, so the lore grant has no project to land on.
    expect(fixtureValue(baseState.civilizations[civId]).techState.currentResearch).toBeNull();
    const goldBefore = fixtureValue(baseState.civilizations[civId]).gold;

    const { state: next, slain } = recordBeastSlain(baseState, dragon, victor);

    // Apex lore is Math.round(baseGold * 1.5) and the awarded gold is baseGold * 2,
    // so the lore's weight is three quarters of the awarded gold.
    const loreWeight = Math.round((slain!.goldAwarded / 2) * 1.5);
    expect(fixtureValue(next.civilizations[civId]).gold).toBe(goldBefore + slain!.goldAwarded + loreWeight);
    expect(fixtureValue(next.civilizations[civId]).techState.researchProgress).toBe(0);
  });

  it('tier-2 beasts still get choice panel, not apex path', () => {
    const state = createMicroBoard({ seed: 'tier2-test-seed', width: 20, height: 20, civs: { player: { civType: 'rome' } } });
    const basilisk = makeUnit({ id: 'bas-1', type: 'beast_basilisk', owner: 'beasts', position: { q: 5, r: 5 } });
    const victor = makeUnit({ id: 'hero-2', owner: state.currentPlayer, position: { q: 4, r: 5 } });
    const lair: BeastLair = makeLair({ id: 'lair-emerald_basilisk', beastId: 'emerald_basilisk', position: { q: 5, r: 5 }, status: 'awake', unitIds: ['bas-1'] });
    const withBeasts: typeof state = {
      ...state,
      era: 2,
      beasts: { mode: 'wild', lairs: { 'lair-emerald_basilisk': lair }, sightingsByCiv: {} },
      units: { ...state.units, [basilisk.id]: basilisk, [victor.id]: victor },
    };
    const { state: next } = recordBeastSlain(withBeasts, basilisk, victor);
    expect(next.beasts!.pendingHoardChoices?.length).toBeGreaterThan(0);
    // experience NOT boosted to max for tier-2
    expect(fixtureValue(next.units['hero-2']).experience).toBeLessThan(50);
  });
});

describe('dragon ranged attacks', () => {
  it('orders an attack at 2-hex range', () => {
    const map = tinyMap({ '10,10': 'volcanic', '11,10': 'grassland', '12,10': 'grassland' });
    const lair = makeLair({ id: 'lair-ancient_dragon', beastId: 'ancient_dragon', position: { q: 10, r: 10 }, status: 'awake', unitIds: ['drg-1'] });
    const dragon = makeUnit({ id: 'drg-1', type: 'beast_dragon', owner: 'beasts', position: { q: 10, r: 10 } });
    const intruder = makeUnit({ id: 'u2', position: { q: 12, r: 10 } });
    const result = processBeasts([lair], map, [intruder], [dragon], 4, 'wild', 7, openNpcSenses(map));
    expect(result.attackOrders).toEqual([{ attackerUnitId: 'drg-1', defenderUnitId: 'u2' }]);
  });

  it('melee beasts still require adjacency', () => {
    const map = tinyMap({ '10,10': 'forest', '11,10': 'grassland', '12,10': 'grassland' });
    const lair = makeLair({ status: 'awake', unitIds: ['boar-2'] });
    const boar = makeUnit({ id: 'boar-2', type: 'beast_boar', owner: 'beasts', position: { q: 10, r: 10 } });
    const intruder = makeUnit({ id: 'u3', position: { q: 12, r: 10 } });
    const result = processBeasts([lair], map, [intruder], [boar], 1, 'wild', 7, openNpcSenses(map));
    expect(result.attackOrders).toEqual([]);
  });
});

describe('isCivUnitInBeastTerritory', () => {
  it('true only when a civ unit stands within an AWAKE lair leash radius', () => {
    const state = createMicroBoard({ seed: 'beast-test-seed', width: 20, height: 20, civs: { player: { civType: 'rome' } } });
    state.beasts = {
      mode: 'wild',
      lairs: { 'lair-giant_boar': makeLair({ status: 'awake', unitIds: ['beast-1'] }) },
      sightingsByCiv: {},
    };
    const me = state.currentPlayer;
    state.units['scout-1'] = makeUnit({ id: 'scout-1', owner: me, position: { q: 12, r: 10 } });
    expect(isCivUnitInBeastTerritory(state, me)).toBe(true);

    owned(state.units, 'scout-1').position = { q: 20, r: 20 };
    expect(isCivUnitInBeastTerritory(state, me)).toBe(false);

    owned(state.units, 'scout-1').position = { q: 12, r: 10 };
    fixtureValue(owned(state, 'beasts').lairs['lair-giant_boar']).status = 'dormant';
    expect(isCivUnitInBeastTerritory(state, me)).toBe(false);
  });
});

// The AI took the gold from every beast hoard. A trophy pays gold every turn for the rest of the game, so
// when it repays the gold option within 20 turns it is the better buy.
describe('chooseAiHoardChoice', () => {
  const preview = (gold: number, trophyGoldPerTurn: number) => ({ gold, lore: Math.round(gold * 0.75), trophyGoldPerTurn, beastName: 'Wolf' });

  it('takes the trophy when it repays the gold within 20 turns', () => {
    expect(chooseAiHoardChoice(preview(60, 3))).toBe('trophy');
  });

  it('takes the gold when the trophy would take longer to repay it', () => {
    expect(chooseAiHoardChoice(preview(180, 3))).toBe('gold');
  });

  it('takes the gold when there is no trophy', () => {
    expect(chooseAiHoardChoice(preview(60, 0))).toBe('gold');
  });
});

describe('beast obstacle detour BFS (#2251)', () => {
  it('routes an awakened beast around a 1-hex mountain barrier inside its leash radius instead of stalling', () => {
    const map = tinyMap({
      '10,10': 'forest',
      '11,10': 'mountain',
      '10,11': 'plains',
      '11,11': 'plains',
      '12,10': 'plains',
      '11,9': 'plains',
      '12,9': 'plains',
    });
    const lair = makeLair({ position: { q: 10, r: 10 }, status: 'awake', unitIds: ['beast-1'] });
    const beast = makeUnit({
      id: 'beast-1',
      type: 'beast_boar',
      owner: 'beasts',
      position: { q: 10, r: 10 },
      movementPointsLeft: 1,
    });
    const intruder = makeUnit({ id: 'intruder-1', owner: 'player', position: { q: 12, r: 10 } });

    const result = processBeasts([lair], map, [intruder], [beast], 1, 'wild', 7, openNpcSenses(map));

    expect(result.moveOrders).toHaveLength(1);
    const step = fixtureValue(result.moveOrders[0]).toCoord;
    expect(hexKey(step)).not.toBe('11,10');
    expect(['10,11', '11,9']).toContain(hexKey(step));
    expect(hexDistance(step, lair.position)).toBeLessThanOrEqual(BEAST_DEFINITIONS[lair.beastId].leashRadius);
  });
});

describe('#2253 decoupled Beast situation puzzles', () => {
  it('puzzle 9 (obstacle detour pursuit inside leash): detours around an impassable mountain tile to close distance on an intruder inside the leash', () => {
    const map = tinyMap({
      '10,10': 'forest',
      '11,10': 'mountain',
      '11,9': 'plains',
      '10,9': 'plains',
      '12,9': 'plains',
    });
    const lair = makeLair({ position: { q: 10, r: 10 }, status: 'awake', unitIds: ['boar-detour'] });
    const boar = makeUnit({ id: 'boar-detour', type: 'beast_boar', owner: 'beasts', position: { q: 10, r: 10 }, movementPointsLeft: 2 });
    const intruder = makeUnit({ id: 'intruder', position: { q: 12, r: 9 } });

    const result = processBeasts([lair], map, [intruder], [boar], 1, 'wild', 7, openNpcSenses(map));

    expect(result.moveOrders).toEqual([expect.objectContaining({ unitId: 'boar-detour', toCoord: { q: 11, r: 9 } })]);
    expect(hexDistance(result.moveOrders[0]!.toCoord, lair.position)).toBeLessThanOrEqual(BEAST_DEFINITIONS.giant_boar.leashRadius);
  });

  it('puzzle 10 (leash boundary return): disengages when the intruder leaves the leash and steps back toward its lair', () => {
    const map = tinyMap({
      '10,10': 'forest',
      '11,10': 'plains',
      '12,10': 'plains',
      '13,10': 'plains',
      '14,10': 'plains',
      '15,10': 'plains',
    });
    const lair = makeLair({ position: { q: 10, r: 10 }, status: 'awake', unitIds: ['boar-edge'] });
    const boar = makeUnit({ id: 'boar-edge', type: 'beast_boar', owner: 'beasts', position: { q: 13, r: 10 }, movementPointsLeft: 2 });
    const outsideIntruder = makeUnit({ id: 'outside', position: { q: 15, r: 10 } });

    const result = processBeasts([lair], map, [outsideIntruder], [boar], 1, 'wild', 7, openNpcSenses(map));

    expect(result.attackOrders).toEqual([]);
    // #2311: it walks its whole movement home, not one tile.
    expect(result.moveOrders).toEqual([expect.objectContaining({ unitId: 'boar-edge', toCoord: { q: 11, r: 10 } })]);
    expect(hexDistance(result.moveOrders[0]!.toCoord, lair.position)).toBeLessThan(hexDistance(boar.position, lair.position));
  });
});

describe('a beast hunts what it can walk to (#2302)', () => {
  it('goes after the intruder on its own shore, not the nearer one across a strait', () => {
    const strait = Object.fromEntries([0, 1, 2, 3, 4, 5, 6, 7].map(r => [`6,${r}`, { terrain: 'ocean' as const }]));
    const ashore = { q: 2, r: 3 };
    const state = createMicroBoard({ seed: 'boar-strait', width: 12, height: 8, tiles: strait });
    const lair = makeLair({ status: 'awake', position: { q: 5, r: 3 }, unitIds: ['beast-1'] });
    const beast = makeUnit({ id: 'beast-1', type: 'beast_boar', owner: 'beasts', position: { q: 5, r: 3 } });
    const intruders = [makeUnit({ id: 'across', position: { q: 7, r: 3 } }), makeUnit({ id: 'ashore', position: ashore })];

    const result = processBeasts([lair], state.map, intruders, [beast], 1, 'wild', 7, openNpcSenses(state.map));

    // Two movement points from three tiles away: it ends beside the one it can walk to.
    expect(hexDistance(fixtureValue(result.moveOrders[0]).toCoord, ashore)).toBe(1);
  });

  it('ignores embarked cargo units when building the ground occupancy map', () => {
    const map = tinyMap({
      '10,10': 'forest',
      '11,10': 'plains',
      '12,10': 'plains',
    });
    const lair = makeLair({ position: { q: 10, r: 10 }, status: 'awake', unitIds: ['boar-1'] });
    const boar = makeUnit({ id: 'boar-1', type: 'beast_boar', owner: 'beasts', position: { q: 10, r: 10 }, movementPointsLeft: 2 });
    const embarkedCargo = makeUnit({ id: 'cargo-1', position: { q: 11, r: 10 }, transportId: 'ship-1' });
    const intruder = makeUnit({ id: 'intruder-1', position: { q: 12, r: 10 } });

    const result = processBeasts([lair], map, [intruder], [boar], 1, 'wild', 7, openNpcSenses(map), new Set(), [boar, embarkedCargo, intruder]);

    expect(result.moveOrders).toEqual([expect.objectContaining({ unitId: 'boar-1', toCoord: { q: 11, r: 10 } })]);
  });

  it('skips dead/air-based occupants and dead or non-finite-MP beasts for regen and orders', () => {
    const map = tinyMap({
      '10,10': 'forest',
      '11,10': 'plains',
      '12,10': 'plains',
    });
    const lair = makeLair({ position: { q: 10, r: 10 }, status: 'awake', unitIds: ['dead-boar', 'nan-mp-boar'] });
    const deadBoar = makeUnit({ id: 'dead-boar', type: 'beast_boar', owner: 'beasts', position: { q: 10, r: 10 }, health: 0, movementPointsLeft: 2 });
    const nanMpBoar = makeUnit({ id: 'nan-mp-boar', type: 'beast_boar', owner: 'beasts', position: { q: 10, r: 10 }, health: 80, movementPointsLeft: Number.NaN });
    const intruder = makeUnit({ id: 'intruder-1', position: { q: 11, r: 10 } });

    const result = processBeasts([lair], map, [intruder], [deadBoar, nanMpBoar], 1, 'wild', 7, openNpcSenses(map), new Set(), [deadBoar, nanMpBoar, intruder]);

    expect(result.regenOrders.some(order => order.unitId === 'dead-boar')).toBe(false);
    expect(result.attackOrders).toEqual([]);
    expect(result.moveOrders).toEqual([]);
  });

  it('ignores dead, embarked, and air-based units in isCivUnitInBeastTerritory', async () => {
    const { isCivUnitInBeastTerritory } = await import('@/systems/beast-system');
    const map = tinyMap({ '10,10': 'forest', '11,10': 'plains' });
    const lair = makeLair({ position: { q: 10, r: 10 }, status: 'awake', unitIds: ['boar-1'] });
    const deadUnit = makeUnit({ id: 'u-dead', owner: 'player', position: { q: 10, r: 10 }, health: 0 });
    const embarkedUnit = makeUnit({ id: 'u-emb', owner: 'player', position: { q: 10, r: 10 }, transportId: 'ship-1' });
    const airUnit = makeUnit({ id: 'u-air', owner: 'player', position: { q: 10, r: 10 }, airBase: { kind: 'city', cityId: 'c1' } });
    const fakeState = {
      map,
      beasts: { mode: 'wild', lairs: { [lair.id]: lair }, pendingHoardChoices: [] },
      units: { 'u-dead': deadUnit, 'u-emb': embarkedUnit, 'u-air': airUnit },
    } as unknown as Parameters<typeof isCivUnitInBeastTerritory>[0];
    expect(isCivUnitInBeastTerritory(fakeState, 'player')).toBe(false);

    const liveUnit = makeUnit({ id: 'u-live', owner: 'player', position: { q: 10, r: 10 }, health: 100 });
    const elimState = {
      map,
      civilizations: { player: { id: 'player', isEliminated: true } },
      beasts: { mode: 'wild', lairs: { [lair.id]: lair }, pendingHoardChoices: [] },
      units: { 'u-live': liveUnit },
    } as unknown as Parameters<typeof isCivUnitInBeastTerritory>[0];
    expect(isCivUnitInBeastTerritory(elimState, 'player')).toBe(false);
  });

  it('produces identical attack and move orders regardless of lair/unit insertion order across save-reload', () => {
    const map = tinyMap({
      '10,10': 'forest',
      '11,10': 'plains',
      '12,10': 'plains',
    });
    const wildLair = makeLair({ id: 'lair-1', beastId: 'dune_wurm', position: { q: 10, r: 10 }, status: 'awake', unitIds: ['wurm-1'] });
    const huntLair = makeLair({ id: 'hunt-lair-crisis-1', beastId: 'dire_wolf', position: { q: 12, r: 10 }, status: 'awake', unitIds: ['wolf-1'] });
    const wurm = makeUnit({ id: 'wurm-1', type: 'beast_wurm', owner: 'beasts', position: { q: 10, r: 10 }, movementPointsLeft: 2 });
    const wolf = makeUnit({ id: 'wolf-1', type: 'beast_wolf', owner: 'beasts', position: { q: 12, r: 10 }, movementPointsLeft: 2 });
    const intruder = makeUnit({ id: 'intruder-1', owner: 'player', position: { q: 11, r: 10 } });

    const insertionOrder = processBeasts(
      [wildLair, huntLair], map, [intruder], [wurm, wolf], 4, 'wild', 42, openNpcSenses(map), new Set(), [wurm, wolf, intruder],
    );
    const sortedReloadOrder = processBeasts(
      [huntLair, wildLair], map, [intruder], [wolf, wurm], 4, 'wild', 42, openNpcSenses(map), new Set(), [wolf, wurm, intruder],
    );

    expect(insertionOrder.attackOrders).toStrictEqual(sortedReloadOrder.attackOrders);
    expect(insertionOrder.moveOrders).toStrictEqual(sortedReloadOrder.moveOrders);
    expect(insertionOrder.updatedLairs.map(l => l.id)).toEqual(sortedReloadOrder.updatedLairs.map(l => l.id));
  });

  it('scales beast trophy gold per turn above Era 4 while preserving early-era base yields (#2333 F7)', () => {
    expect(getBeastTrophyGoldPerTurn(1, 10)).toBe(0);
    expect(getBeastTrophyGoldPerTurn(2, 1)).toBe(3);
    expect(getBeastTrophyGoldPerTurn(2, 4)).toBe(3);
    expect(getBeastTrophyGoldPerTurn(3, 4)).toBe(5);
    expect(getBeastTrophyGoldPerTurn(4, 4)).toBe(8);
    expect(getBeastTrophyGoldPerTurn(2, 8)).toBe(6);
    expect(getBeastTrophyGoldPerTurn(3, 8)).toBe(10);
    expect(getBeastTrophyGoldPerTurn(4, 8)).toBe(16);
    expect(getBeastTrophyGoldPerTurn(4, 12)).toBe(24);
  });
});

describe('#2333 F8: beasts you meet more often', () => {
  function createGameWithAwakeLair(beastId: BeastLair['beastId'], position: { q: number; r: number }) {
    const state = createMicroBoard({ seed: 'f8-beast-seed', width: 20, height: 20, civs: { player: { civType: 'rome' } } });
    const beastUnitId = `beast-${beastId}-1`;
    state.units[beastUnitId] = makeUnit({
      id: beastUnitId,
      type: BEAST_DEFINITIONS[beastId].unitType,
      owner: BEAST_OWNER,
      position,
    });
    state.beasts = {
      mode: 'wild',
      lairs: {
        [`lair-${beastId}`]: makeLair({
          id: `lair-${beastId}`,
          beastId,
          position,
          status: 'awake',
          unitIds: [beastUnitId],
        }),
      },
      sightingsByCiv: {},
    };
    return state;
  }

  it('widens effective leash radius as an awake lair grows, with a gentler cap on Explorer', () => {
    const base = BEAST_DEFINITIONS.giant_boar.leashRadius; // 3
    expect(getEffectiveBeastLeashRadius('giant_boar', 0, 'standard')).toBe(base);
    expect(getEffectiveBeastLeashRadius('giant_boar', 2, 'standard')).toBe(base + 1);
    expect(getEffectiveBeastLeashRadius('giant_boar', 4, 'standard')).toBe(base + 2);
    expect(getEffectiveBeastLeashRadius('giant_boar', 5, 'standard')).toBe(base + 2);

    expect(getEffectiveBeastLeashRadius('giant_boar', 2, 'explorer')).toBe(base);
    expect(getEffectiveBeastLeashRadius('giant_boar', 3, 'explorer')).toBe(base + 1);
    expect(getEffectiveBeastLeashRadius('giant_boar', 5, 'explorer')).toBe(base + 1);
  });

  it('lets a grown lair perceive and stalk an intruder beyond its base leash radius', () => {
    const map = tinyMap({
      '10,10': 'forest',
      '11,10': 'plains',
      '12,10': 'plains',
      '13,10': 'plains',
      '14,10': 'plains',
    });
    const baseLair = makeLair({ position: { q: 10, r: 10 }, status: 'awake', strength: 0, unitIds: ['beast-1'] });
    const grownLair = makeLair({ position: { q: 10, r: 10 }, status: 'awake', strength: 4, unitIds: ['beast-1'] });
    const beast = makeUnit({ id: 'beast-1', type: 'beast_boar', owner: 'beasts', position: { q: 10, r: 10 }, movementPointsLeft: 2 });
    const intruder = makeUnit({ id: 'intruder-1', owner: 'player', position: { q: 14, r: 10 } }); // distance 4 (> base leash 3)

    const atBase = processBeasts([baseLair], map, [intruder], [beast], 1, 'wild', 11, openNpcSenses(map));
    expect(atBase.moveOrders).toHaveLength(0);

    const atGrown = processBeasts([grownLair], map, [intruder], [beast], 1, 'wild', 11, openNpcSenses(map));
    expect(atGrown.moveOrders).toHaveLength(1);
    expect(fixtureValue(atGrown.moveOrders[0]).toCoord).toEqual({ q: 12, r: 10 });
  });

  it('collects civs with improvements, roads, or trade units inside an expanded lair radius', () => {
    const state = createGameWithAwakeLair('giant_boar', { q: 10, r: 10 });
    const me = state.currentPlayer;
    const tile = fixtureValue(owned(state, 'map').tiles[hexKey({ q: 13, r: 10 })]);
    tile.owner = me;
    tile.hasRoad = true;
    const lair = fixtureValue(owned(state, 'beasts').lairs['lair-giant_boar']);
    expect(collectThreatenedCivIdsForLair(state, lair, 2)).toEqual([]);
    expect(collectThreatenedCivIdsForLair(state, lair, 4)).toEqual([me]);
  });

  it('rampages an unguarded improvement or road only for grown non-calm beasts and never on city tiles', () => {
    const state = createGameWithAwakeLair('giant_boar', { q: 10, r: 10 });
    const me = state.currentPlayer;
    const targetCoord = { q: 11, r: 10 };
    const tile = fixtureValue(owned(state, 'map').tiles[hexKey(targetCoord)]);
    tile.owner = me;
    tile.improvement = 'farm';
    tile.improvementTurnsLeft = 0;
    tile.hasRoad = true;

    const lair = fixtureValue(owned(state, 'beasts').lairs['lair-giant_boar']);
    const beastId = fixtureValue(lair.unitIds[0]);
    fixtureValue(owned(state, 'units')[beastId]).position = targetCoord;

    // Strength 1 does not rampage yet
    lair.strength = 1;
    expect(applyBeastRampage(state, lair, 'wild').rampage).toBeUndefined();

    // Calm mode never rampages
    lair.strength = 2;
    expect(applyBeastRampage(state, lair, 'calm').rampage).toBeUndefined();

    // Standard strength 2 destroys the improvement first, then the road on a subsequent turn
    const first = applyBeastRampage(state, lair, 'wild');
    expect(fixtureValue(first.rampage).destroyed).toBe('improvement');
    expect(fixtureValue(first.state.map.tiles[hexKey(targetCoord)]).improvement).toBe('none');
    expect(fixtureValue(first.state.map.tiles[hexKey(targetCoord)]).hasRoad).toBe(true);

    const second = applyBeastRampage(first.state, lair, 'wild');
    expect(fixtureValue(second.rampage).destroyed).toBe('road');
    expect(fixtureValue(second.state.map.tiles[hexKey(targetCoord)]).hasRoad).toBe(false);
  });

  it('respawns a dormant wild lair after cooldown in unowned wilderness and retires Tier 1 in modern eras', () => {
    const state = createGameWithAwakeLair('giant_boar', { q: 10, r: 10 });
    // Ensure a variety of habitats exist on the micro-board for Tier 1–4 respawns
    fixtureValue(owned(state, 'map').tiles[hexKey({ q: 2, r: 2 })]).terrain = 'forest';
    fixtureValue(owned(state, 'map').tiles[hexKey({ q: 3, r: 2 })]).terrain = 'jungle';
    fixtureValue(owned(state, 'map').tiles[hexKey({ q: 4, r: 2 })]).terrain = 'desert';
    fixtureValue(owned(state, 'map').tiles[hexKey({ q: 5, r: 2 })]).terrain = 'mountain';
    const beasts = owned(state, 'beasts');
    const boarLair = fixtureValue(beasts.lairs['lair-giant_boar']);
    boarLair.status = 'claimed';
    boarLair.claimedBy = state.currentPlayer;
    boarLair.slainTurn = 10;
    boarLair.unitIds = [];

    // Before 30-turn cooldown: no respawn
    const earlyState = { ...state, turn: 35 };
    expect(tryRespawnWildBeastLair(earlyState, 123)).toBeUndefined();

    // After 30-turn cooldown: respawns a fresh dormant lair in unowned wilderness
    const readyState = { ...state, turn: 45 };
    const respawned = fixtureValue(tryRespawnWildBeastLair(readyState, 123));
    expect(respawned.status).toBe('dormant');
    expect(respawned.id).not.toBe('lair-giant_boar');
    expect(fixtureValue(readyState.map.tiles[hexKey(respawned.position)]).owner).toBeNull();

    // Modern era (Era 8+): Tier 1 species are excluded from wild respawns
    const modernCiv = fixtureValue(owned(state, 'civilizations')[state.currentPlayer]);
    modernCiv.techState.completed = [...modernCiv.techState.completed, 'railroads', 'combustion', 'flight'];
    const modernState = { ...state, turn: 80 };
    const modernRespawn = fixtureValue(tryRespawnWildBeastLair(modernState, 456));
    expect(BEAST_DEFINITIONS[modernRespawn.beastId].tier).toBeGreaterThanOrEqual(2);
  });
});

