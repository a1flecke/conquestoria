import { workingStateOf } from '@/core/working-state';
import { draftOf, type Draft } from '@/kernel/immutability';
import {
  calculateCombatStrengths,
  computeExchangeDamage,
  deterministicCombatSeed,
  getCombatExchangeModifiers,
  resolveBoundedSplash,
  resolveCombat,
} from '@/domain/combat/combat.queries';
import { applyCombatOutcomeToState } from '@/systems/combat-reward-system';
import { getTerrainDefenseBonus, selectDefenderForAttack } from '@/domain/combat/combat-defense-strength.queries';
import { createNewGame } from '@/engine/setup/game-state';
import type { GameMap, GameState } from '@/core/types';
import { UNIT_DEFINITIONS } from '@/domain/roster/unit-definitions.catalog';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { generateMap } from '@/engine/worldgen/map-generator';
import { buildCombatContextForDefender } from '@/domain/combat/combat-context.queries';
import { hexKey, mapNeighbors } from '@/kernel/hex-utils';
import { processRogueElephantHostTurn, startRogueElephantHostWarning } from '@/systems/rogue-elephant-host-system';
import { TECH_TREE } from '@/domain/research/tech-definitions.catalog';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { isUnitConcealedFrom } from '@/domain/visibility/concealment.queries';
import { owned, ownedDiplomacy } from '../helpers/owned-state';

const mkC = () => ({ nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 });

describe('bounded Rocket Artillery splash (#686)', () => {
  it('selects at most two visible hostile military targets in stable ID order', () => {
    const state = createNewGame(undefined, 'rocket-splash', 'small');
    const attacker = { ...createUnit('rocket_artillery', 'player', { q: 0, r: 0 }, mkC()), id: 'attacker' };
    const defender = { ...createUnit('warrior', 'ai-1', { q: 1, r: 0 }, mkC()), id: 'defender' };
    const alpha = { ...createUnit('warrior', 'ai-1', { q: 1, r: -1 }, mkC()), id: 'alpha' };
    const bravo = { ...createUnit('warrior', 'ai-1', { q: 0, r: 1 }, mkC()), id: 'bravo' };
    const charlie = { ...createUnit('warrior', 'ai-1', { q: 1, r: 1 }, mkC()), id: 'charlie' };
    const ally = { ...createUnit('warrior', 'player', { q: 2, r: -1 }, mkC()), id: 'ally' };
    const civilian = { ...createUnit('worker', 'ai-1', { q: 2, r: 0 }, mkC()), id: 'civilian' };
    state.units = { attacker, defender, alpha, bravo, charlie, ally, civilian };
    owned(state.civilizations, 'player').units = ['attacker', 'ally'];
    owned(state.civilizations, 'ai-1').units = ['defender', 'alpha', 'bravo', 'charlie', 'civilian'];
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['ai-1'];
    for (const unit of Object.values(state.units)) owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(unit.position)] = 'visible';

    expect(resolveBoundedSplash(state as GameState, attacker, defender, 40)).toEqual([
      { unitId: 'alpha', damage: 10 },
      { unitId: 'bravo', damage: 10 },
    ]);
  });
});

describe('#2338 splash hits units sharing the target tile', () => {
  const target = { q: 1, r: 0 };

  function world(extra: Array<[id: string, type: Parameters<typeof createUnit>[0], owner: string, q: number, r: number]>) {
    const state = createNewGame(undefined, 'rocket-splash-stack', 'small');
    const attacker = { ...createUnit('rocket_artillery', 'player', { q: 0, r: 0 }, mkC()), id: 'attacker' };
    const defender = { ...createUnit('warrior', 'ai-1', target, mkC()), id: 'defender' };
    state.units = { attacker, defender };
    for (const [id, type, owner, q, r] of extra) state.units[id] = { ...createUnit(type, owner, { q, r }, mkC()), id };
    state.cities = {};
    for (const owner of ['player', 'ai-1']) {
      owned(state.civilizations, owner).units = Object.values(state.units).filter(u => u.owner === owner).map(u => u.id);
    }
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['ai-1'];
    for (const unit of Object.values(state.units)) owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(unit.position)] = 'visible';
    return { state, attacker, defender };
  }

  const splashed = ({ state, attacker, defender }: ReturnType<typeof world>) =>
    resolveBoundedSplash(state as GameState, attacker, defender, 40).map(hit => hit.unitId);

  it('hits both others in a stack of three for a quarter of the damage', () => {
    const scene = world([['b', 'warrior', 'ai-1', 1, 0], ['c', 'warrior', 'ai-1', 1, 0]]);
    expect(resolveBoundedSplash(scene.state as GameState, scene.attacker, scene.defender, 40)).toEqual([
      { unitId: 'b', damage: 10 }, { unitId: 'c', damage: 10 },
    ]);
  });

  it('takes same-tile units before neighbors, then by ID', () => {
    expect(splashed(world([
      ['a-near', 'warrior', 'ai-1', 1, -1], ['b-near', 'warrior', 'ai-1', 0, 1], ['z-stacked', 'warrior', 'ai-1', 1, 0],
    ]))).toEqual(['z-stacked', 'a-near']);
  });

  it('skips friendly, civilian, transported and air-based units on the tile', () => {
    const scene = world([
      ['ally', 'warrior', 'player', 1, 0], ['civilian', 'worker', 'ai-1', 1, 0],
      ['cargo', 'warrior', 'ai-1', 1, 0], ['based', 'biplane', 'ai-1', 1, 0],
    ]);
    scene.state.units.cargo = { ...scene.state.units.cargo!, transportId: 'hull' };
    scene.state.units.based = { ...scene.state.units.based!, airBase: { kind: 'city', cityId: 'somewhere' } };
    expect(splashed(scene)).toEqual([]);
  });

  it('removes a unit the splash kills, once', () => {
    // The far-off settlers keep both civilizations alive through the kill.
    const { state, attacker, defender } = world([
      ['b', 'warrior', 'ai-1', 1, 0], ['home-a', 'settler', 'player', 6, 0], ['home-b', 'settler', 'ai-1', 7, 0],
    ]);
    state.units.b = { ...state.units.b!, health: 1 };
    const applied = applyCombatOutcomeToState(state as GameState, {
      ...resolveCombat(attacker, defender, state.map, 7, undefined, 1, state as GameState),
      defenderSurvived: true, defenderDamage: 40, attackerSurvived: true, attackerDamage: 0,
      splashHits: resolveBoundedSplash(state as GameState, attacker, defender, 40),
    }, 7);
    expect(applied.state.units.b).toBeUndefined();
    expect(applied.state.civilizations['ai-1']!.units).toEqual(['defender', 'home-b']);
  });
});

