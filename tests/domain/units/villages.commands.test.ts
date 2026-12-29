import type { WorkingState } from '@/core/working-state';
import { fixtureValue } from '../../helpers/fixture-value';
import { describe, it, expect } from 'vitest';
import { placeVillages, rollVillageOutcome, visitVillage } from '@/domain/units/villages.commands';
import { generateMap, findStartPositions } from '@/engine/worldgen/map-generator';
import { createNewGame } from '@/engine/setup/game-state';
import { hexKey, mapNeighbors } from '@/kernel/hex-utils';
import { hexDistance } from '@/kernel/deterministic-hex-plane';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { buildUnitOccupancy } from '@/domain/units/occupancy.queries';
import { TECH_TREE } from '@/domain/research/tech-definitions.catalog';
import { getTechById } from '@/domain/research/tech.queries';
import type { GameState } from '@/core/types';
import { owned, ownedFirst } from '../../helpers/owned-state';

/**
 * Hexes holding map units from more than one owner — the exact condition
 * `assertNoIllegalBlockingOccupancy` refuses at the end of every simulated round.
 */
function ownersSharingOneTile(state: GameState): string[] {
  const occupancy = buildUnitOccupancy(state.units);
  return Object.entries(occupancy.unitIdsByHex)
    .filter(([, unitIds]) => new Set(unitIds.map(id => occupancy.ownersByUnitId[id])).size > 1)
    .map(([hex]) => hex)
    .sort();
}

function makeMap(size: 'small' | 'medium' | 'large') {
  const dims = { small: { w: 30, h: 30 }, medium: { w: 50, h: 50 }, large: { w: 80, h: 80 } };
  const d = dims[size];
  return generateMap(d.w, d.h, `village-test-${size}`);
}

function makeGameState(): WorkingState {
  return createNewGame(undefined, 'village-game-test');
}

describe('placeVillages', () => {
  it('places up to 8 villages on a small map', () => {
    const map = makeMap('small');
    const starts = findStartPositions(map, ['civ-0', 'civ-1'], 'procedural', 'small', { seed: 'test' });
    const villages = placeVillages(map, starts, 'small', 'village-seed');
    expect(Object.keys(villages).length).toBeLessThanOrEqual(8);
    expect(Object.keys(villages).length).toBeGreaterThan(0);
  });

  it('places up to 12 villages on a medium map', () => {
    const map = makeMap('medium');
    const starts = findStartPositions(map, ['civ-0', 'civ-1', 'civ-2'], 'procedural', 'medium', { seed: 'test' });
    const villages = placeVillages(map, starts, 'medium', 'village-seed');
    expect(Object.keys(villages).length).toBeLessThanOrEqual(12);
    expect(Object.keys(villages).length).toBeGreaterThan(0);
  });

  it('places up to 20 villages on a large map', () => {
    const map = makeMap('large');
    const starts = findStartPositions(map, ['civ-0', 'civ-1', 'civ-2', 'civ-3'], 'procedural', 'large', { seed: 'test' });
    const villages = placeVillages(map, starts, 'large', 'village-seed');
    expect(Object.keys(villages).length).toBeLessThanOrEqual(20);
    expect(Object.keys(villages).length).toBeGreaterThan(0);
  });

  it('rejects the only candidate tile when it is adjacent across the wrap seam to a start (issue #520)', () => {
    const map = generateMap(30, 12, 'village-wrap-placement');
    map.wrapsHorizontally = true;
    for (const tile of Object.values(map.tiles)) tile.terrain = 'ocean';
    fixtureValue(map.tiles['29,5']).terrain = 'grassland';
    const startPositions = [{ q: 0, r: 5 }];

    const villages = placeVillages(map, startPositions, 'small', 'village-wrap-seed');

    expect(Object.values(villages).some(v => hexKey(v.position) === '29,5')).toBe(false);
  });

  it('enforces distance from start positions (min 4)', () => {
    const map = makeMap('medium');
    const starts = findStartPositions(map, ['civ-0', 'civ-1', 'civ-2'], 'procedural', 'medium', { seed: 'test' });
    const villages = placeVillages(map, starts, 'medium', 'village-dist-test');
    for (const v of Object.values(villages)) {
      for (const sp of starts) {
        expect(hexDistance(v.position, sp)).toBeGreaterThanOrEqual(4);
      }
    }
  });

  it('enforces distance between villages (min 3)', () => {
    const map = makeMap('medium');
    const starts = findStartPositions(map, ['civ-0', 'civ-1'], 'procedural', 'medium', { seed: 'test' });
    const villages = placeVillages(map, starts, 'medium', 'village-inter-test');
    const positions = Object.values(villages).map(v => v.position);
    for (let i = 0; i < positions.length; i++) {
      for (let j = i + 1; j < positions.length; j++) {
        expect(hexDistance(fixtureValue(positions[i]), fixtureValue(positions[j]))).toBeGreaterThanOrEqual(3);
      }
    }
  });

  it('does not place villages on wonder tiles', () => {
    const map = makeMap('medium');
    const hillTile = Object.values(map.tiles).find(t => t.terrain === 'hills')!;
    hillTile.wonder = 'crystal_caverns';

    const starts = findStartPositions(map, ['civ-0', 'civ-1'], 'procedural', 'medium', { seed: 'test' });
    const villages = placeVillages(map, starts, 'medium', 'village-wonder-test');
    for (const v of Object.values(villages)) {
      const tile = map.tiles[hexKey(v.position)];
      expect(fixtureValue(tile).wonder).toBeNull();
    }
  });
});