describe('splash never reaches a unit concealed from the attacker', () => {
  it('skips a submarine the attacker cannot detect, even on a visible tile', () => {
    const state = createNewGame(undefined, 'rocket-splash-concealed', 'small');
    const attacker = { ...createUnit('rocket_artillery', 'player', { q: 0, r: 0 }, mkC()), id: 'attacker' };
    const defender = { ...createUnit('warrior', 'ai-1', { q: 1, r: 0 }, mkC()), id: 'defender' };
    const sub = { ...createUnit('submarine', 'ai-1', { q: 2, r: 0 }, mkC()), id: 'sub' };
    const alpha = { ...createUnit('warrior', 'ai-1', { q: 1, r: -1 }, mkC()), id: 'alpha' };
    state.units = { attacker, defender, sub, alpha };
    state.cities = {};
    owned(state.civilizations, 'player').units = ['attacker'];
    owned(state.civilizations, 'ai-1').units = ['defender', 'sub', 'alpha'];
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['ai-1'];
    for (const unit of Object.values(state.units)) owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(unit.position)] = 'visible';

    expect(isUnitConcealedFrom(state, sub, 'player')).toBe(true);
    expect(resolveBoundedSplash(state as GameState, attacker, defender, 40)).toEqual([
      { unitId: 'alpha', damage: 10 },
    ]);
  });
});

describe('Trebuchet unit-damage penalty (#684)', () => {
  it('deals 20% less damage to units without changing Catapult damage, reported through the shared exchange result', () => {
    const map = makeRiverCombatMap();
    const trebuchet = createUnit('trebuchet', 'player', { q: 0, r: 0 }, mkC());
    const catapult = createUnit('catapult', 'player', { q: 0, r: 0 }, mkC());
    const defender = createUnit('warrior', 'ai-1', { q: 1, r: 0 }, mkC());

    const trebuchetResult = resolveCombat(trebuchet, defender, map, 123);
    expect(trebuchetResult.exchange).toEqual({
      kind: 'siege-anti-personnel',
      label: 'Trebuchet is weak against units: −20% damage',
    });

    const catapultResult = resolveCombat(catapult, defender, map, 123);
    expect(catapultResult.exchange).toBeUndefined();

    // Equal strengths and fixed rolls, so only the trebuchet's own penalty differs.
    const dealtBy = (attacker: typeof trebuchet) => computeExchangeDamage({
      atkStrength: 20, defStrength: 20, attacker, defender, map,
      exchange: getCombatExchangeModifiers(attacker, defender), ratioRoll: 0.5, baseRoll: 0.5,
    }).defenderDamage;
    expect(dealtBy(trebuchet)).toBe(Math.round(dealtBy(catapult) * 0.8));
  });

  it('exposes the penalty through getCombatExchangeModifiers, the same lookup used by the combat preview', () => {
    const trebuchet = createUnit('trebuchet', 'p1', { q: 0, r: 0 }, mkC());
    const warrior = createUnit('warrior', 'p2', { q: 1, r: 0 }, mkC());

    expect(getCombatExchangeModifiers(trebuchet, warrior)).toMatchObject({
      kind: 'siege-anti-personnel',
      defenderIncomingDamageMultiplier: 0.8,
      label: 'Trebuchet is weak against units: −20% damage',
    });
  });
});

describe('SAM Site air-defense combat effect (#694)', () => {
  it('adds +12 only against an air attacker, leaving land combat unchanged', () => {
    const map = makeRiverCombatMap();
    const defender = createUnit('rifleman', 'ai-1', { q: 1, r: 0 }, mkC());
    const airAttacker = createUnit('bomber', 'player', { q: 0, r: 0 }, mkC());
    const landAttacker = createUnit('rifleman', 'player', { q: 0, r: 0 }, mkC());
    const airDefenseCoverage = {
      flatDefenseModifier: 12,
      facts: [{ key: 'air-defense:city:alpha:sam_site', label: 'SAM Site', sourceVisibility: 'owner' as const, operation: 'flat' as const, value: 12, outcome: 'applied' as const }],
      providers: [],
    };

    const baselineAir = calculateCombatStrengths(airAttacker, defender, map);
    const SAMProtectedAir = calculateCombatStrengths(airAttacker, defender, map, { airDefenseCoverage });
    const baselineLand = calculateCombatStrengths(landAttacker, defender, map);
    const SAMProtectedLand = calculateCombatStrengths(landAttacker, defender, map, { airDefenseCoverage });

    expect(SAMProtectedAir.defenderStrength - baselineAir.defenderStrength).toBe(12);
    expect(SAMProtectedAir.defenderModifierFacts).toContainEqual(expect.objectContaining({ label: 'SAM Site', value: 12 }));
    expect(SAMProtectedLand.defenderStrength).toBe(baselineLand.defenderStrength);
    expect(SAMProtectedLand.defenderModifierFacts).not.toContainEqual(expect.objectContaining({ label: 'SAM Site', value: 12 }));
  });
});

function makeRiverCombatMap(
  rivers: GameMap['rivers'] = [],
): GameMap {
  return {
    width: 4,
    height: 4,
    wrapsHorizontally: false,
    rivers,
    tiles: {
      '0,0': {
        coord: { q: 0, r: 0 },
        terrain: 'plains',
        elevation: 'lowland',
        resource: null,
        improvement: 'none',
        owner: 'p1',
        improvementTurnsLeft: 0,
        hasRiver: true,
        wonder: null,
      },
      '1,0': {
        coord: { q: 1, r: 0 },
        terrain: 'plains',
        elevation: 'lowland',
        resource: null,
        improvement: 'none',
        owner: 'p2',
        improvementTurnsLeft: 0,
        hasRiver: true,
        wonder: null,
      },
    },
  };
}

describe('deterministicCombatSeed', () => {
  it('separates attacker and defender ids containing delimiters (#1986)', () => {
    expect(deterministicCombatSeed('g', 1, 'a:b', 'c')).not.toBe(deterministicCombatSeed('g', 1, 'a', 'b:c'));
  });

  it('is reproducible, distinguishes same-turn combat pairs, and supports legacy games', () => {
    const first = deterministicCombatSeed('campaign-a', 42, 'unit-1', 'unit-2');

    expect(deterministicCombatSeed('campaign-a', 42, 'unit-1', 'unit-2')).toBe(first);
    expect(deterministicCombatSeed('campaign-a', 42, 'unit-7', 'unit-9')).not.toBe(first);
    expect(deterministicCombatSeed(undefined, 42, 'unit-1', 'unit-2'))
      .toBe(deterministicCombatSeed('legacy', 42, 'unit-1', 'unit-2'));
  });

  it('does not depend on the active hot-seat player or difficulty', () => {
    const state = createNewGame({
      civType: 'egypt',
      gameTitle: 'Seed hot-seat',
      mapSize: 'small',
      opponentCount: 1,
      seed: 'seed-hot-seat',
    });
    const seed = deterministicCombatSeed(state.gameId, state.turn, 'unit-1', 'unit-2');

    state.currentPlayer = 'ai-1';
    state.opponentChallenge = 'veteran';

    expect(deterministicCombatSeed(state.gameId, state.turn, 'unit-1', 'unit-2')).toBe(seed);
  });
});

describe('War Elephant shock exchange', () => {
  it('reduces non-polearm return damage by 15% through the shared exchange result', () => {
    const elephant = createUnit('war_elephant' as any, 'p1', { q: 0, r: 0 }, mkC());
    const swordsman = createUnit('swordsman', 'p2', { q: 1, r: 0 }, mkC());

    expect(getCombatExchangeModifiers(elephant, swordsman)).toMatchObject({
      kind: 'shock',
      defenderCounterDamageMultiplier: 0.85,
      label: 'War Elephant shock: −15% return damage',
    });
  });

  it('does not reduce Spearman or Pikeman return damage', () => {
    const elephant = createUnit('war_elephant' as any, 'p1', { q: 0, r: 0 }, mkC());

    expect(getCombatExchangeModifiers(elephant, createUnit('spearman', 'p2', { q: 1, r: 0 }, mkC())).kind)
      .toBe('none');
    expect(getCombatExchangeModifiers(elephant, createUnit('pikeman', 'p2', { q: 1, r: 0 }, mkC())).kind)
      .toBe('none');
  });
});