describe('visitVillage', () => {
  it('removes village from state on visit', () => {
    const state = makeGameState();
    state.tribalVillages = {
      'v1': { id: 'v1', position: { q: 5, r: 5 } },
    };

    const unit = ownedFirst(state.units, u => u.owner === 'player');
    unit.position = { q: 5, r: 5 };

    visitVillage(state, 'v1', unit, () => 0.1);
    expect(state.tribalVillages['v1']).toBeUndefined();
  });

  it('records tribal village visits into legendary wonder history once per civ and village', () => {
    const state = makeGameState();
    state.tribalVillages = {
      'v1': { id: 'v1', position: { q: 5, r: 5 } },
    };
    const unit = ownedFirst(state.units, u => u.owner === 'player');
    unit.position = { q: 5, r: 5 };

    visitVillage(state, 'v1', unit, () => 0.2);

    expect(state.legendaryWonderHistory?.discoveredSites).toContainEqual(
      expect.objectContaining({
        civId: 'player',
        siteId: 'v1',
        siteType: 'tribal-village',
      }),
    );
  });

  it('ambush never creates a barbarian on a tile another owner already occupies', () => {
    // #1480 follow-up / `lh-hotseat-medium` round 89: an ambush spawns its barbarians by
    // CREATION, which bypasses `validateUnitMove`'s stacking check. Filtering neighbours on
    // terrain alone let a barbarian warrior materialise on `mc-samarkand`'s archer tile — two
    // owners on one tile, exactly what `assertNoIllegalBlockingOccupancy` refuses. With every
    // passable neighbour occupied there is no legal spawn tile, so nothing may be created.
    const state = makeGameState();
    const villagePosition = { q: 5, r: 5 };
    state.tribalVillages = { v1: { id: 'v1', position: villagePosition } };
    const visitors = ownedFirst(state.units, u => u.owner === 'player');
    visitors.position = villagePosition;
    for (const coord of [villagePosition, ...mapNeighbors(state.map, villagePosition)]) {
      owned(state, 'map').tiles[hexKey(coord)] = {
        coord, terrain: 'grassland', elevation: 'lowland', resource: null,
        improvement: 'none', improvementTurnsLeft: 0, hasRiver: false, wonder: null, owner: null,
      } as never;
    }
    for (const coord of mapNeighbors(state.map, villagePosition)) {
      const occupier = createUnit('archer', 'mc-samarkand', coord, state.idCounters);
      state.units[occupier.id] = occupier;
    }

    const before = Object.keys(state.units).length;
    visitVillage(state, 'v1', visitors, () => 0.9); // 0.9 = ambush, spawn count 2

    expect(Object.keys(state.units).length).toBe(before);
    expect(ownersSharingOneTile(state)).toEqual([]);
  });

  it('ambush still spawns on a legal free neighbour when occupied tiles exist', () => {
    const state = makeGameState();
    const villagePosition = { q: 5, r: 5 };
    state.tribalVillages = { v1: { id: 'v1', position: villagePosition } };
    const visitors = ownedFirst(state.units, u => u.owner === 'player');
    visitors.position = villagePosition;
    const neighbors = mapNeighbors(state.map, villagePosition);
    for (const coord of [villagePosition, ...neighbors]) {
      owned(state, 'map').tiles[hexKey(coord)] = {
        coord, terrain: 'grassland', elevation: 'lowland', resource: null,
        improvement: 'none', improvementTurnsLeft: 0, hasRiver: false, wonder: null, owner: null,
      } as never;
    }
    const freeNeighbor = neighbors[neighbors.length - 1]!;
    for (const coord of neighbors.slice(0, -1)) {
      const occupier = createUnit('archer', 'mc-samarkand', coord, state.idCounters);
      state.units[occupier.id] = occupier;
    }

    const rolls = [0.9, 0.0]; // ambush, then one spawn
    visitVillage(state, 'v1', visitors, () => rolls.shift() ?? 0);

    const barbarians = Object.values(state.units).filter(unit => unit.owner === 'barbarian');
    expect(barbarians).toHaveLength(1);
    expect(hexKey(barbarians[0]!.position)).toBe(hexKey(freeNeighbor));
    expect(ownersSharingOneTile(state)).toEqual([]);
  });

  it('gold outcome adds gold to civ', () => {
    const state = makeGameState();
    state.tribalVillages = {
      'v1': { id: 'v1', position: { q: 5, r: 5 } },
    };
    const unit = ownedFirst(state.units, u => u.owner === 'player');
    unit.position = { q: 5, r: 5 };
    const goldBefore = fixtureValue(state.civilizations.player).gold;

    visitVillage(state, 'v1', unit, () => 0.1); // 0.1 < 0.25 = gold
    expect(fixtureValue(state.civilizations.player).gold).toBeGreaterThan(goldBefore);
  });

  it('spain receives increased village gold rewards', () => {
    const state = makeGameState();
    owned(state.civilizations, 'player').civType = 'spain';
    state.tribalVillages = {
      'v1': { id: 'v1', position: { q: 5, r: 5 } },
    };
    const unit = ownedFirst(state.units, u => u.owner === 'player');
    unit.position = { q: 5, r: 5 };
    const goldBefore = fixtureValue(state.civilizations.player).gold;

    visitVillage(state, 'v1', unit, () => 0.1);
    expect(fixtureValue(state.civilizations.player).gold - goldBefore).toBeGreaterThan(25);
  });

  it('illness outcome reduces unit HP (min 1)', () => {
    const state = makeGameState();
    state.tribalVillages = {
      'v1': { id: 'v1', position: { q: 5, r: 5 } },
    };
    const unit = ownedFirst(state.units, u => u.owner === 'player');
    unit.position = { q: 5, r: 5 };
    unit.health = 30;

    visitVillage(state, 'v1', unit, () => 0.96); // 0.96 > 0.95 = illness
    const visitor = state.units[unit.id]!;
    expect(visitor.health).toBeLessThan(30);
    expect(visitor.health).toBeGreaterThanOrEqual(1);
  });

  it('free unit outcome spawns unit at village position', () => {
    const state = makeGameState();
    state.tribalVillages = {
      'v1': { id: 'v1', position: { q: 5, r: 5 } },
    };
    const unit = ownedFirst(state.units, u => u.owner === 'player');
    unit.position = { q: 5, r: 5 };
    const unitCountBefore = Object.keys(state.units).length;

    visitVillage(state, 'v1', unit, () => 0.7); // 0.7 = free_unit
    expect(Object.keys(state.units).length).toBeGreaterThan(unitCountBefore);
  });

  it('a Viking village recruit carries the raiders\' +1 movement, as a trained one does', () => {
    const state = makeGameState();
    owned(state.civilizations, 'player').civType = 'viking';
    state.tribalVillages = { 'v1': { id: 'v1', position: { q: 5, r: 5 } } };
    const unit = ownedFirst(state.units, u => u.owner === 'player');
    unit.position = { q: 5, r: 5 };
    const before = new Set(Object.keys(state.units));

    visitVillage(state, 'v1', unit, () => 0.7); // free_unit, then a warrior

    const recruit = Object.values(state.units).find(u => !before.has(u.id))!;
    expect(recruit).toMatchObject({ type: 'warrior', movementBonus: 1 });
  });

  it('science outcome teaches partial progress instead of completing a fresh starter tech', () => {
    const state = makeGameState();
    owned(owned(state.civilizations, 'player'), 'techState').currentResearch = 'fire';
    owned(owned(state.civilizations, 'player'), 'techState').researchProgress = 0;
    state.tribalVillages = {
      'v1': { id: 'v1', position: { q: 5, r: 5 } },
    };
    const unit = ownedFirst(state.units, u => u.owner === 'player');
    unit.position = { q: 5, r: 5 };
    const fire = getTechById('fire')!;
    const rolls = [0.5, 0.999];

    const result = visitVillage(state, 'v1', unit, () => rolls.shift() ?? 0);

    expect(result.outcome).toBe('science');
    expect(fixtureValue(state.civilizations.player).techState.completed).not.toContain('fire');
    // The deterministic reward roll is 8.  Under the former 9-cost Fire
    // table the completion cap bound it to cost - 1; the MR3 cost is higher,
    // so the same reward remains a partial grant without completing research.
    expect(fixtureValue(state.civilizations.player).techState.researchProgress).toBe(Math.min(8, fire.cost - 1));
    expect(result.message).toContain('getting closer to understanding Fire');
  });

  it('free tech outcome advances into queued research when completing current research', () => {
    const state = makeGameState();
    const otherStarterTechs = TECH_TREE
      .filter(tech => tech.prerequisites.length === 0 && tech.id !== 'fire')
      .map(tech => tech.id);
    owned(owned(state.civilizations, 'player'), 'techState').completed = otherStarterTechs;
    owned(owned(state.civilizations, 'player'), 'techState').currentResearch = 'fire';
    owned(owned(state.civilizations, 'player'), 'techState').researchQueue = ['writing'];
    owned(owned(state.civilizations, 'player'), 'techState').researchProgress = 3;
    state.tribalVillages = {
      'v1': { id: 'v1', position: { q: 5, r: 5 } },
    };
    const unit = ownedFirst(state.units, u => u.owner === 'player');
    unit.position = { q: 5, r: 5 };
    const availableTechs = TECH_TREE.filter(tech =>
      !fixtureValue(state.civilizations.player).techState.completed.includes(tech.id)
      && tech.prerequisites.every(prerequisite => fixtureValue(state.civilizations.player).techState.completed.includes(prerequisite)),
    );
    const fireIndex = availableTechs.findIndex(tech => tech.id === 'fire');
    const rolls = [0.84, (fireIndex + 0.1) / availableTechs.length];

    const result = visitVillage(state, 'v1', unit, () => rolls.shift() ?? 0);

    expect(result.outcome).toBe('free_tech');
    expect(fixtureValue(state.civilizations.player).techState.completed).toContain('fire');
    expect(fixtureValue(state.civilizations.player).techState.currentResearch).toBe('writing');
    expect(fixtureValue(state.civilizations.player).techState.researchQueue).toEqual([]);
    expect(fixtureValue(state.civilizations.player).techState.researchProgress).toBe(0);
  });

  it('ignores stale foreign city IDs in civ.cities for food outcome and falls back to gold', () => {
    const state = createNewGame({ civType: 'rome', mapSize: 'small', opponentCount: 1, gameTitle: 'v-food', seed: 'v-food-stale' });
    const foreignCityId = 'city-foreign-stale';
    state.cities[foreignCityId] = {
      id: foreignCityId, name: 'Foreign', owner: 'ai-1', position: { q: 1, r: 1 },
      population: 1, food: 10, foodNeeded: 20, buildings: [], productionQueue: [],
      productionProgress: 0, ownedTiles: [], workedTiles: [], focus: 'balanced',
      unrestLevel: 0, unrestTurns: 0, spyUnrestBonus: 0,
    } as any;
    owned(state.civilizations, 'player').cities = [foreignCityId];
    const unit = Object.values(state.units).find(u => u.owner === 'player')!;
    const villageId = 'v-stale-food';
    state.tribalVillages[villageId] = { id: villageId, position: { ...unit.position } };
    const goldBefore = fixtureValue(state.civilizations.player).gold;

    const result = visitVillage(state, villageId, unit, () => 0.3);

    expect(result.outcome).toBe('food');
    expect(fixtureValue(state.cities[foreignCityId]).food).toBe(10);
    expect(fixtureValue(state.civilizations.player).gold).toBeGreaterThan(goldBefore);
  });

  it('ignores village visits from eliminated civilizations and does not resurrect 0-HP units on illness', () => {
    const elimState = makeGameState();
    owned(elimState.civilizations, 'player').isEliminated = true;
    const elimUnit = ownedFirst(elimState.units, u => u.owner === 'player');
    elimState.tribalVillages = { 'v-elim': { id: 'v-elim', position: { ...elimUnit.position } } };
    const resElim = visitVillage(elimState, 'v-elim', elimUnit, () => 0.1);
    expect(resElim.message).toBe('');
    expect(elimState.tribalVillages['v-elim']).toEqual({ id: 'v-elim', position: elimUnit.position });

    const state = makeGameState();
    const deadUnit = ownedFirst(state.units, u => u.owner === 'player');
    deadUnit.health = 0;
    state.tribalVillages = { 'v-ill': { id: 'v-ill', position: { ...deadUnit.position } } };
    const resIll = visitVillage(state, 'v-ill', deadUnit, () => 0.96);
    expect(resIll.message).toBe('');
    expect(state.tribalVillages['v-ill']).toEqual({ id: 'v-ill', position: deadUnit.position });
    expect(state.units[deadUnit.id]?.health).toBe(0);
  });
});