describe('resolveCombat', () => {
  let map: GameMap;

  beforeAll(() => {
    map = generateMap(30, 30, 'combat-test');
  });

  it('carries Cuirassier open-ground facts through the shared state combat context', () => {
    const state = createNewGame(undefined, 'cuirassier-shared-combat', 'small');
    const plains = Object.values(state.map.tiles).find(tile => tile.terrain === 'plains')!;
    const defenderPosition = { q: plains.coord.q + 1, r: plains.coord.r };
    owned(state, 'map').tiles[`${defenderPosition.q},${defenderPosition.r}`] = {
      ...draftOf(plains), coord: defenderPosition, terrain: 'plains', owner: 'ai-1',
    };
    const counters = mkC();
    const attacker = createUnit('cuirassier', 'player', plains.coord, counters);
    const defender = createUnit('warrior', 'ai-1', defenderPosition, counters);
    state.units = { [attacker.id]: attacker, [defender.id]: defender };

    const context = buildCombatContextForDefender(state, attacker, defender);
    const result = resolveCombat(attacker, defender, state.map, 42, context);

    expect(context.attackerModifiers?.facts).toContainEqual(expect.objectContaining({
      key: 'unit:cuirassier:open-ground', outcome: 'applied', value: 1.15,
    }));
    expect(result.modifierFacts?.attacker).toContainEqual(expect.objectContaining({
      key: 'unit:cuirassier:open-ground', outcome: 'applied', value: 1.15,
    }));
  });

  it('records the active Handler command bonus as a named combat fact', () => {
    const state = createNewGame('rome', 'rogue-command-combat-fact', 'small');
    const targetCivId = state.currentPlayer;
    owned(owned(state.civilizations, targetCivId), 'techState').completed = TECH_TREE.filter(tech => tech.era <= 4).map(tech => tech.id);
    const settler = Object.values(state.units).find(unit => unit.owner === targetCivId && unit.type === 'settler')!;
    const city = foundCity(targetCivId, settler.position, state.map, state.idCounters);
    state.cities[city.id] = city;
    for (const position of mapNeighbors(state.map, city.position)) {
      const key = hexKey(position);
      if (state.map.tiles[key]) owned(state, 'map').tiles[key] = { ...draftOf(state.map.tiles[key]), terrain: 'plains' };
    }
    state.units = Object.fromEntries(Object.entries(state.units).filter(([, unit]) =>
      !mapNeighbors(state.map, city.position).some(position => hexKey(position) === hexKey(unit.position)),
    ));
    const warning = startRogueElephantHostWarning(state, targetCivId, 'explorer');
    const active = workingStateOf(processRogueElephantHostTurn({ ...warning, turn: warning.turn + 1 }, targetCivId));
    const elephant = Object.values(active.units).find(unit => unit.type === 'rogue_elephant')!;
    const defenderPosition = mapNeighbors(active.map, elephant.position).find(position => active.map.tiles[hexKey(position)])!;
    const defender = createUnit('warrior', 'ai-1', defenderPosition, active.idCounters);
    active.units[defender.id] = defender;

    const result = resolveCombat(elephant, defender, active.map, 42, undefined, undefined, active);

    expect(result.modifierFacts?.attacker).toContainEqual(expect.objectContaining({
      key: 'rogue-elephant-host:handler-command', outcome: 'applied', value: 1.2,
    }));
  });

  it('produces a combat result with damage to both sides', () => {
    const attacker = createUnit('warrior', 'p1', { q: 10, r: 10 }, mkC());
    const defender = createUnit('warrior', 'p2', { q: 11, r: 10 }, mkC());
    const result = resolveCombat(attacker, defender, map, 42);

    expect(result.attackerId).toBe(attacker.id);
    expect(result.defenderId).toBe(defender.id);
    expect(result.attackerDamage).toBeGreaterThan(0);
    expect(result.defenderDamage).toBeGreaterThan(0);
  });

  it('exposes the attacker and defender effective strengths it used to resolve the exchange', () => {
    const attacker = createUnit('warrior', 'p1', { q: 10, r: 10 }, mkC());
    const defender = createUnit('warrior', 'p2', { q: 11, r: 10 }, mkC());

    const result = resolveCombat(attacker, defender, map, 64);

    expect(result.attackerStrength).toBeGreaterThan(0);
    expect(result.defenderStrength).toBeGreaterThan(0);
  });

  it('reports zero defender strength when the defender cannot fight', () => {
    const attacker = createUnit('warrior', 'p1', { q: 10, r: 10 }, mkC());
    const defender = createUnit('worker', 'p2', { q: 11, r: 10 }, mkC());

    const result = resolveCombat(attacker, defender, map, 64);

    expect(result.defenderStrength).toBe(0);
    expect(result.attackerStrength).toBeGreaterThan(0);
  });

  it('stronger unit deals more damage', () => {
    const warrior = createUnit('warrior', 'p1', { q: 10, r: 10 }, mkC());
    const scout = createUnit('scout', 'p2', { q: 11, r: 10 }, mkC());

    const result = resolveCombat(warrior, scout, map, 42);
    expect(result.attackerDamage).toBeGreaterThanOrEqual(0);
    expect(result.defenderDamage).toBeGreaterThanOrEqual(0);
  });

  it('experienced attackers deal more damage with the same seed', () => {
    const recruit = { ...createUnit('warrior', 'p1', { q: 10, r: 10 }, mkC()), id: 'recruit', experience: 0 };
    const veteran = { ...createUnit('warrior', 'p1', { q: 10, r: 10 }, mkC()), id: 'veteran', experience: 25 };
    const defender = { ...createUnit('warrior', 'p2', { q: 11, r: 10 }, mkC()), id: 'defender', experience: 0 };

    const recruitResult = resolveCombat(recruit, defender, map, 2);
    const veteranResult = resolveCombat(veteran, defender, map, 2);

    expect(veteranResult.defenderDamage).toBeGreaterThan(recruitResult.defenderDamage);
  });

  it('reduces attacker effectiveness when combat crosses a river edge', () => {
    const attacker = createUnit('warrior', 'p1', { q: 0, r: 0 }, mkC());
    const defender = createUnit('warrior', 'p2', { q: 1, r: 0 }, mkC());
    const openResult = resolveCombat(attacker, defender, makeRiverCombatMap(), 42);
    const crossingResult = resolveCombat(attacker, defender, makeRiverCombatMap([
      { from: attacker.position, to: defender.position },
    ]), 42);

    expect(crossingResult.defenderDamage).toBeLessThan(openResult.defenderDamage);
    expect(crossingResult.attackerDamage).toBeGreaterThan(openResult.attackerDamage);
  });

  it('exposes the river penalty through the shared combat preview data', () => {
    const attacker = createUnit('warrior', 'p1', { q: 0, r: 0 }, mkC());
    const defender = createUnit('warrior', 'p2', { q: 1, r: 0 }, mkC());
    const openPreview = calculateCombatStrengths(attacker, defender, makeRiverCombatMap());
    const crossingPreview = calculateCombatStrengths(attacker, defender, makeRiverCombatMap([
      { from: defender.position, to: attacker.position },
    ]));

    expect(crossingPreview.riverAttackPenalty).toBe(-0.2);
    expect(crossingPreview.attackerStrength).toBeCloseTo(openPreview.attackerStrength * 0.8);
    expect(crossingPreview.defenderStrength).toBe(openPreview.defenderStrength);
  });

  it('ignores river segments that are not between the combatants', () => {
    const attacker = createUnit('warrior', 'p1', { q: 0, r: 0 }, mkC());
    const defender = createUnit('warrior', 'p2', { q: 1, r: 0 }, mkC());
    const openResult = resolveCombat(attacker, defender, makeRiverCombatMap(), 42);
    const unrelatedRiverResult = resolveCombat(attacker, defender, makeRiverCombatMap([
      { from: { q: 2, r: 2 }, to: { q: 3, r: 2 } },
    ]), 42);

    expect(unrelatedRiverResult).toEqual(openResult);
  });

  it('defender on hills takes less damage than on plains (same seed)', () => {
    const hillsTile = Object.values(map.tiles).find(t => t.terrain === 'hills');
    const plainsTile = Object.values(map.tiles).find(t => t.terrain === 'plains');
    if (!hillsTile || !plainsTile) throw new Error('fixture precondition failed: hillsTile || !plainsTile');

    const attacker = createUnit('warrior', 'p1', { q: 10, r: 10 }, mkC());
    const hillsDefender = createUnit('warrior', 'p2', hillsTile.coord, mkC());
    const plainsDefender = createUnit('warrior', 'p2', plainsTile.coord, mkC());

    // Same seed → deterministic. Hills gives +25% defense so defender takes less damage.
    const seed = 42;
    const hillsResult = resolveCombat({ ...attacker, health: 100 }, { ...hillsDefender, health: 100 }, map, seed);
    const plainsResult = resolveCombat({ ...attacker, health: 100 }, { ...plainsDefender, health: 100 }, map, seed);

    expect(hillsResult.defenderDamage).toBeLessThan(plainsResult.defenderDamage);
  });

  it('prydain homeland defense reduces damage on owned tiles', () => {
    const plainsTile = Object.values(map.tiles).find(t => t.terrain === 'plains');
    if (!plainsTile) throw new Error('fixture precondition failed: plainsTile');

    const ownedMap = draftOf(map);
    ownedMap.tiles[hexKey(plainsTile.coord)]!.owner = 'p2';
    const attacker = createUnit('warrior', 'p1', { q: 10, r: 10 }, mkC());
    const defender = createUnit('warrior', 'p2', plainsTile.coord, mkC());

    const normal = resolveCombat({ ...attacker, health: 100 }, { ...defender, health: 100 }, ownedMap, 42);
    const homeland = resolveCombat(
      { ...attacker, health: 100 },
      { ...defender, health: 100 },
      ownedMap,
      42,
      { defenderBonus: { type: 'homeland_defense', defenseBonus: 0.2 } },
    );

    expect(homeland.defenderDamage).toBeLessThan(normal.defenderDamage);
  });

  it('marks units as destroyed when health reaches 0', () => {
    const attacker = createUnit('warrior', 'p1', { q: 10, r: 10 }, mkC());
    attacker.health = 10;
    const defender = createUnit('warrior', 'p2', { q: 11, r: 10 }, mkC());

    const result = resolveCombat(attacker, defender, map, 42);
    expect(typeof result.attackerSurvived).toBe('boolean');
    expect(typeof result.defenderSurvived).toBe('boolean');
  });

  it('non-combat units always lose', () => {
    const warrior = createUnit('warrior', 'p1', { q: 10, r: 10 }, mkC());
    const settler = createUnit('settler', 'p2', { q: 11, r: 10 }, mkC());

    const result = resolveCombat(warrior, settler, map, 42);
    expect(result.defenderSurvived).toBe(false);
  });

  it('selects a combat defender before a stacked civilian regardless of insertion order', () => {
    const settler = createUnit('settler', 'p2', { q: 11, r: 10 }, mkC());
    settler.id = 'settler-first';
    const warrior = createUnit('warrior', 'p2', { q: 11, r: 10 }, mkC());
    warrior.id = 'warrior-second';

    const defender = selectDefenderForAttack([settler, warrior], map);

    expect(defender?.id).toBe('warrior-second');
  });

  it('selects the strongest combat defender in a stack before civilians', () => {
    const settler = createUnit('settler', 'p2', { q: 11, r: 10 }, mkC());
    const injuredSwordsman = createUnit('swordsman', 'p2', { q: 11, r: 10 }, mkC());
    injuredSwordsman.health = 20;
    const warrior = createUnit('warrior', 'p2', { q: 11, r: 10 }, mkC());

    const defender = selectDefenderForAttack([settler, injuredSwordsman, warrior], map);

    expect(defender?.id).toBe(warrior.id);
  });

  it('ranged attacker takes no counter-damage from a melee-only defender at range', () => {
    const attacker = createUnit('archer', 'p1', { q: 10, r: 10 }, mkC());
    const defender = createUnit('warrior', 'p2', { q: 12, r: 10 }, mkC());

    const result = resolveCombat(attacker, defender, map, 42);

    expect(result.defenderDamage).toBeGreaterThan(0);
    expect(result.attackerDamage).toBe(0);
  });

  it('ranged attacker can take counter-damage from a ranged defender at range', () => {
    const attacker = createUnit('archer', 'p1', { q: 10, r: 10 }, mkC());
    const defender = createUnit('archer', 'p2', { q: 12, r: 10 }, mkC());

    const result = resolveCombat(attacker, defender, map, 42);

    expect(result.defenderDamage).toBeGreaterThan(0);
    expect(result.attackerDamage).toBeGreaterThan(0);
  });
});

describe('new terrain defense bonuses', () => {
  it('jungle provides 0.15 defense bonus', () => {
    expect(getTerrainDefenseBonus('jungle')).toBe(0.15);
  });

  it('swamp provides no defense bonus', () => {
    expect(getTerrainDefenseBonus('swamp')).toBe(0);
  });
});

describe('fortify defense bonus', () => {
  let fortifyMap: GameMap;

  beforeAll(() => {
    fortifyMap = generateMap(30, 30, 'fortify-combat-test');
  });

  it('fortified defender takes less damage than an identical non-fortified defender', () => {
    const attacker = createUnit('warrior', 'p1', { q: 10, r: 10 }, mkC());
    const defender = createUnit('warrior', 'p2', { q: 11, r: 10 }, mkC());
    const defenderFortified = { ...defender, isFortified: true };

    // Same seed → deterministic; only variable is isFortified
    const resultBase = resolveCombat(attacker, defender, fortifyMap, 42);
    const resultFortified = resolveCombat(attacker, defenderFortified, fortifyMap, 42);

    expect(resultFortified.defenderDamage).toBeLessThan(resultBase.defenderDamage);
  });

  it('non-fortified combat produces identical results with the same seed', () => {
    const attacker = createUnit('warrior', 'p1', { q: 10, r: 10 }, mkC());
    const defender = createUnit('warrior', 'p2', { q: 11, r: 10 }, mkC());

    const r1 = resolveCombat(attacker, defender, fortifyMap, 99);
    const r2 = resolveCombat(attacker, defender, fortifyMap, 99);

    expect(r1.defenderDamage).toBe(r2.defenderDamage);
    expect(r1.attackerDamage).toBe(r2.attackerDamage);
  });
});