describe('rollVillageOutcome', () => {
  it('returns gold for rng < 0.25', () => {
    expect(rollVillageOutcome(0.1)).toBe('gold');
  });

  it('returns food for rng 0.25-0.45', () => {
    expect(rollVillageOutcome(0.3)).toBe('food');
  });

  it('returns science for rng 0.45-0.69', () => {
    expect(rollVillageOutcome(0.5)).toBe('science');
    expect(rollVillageOutcome(0.68)).toBe('science');
  });

  it('returns free_unit for rng 0.69-0.84', () => {
    expect(rollVillageOutcome(0.7)).toBe('free_unit');
    expect(rollVillageOutcome(0.83)).toBe('free_unit');
  });

  it('returns free_tech for rng 0.84-0.85', () => {
    expect(rollVillageOutcome(0.84)).toBe('free_tech');
  });

  it('returns ambush for rng 0.85-0.95', () => {
    expect(rollVillageOutcome(0.9)).toBe('ambush');
  });

  it('returns illness for rng >= 0.95', () => {
    expect(rollVillageOutcome(0.96)).toBe('illness');
  });

  it('keeps full tech rare while making research hints common', () => {
    const outcomes = Array.from(
      { length: 1000 },
      (_, i) => rollVillageOutcome((i + 0.5) / 1000),
    );
    const fullTechCount = outcomes.filter(outcome => outcome === 'free_tech').length;
    const scienceCount = outcomes.filter(outcome => outcome === 'science').length;

    expect(fullTechCount).toBeLessThanOrEqual(15);
    expect(scienceCount).toBeGreaterThanOrEqual(230);
  });

  it('visitVillage ignores dead, embarked, and air-based units without consuming the village', async () => {
    const state = createNewGame(undefined, 'village-inactive-unit', 'small') as WorkingState;
    state.tribalVillages['v-guard'] = { id: 'v-guard', position: { q: 2, r: 2 } };
    const baseUnit = createUnit('scout', 'player', { q: 2, r: 2 }, { nextUnitId: 100, nextCityId: 1, nextCampId: 1, nextQuestId: 1 });

    expect(visitVillage(state, 'v-guard', { ...baseUnit, health: 0 }, () => 0.1).message).toBe('');
    expect(state.tribalVillages['v-guard']).toEqual({ id: 'v-guard', position: { q: 2, r: 2 } });

    expect(visitVillage(state, 'v-guard', { ...baseUnit, transportId: 'ship-1' }, () => 0.1).message).toBe('');
    expect(state.tribalVillages['v-guard']).toEqual({ id: 'v-guard', position: { q: 2, r: 2 } });

    expect(visitVillage(state, 'v-guard', { ...baseUnit, airBase: { kind: 'city', cityId: 'c1' } }, () => 0.1).message).toBe('');
    expect(state.tribalVillages['v-guard']).toEqual({ id: 'v-guard', position: { q: 2, r: 2 } });

    expect(visitVillage(state, 'v-guard', { ...baseUnit, owner: 'barbarian' }, () => 0.1).message).toBe('');
    expect(state.tribalVillages['v-guard']).toEqual({ id: 'v-guard', position: { q: 2, r: 2 } });

    expect(visitVillage(state, 'v-guard', { ...baseUnit, health: Number.NaN }, () => 0.1).message).toBe('');
    expect(state.tribalVillages['v-guard']).toEqual({ id: 'v-guard', position: { q: 2, r: 2 } });

    owned(state.civilizations, 'player').gold = Number.NaN;
    const goldOutcome = visitVillage(state, 'v-guard', baseUnit, () => 0.1);
    expect(goldOutcome.outcome).toBe('gold');
    expect(Number.isFinite(fixtureValue(state.civilizations.player).gold)).toBe(true);
    expect(fixtureValue(state.civilizations.player).gold).toBeGreaterThan(0);

    state.tribalVillages['v-tech'] = { id: 'v-tech', position: { q: 2, r: 2 } };
    const { TECH_TREE } = await import('@/domain/research/tech-definitions.catalog');
    const completed = fixtureValue(state.civilizations.player).techState.completed;
    const firstAvailable = TECH_TREE.find(t => !completed.includes(t.id) && t.prerequisites.every(p => completed.includes(p)))!;
    owned(state.civilizations, 'player').techState.currentResearch = firstAvailable.id;
    owned(state.civilizations, 'player').techState.researchProgress = Number.NaN;
    let callIdx = 0;
    const freeTechOutcome = visitVillage(state, 'v-tech', baseUnit, () => (callIdx++ === 0 ? 0.845 : 0));
    expect(freeTechOutcome.outcome).toBe('free_tech');
    expect(fixtureValue(state.civilizations.player).techState.completed).toContain(firstAvailable.id);
    expect(Number.isFinite(fixtureValue(state.civilizations.player).techState.researchProgress)).toBe(true);
  });
});