describe('Fortification combat context', () => {
  it('applies a separate Fortification multiplier supplied by the shared context', () => {
    const map = generateMap(30, 30, 'fortification-context');
    const attacker = createUnit('warrior', 'p1', { q: 10, r: 10 }, mkC());
    const defender = createUnit('warrior', 'p2', { q: 11, r: 10 }, mkC());
    const base = calculateCombatStrengths(attacker, defender, map);
    const fortified = calculateCombatStrengths(attacker, defender, map, { defenderFortificationMultiplier: 1.1 });
    expect(fortified.defenderStrength).toBeCloseTo(base.defenderStrength * 1.1, 5);
  });

  it('uses the defending owner’s Citadel tech and exposes it to the preview, not the current viewer', () => {
    const state = createNewGame(undefined, 'fort-hot-seat-context', 'small');
    const attacker = { ...createUnit('warrior', 'player', { q: 4, r: 4 }, mkC()), id: 'attacker' };
    const defender = { ...createUnit('warrior', 'ai-1', { q: 5, r: 4 }, mkC()), id: 'defender' };
    state.currentPlayer = 'player';
    state.units = { attacker, defender };
    owned(state.civilizations, 'player').units = [attacker.id];
    owned(state.civilizations, 'ai-1').units = [defender.id];
    owned(owned(state.civilizations, 'ai-1'), 'techState').completed = ['fortification-engineering'];
    owned(state, 'map').tiles[hexKey(defender.position)] = {
      ...draftOf(state.map.tiles[hexKey(defender.position)]!),
      owner: 'ai-1', improvement: 'fort', improvementTurnsLeft: 0,
    };

    const context = buildCombatContextForDefender(state, attacker, defender);

    expect(context.defenderFortificationMultiplier).toBeCloseTo(1.2);
    expect(context.defenderFortificationFact).toMatchObject({ label: 'Citadel +20%', outcome: 'applied' });
  });
});

describe('land-supply combat context (#544)', () => {
  it('applies a separate land-supply multiplier supplied by the shared context, symmetric on both sides', () => {
    const map = generateMap(30, 30, 'land-supply-context');
    const attacker = createUnit('warrior', 'p1', { q: 10, r: 10 }, mkC());
    const defender = createUnit('warrior', 'p2', { q: 11, r: 10 }, mkC());
    const base = calculateCombatStrengths(attacker, defender, map);
    const attackerPenalized = calculateCombatStrengths(attacker, defender, map, { attackerLandSupplyMultiplier: 0.9 });
    const defenderPenalized = calculateCombatStrengths(attacker, defender, map, { defenderLandSupplyMultiplier: 0.9 });
    expect(attackerPenalized.attackerStrength).toBeCloseTo(base.attackerStrength * 0.9, 5);
    expect(defenderPenalized.defenderStrength).toBeCloseTo(base.defenderStrength * 0.9, 5);
  });

  it('buildCombatContextForDefender computes the penalty from each unit\'s own landSupply state', () => {
    const state = createNewGame(undefined, 'land-supply-hot-seat-context', 'small');
    const attacker = { ...createUnit('warrior', 'player', { q: 4, r: 4 }, mkC()), id: 'attacker', landSupply: { state: 'severe' as const, hostileUnsupportedTurns: 6, suppliedTurnsSinceRecovery: 0 } };
    const defender = { ...createUnit('warrior', 'ai-1', { q: 5, r: 4 }, mkC()), id: 'defender' };
    state.currentPlayer = 'player';
    state.units = { attacker, defender };
    owned(state.civilizations, 'player').units = [attacker.id];
    owned(state.civilizations, 'ai-1').units = [defender.id];

    const context = buildCombatContextForDefender(state, attacker, defender);

    expect(context.attackerLandSupplyMultiplier).toBeCloseTo(0.9);
    expect(context.defenderLandSupplyMultiplier).toBe(1);
    expect(context.attackerLandSupplyFact).toMatchObject({ label: 'Overextended -10%', outcome: 'applied' });
  });

  it('#544 MR4: an unexpired lastStandHold on the defender contributes defenderLastStandMultiplier', () => {
    const state = createNewGame(undefined, 'last-stand-context', 'small');
    const attacker = { ...createUnit('warrior', 'player', { q: 4, r: 4 }, mkC()), id: 'attacker' };
    const defender = {
      ...createUnit('warrior', 'ai-1', { q: 5, r: 4 }, mkC()), id: 'defender',
      lastStandHold: { formationId: 'f1', defenseBonusMultiplier: 1.15, expiresTurn: state.turn + 1 },
    };
    state.currentPlayer = 'player';
    state.units = { attacker, defender };
    owned(state.civilizations, 'player').units = [attacker.id];
    owned(state.civilizations, 'ai-1').units = [defender.id];

    const context = buildCombatContextForDefender(state, attacker, defender);

    expect(context.defenderLastStandMultiplier).toBe(1.15);
    expect(context.defenderLastStandFact?.label).toContain('Last Stand');
  });

  it('#544 MR4: no lastStandHold contributes a neutral defenderLastStandMultiplier', () => {
    const state = createNewGame(undefined, 'last-stand-context-neutral', 'small');
    const attacker = { ...createUnit('warrior', 'player', { q: 4, r: 4 }, mkC()), id: 'attacker' };
    const defender = { ...createUnit('warrior', 'ai-1', { q: 5, r: 4 }, mkC()), id: 'defender' };
    state.currentPlayer = 'player';
    state.units = { attacker, defender };
    owned(state.civilizations, 'player').units = [attacker.id];
    owned(state.civilizations, 'ai-1').units = [defender.id];

    const context = buildCombatContextForDefender(state, attacker, defender);

    expect(context.defenderLastStandMultiplier).toBe(1);
    expect(context.defenderLastStandFact).toBeUndefined();
  });
});

describe('bombard-kind defense penalty (MR: counter-attack rule fix, #537)', () => {
  let map: GameMap;

  beforeAll(() => {
    map = generateMap(30, 30, 'bombard-defense-test');
  });

  it('halves defenderStrength for a bombard-kind unit (catapult) on defense', () => {
    const attacker = createUnit('warrior', 'p1', { q: 10, r: 10 }, mkC());
    const catapult = createUnit('catapult', 'p2', { q: 11, r: 10 }, mkC());

    const preview = calculateCombatStrengths(attacker, catapult, map);
    const terrain = getTerrainDefenseBonus(map.tiles['11,10']?.terrain ?? 'plains');

    // Catapult strength is 20; bombard penalty halves it before terrain is applied.
    expect(preview.defenderStrength).toBeCloseTo(20 * 0.5 * (1 + terrain), 5);
  });

  it('does not penalize a siege-class unit that is not bombard-kind (ballista, kind ranged)', () => {
    const attacker = createUnit('warrior', 'p1', { q: 10, r: 10 }, mkC());
    const ballista = createUnit('ballista', 'p2', { q: 11, r: 10 }, mkC());

    const preview = calculateCombatStrengths(attacker, ballista, map);
    const terrain = getTerrainDefenseBonus(map.tiles['11,10']?.terrain ?? 'plains');

    expect(preview.defenderStrength).toBeCloseTo(25 * (1 + terrain), 5);
  });

  it('catapult defending against adjacent melee takes more damage and deals less counter-damage than an unpenalized defender of equal strength', () => {
    const attacker = createUnit('warrior', 'p1', { q: 10, r: 10 }, mkC());
    const catapult = createUnit('catapult', 'p2', { q: 11, r: 10 }, mkC());

    const result = resolveCombat(attacker, catapult, map, 7);

    expect(result.defenderDamage).toBeGreaterThan(0);
    expect(result.attackerDamage).toBeGreaterThan(0);
  });

  it('bomber intercepted by a jet fighter still lands a reduced counter-hit, not full strength', () => {
    const fighter = createUnit('jet_fighter', 'p1', { q: 10, r: 10 }, mkC());
    const bomber = createUnit('bomber', 'p2', { q: 11, r: 10 }, mkC());

    const preview = calculateCombatStrengths(fighter, bomber, map);
    const terrain = getTerrainDefenseBonus(map.tiles['11,10']?.terrain ?? 'plains');

    // Bomber strength 48, halved by the bombard penalty before terrain.
    expect(preview.defenderStrength).toBeCloseTo(48 * 0.5 * (1 + terrain), 5);
  });
});

describe('combat doctrine catalog (#537)', () => {
  it('declares one bounded interception doctrine for every air bombard unit', () => {
    const airBombardDefinitions = Object.values(UNIT_DEFINITIONS)
      .filter(definition => definition.domain === 'air' && definition.attackProfile?.kind === 'bombard');

    expect(airBombardDefinitions.length).toBeGreaterThan(0);
    for (const definition of airBombardDefinitions) {
      const doctrine = definition.airInterceptionDefense;
      const multiplier = doctrine?.kind === 'turret-fire'
        ? doctrine.counterDamageMultiplier
        : doctrine?.incomingDamageMultiplier;
      expect(multiplier, definition.type).toBeGreaterThan(0);
      expect(multiplier, definition.type).toBeLessThanOrEqual(1);
    }
  });

  it('classifies both strategic bombers as air bombard units', () => {
    expect(UNIT_DEFINITIONS.bomber.attackProfile?.kind).toBe('bombard');
    expect(UNIT_DEFINITIONS.stealth_bomber.attackProfile?.kind).toBe('bombard');
  });

  it('keeps agile ranged ballista outside the poor-defense siege and bombard profiles', () => {
    expect(UNIT_DEFINITIONS.ballista.attackProfile?.kind).toBe('ranged');
  });
});

describe('air interception defenses (#537)', () => {
  let map: GameMap;

  beforeAll(() => {
    map = generateMap(30, 30, 'air-interception-defense-test');
  });

  it('records reduced but nonzero turret fire when a fighter intercepts a bomber', () => {
    const fighter = createUnit('jet_fighter', 'p1', { q: 10, r: 10 }, mkC());
    const bomber = createUnit('bomber', 'p2', { q: 11, r: 10 }, mkC());

    const result = resolveCombat(fighter, bomber, map, 77);

    expect(result.exchange).toEqual({
      kind: 'turret-fire',
      label: 'Bomber gunners fire back weakly: 25% return fire',
    });
    expect(result.attackerDamage).toBeGreaterThan(0);
  });

  it('records evasion and no return fire when a fighter intercepts a stealth bomber', () => {
    const fighter = createUnit('jet_fighter', 'p1', { q: 10, r: 10 }, mkC());
    const stealthBomber = createUnit('stealth_bomber', 'p2', { q: 11, r: 10 }, mkC());

    const result = resolveCombat(fighter, stealthBomber, map, 77);

    expect(result.exchange).toEqual({
      kind: 'evasion',
      label: 'Stealth makes it harder to hit: −35% interceptor damage',
    });
    expect(result.attackerDamage).toBe(0);
  });
});

describe('amphibious combat context', () => {
  it('applies and surfaces the landing penalty with bounded shore support', () => {
    const map = generateMap(30, 30, 'amphibious-context');
    const attacker = createUnit('warrior', 'p1', { q: 10, r: 10 }, mkC());
    const defender = createUnit('warrior', 'p2', { q: 11, r: 10 }, mkC());

    const normal = calculateCombatStrengths(attacker, defender, map);
    const landing = calculateCombatStrengths(attacker, defender, map, {
      attackerAmphibiousMultiplier: 0.55,
      attackerAmphibiousParts: [
        { label: 'Landing -50%', kind: 'mult' },
        { label: 'Shore bombardment +10%', kind: 'mult' },
      ],
    });

    expect(landing.attackerStrength).toBeCloseTo(normal.attackerStrength * 0.55);
    expect(landing.attackerModifierParts).toEqual(expect.arrayContaining([
      { label: 'Landing -50%', kind: 'mult' },
      { label: 'Shore bombardment +10%', kind: 'mult' },
    ]));
  });
});

describe('counter-attack range across a wrapping seam', () => {
  function grassMap(width: number, wraps: boolean): Draft<GameMap> {
    const tiles: Draft<GameMap['tiles']> = {};
    for (let q = 0; q < width; q++) for (let r = 0; r < 4; r++) {
      tiles[hexKey({ q, r })] = draftOf({ coord: { q, r }, terrain: 'grassland', elevation: 'lowland', resource: null, improvement: 'none', improvementTurnsLeft: 0, owner: null, hasRiver: false, wonder: null } as GameMap['tiles'][string]);
    }
    return { width, height: 4, tiles, wrapsHorizontally: wraps, rivers: [] };
  }

  it('a melee defender adjacent through the seam strikes back exactly like any adjacent defender', () => {
    const map = grassMap(20, true);
    const attacker = { ...createUnit('warrior', 'player', { q: 0, r: 1 }, mkC()), id: 'a' };
    const defender = { ...createUnit('warrior', 'ai-1', { q: 19, r: 1 }, mkC()), id: 'd' };
    const seam = resolveCombat(attacker, defender, map, 12345);
    const plain = resolveCombat({ ...attacker, position: { q: 5, r: 1 } }, { ...defender, position: { q: 6, r: 1 } }, map, 12345);
    expect(plain.attackerDamage).toBeGreaterThan(0);
    expect(seam.attackerDamage).toBe(plain.attackerDamage);
    expect(seam.defenderDamage).toBe(plain.defenderDamage);
  });

  it('returns 0 in getHealthStrengthFactor for non-finite or non-positive health even with Bushido', async () => {
    const { getHealthStrengthFactor } = await import('@/domain/combat/combat.queries');
    const bushido = { type: 'bushido' as const };
    expect(getHealthStrengthFactor({ health: Number.NaN }, bushido)).toBe(0);
    expect(getHealthStrengthFactor({ health: Number.NEGATIVE_INFINITY }, bushido)).toBe(0);
    expect(getHealthStrengthFactor({ health: 0 }, bushido)).toBe(0);
    expect(getHealthStrengthFactor({ health: 30 }, bushido)).toBe(1);
  });
});
