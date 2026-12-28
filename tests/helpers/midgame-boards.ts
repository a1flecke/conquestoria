/**
 * Generated midgame boards for the AI and NPC property tests (#2301). A board is a small spec (terrain changes, units,
 * a camp, war or peace) that fast-check can shrink, built on `createMicroBoard`, so every one passes the game-state
 * invariants.
 */
import { fc } from '@fast-check/vitest';
import type { HexCoord, TerrainType, UnitType } from '@/core/types';
import type { OpponentChallenge } from '@/core/types/ai';
import type { WorkingState } from '@/core/working-state';
import { hexKey, mapDistance } from '@/kernel/hex-utils';
import { getEraAdvancementTechs } from '@/domain/research/civilization-era.queries';
import { createMicroBoard, type MicroBoardOptions } from './micro-board';
import { owned, ownedPirates } from './owned-state';

/** Every property runs from this seed, so a failure reproduces exactly. */
export const PROPERTY_SEED = 2301;

const SIZE = 14;
const TERRAINS = ['plains', 'hills', 'forest', 'ocean', 'mountain'] as const satisfies readonly TerrainType[];
const MAJOR_UNITS = ['warrior', 'archer', 'swordsman', 'scout', 'worker', 'settler'] as const satisfies readonly UnitType[];
const RAIDERS = ['warrior', 'archer'] as const satisfies readonly UnitType[];

export interface BoardSpec {
  terrain: ReadonlyArray<readonly [number, TerrainType]>;
  cities: readonly [number, number];
  units: ReadonlyArray<{ owner: 'player' | 'ai-1' | 'barbarian'; kind: number; slot: number }>;
  camp: number;
  war: boolean;
}

const slot = fc.nat(SIZE * SIZE - 1);

export const boardSpec = (options: { war?: boolean; maxUnits?: number } = {}): fc.Arbitrary<BoardSpec> => fc.record({
  terrain: fc.array(fc.tuple(slot, fc.constantFrom<TerrainType>(...TERRAINS)), { maxLength: 40 }),
  cities: fc.tuple(slot, slot),
  units: fc.array(fc.record({
    owner: fc.constantFrom<'player' | 'ai-1' | 'barbarian'>('player', 'ai-1', 'barbarian'),
    kind: fc.nat(11),
    slot,
  }), { minLength: 4, maxLength: options.maxUnits ?? 14 }),
  camp: slot,
  war: options.war === undefined ? fc.boolean() : fc.constant(options.war),
});

export function techsThrough(era: number): string[] {
  return Array.from({ length: era - 1 }, (_, index) => index + 2).flatMap(next => {
    const techs = getEraAdvancementTechs(next);
    return techs.slice(0, Math.ceil(techs.length * 0.5)).map(tech => tech.id);
  });
}

const coordAt = (index: number): HexCoord => ({ q: index % SIZE, r: Math.floor(index / SIZE) });

export function buildBoard(
  spec: BoardSpec,
  challenge: OpponentChallenge = 'standard',
  extra: Pick<MicroBoardOptions, 'minorCivs'> = {},
): WorkingState {
  const tiles: Record<string, { terrain: TerrainType }> = {};
  for (const [index, terrain] of spec.terrain) tiles[hexKey(coordAt(index))] = { terrain };
  const free = Array.from({ length: SIZE * SIZE }, (_, index) => coordAt(index))
    .filter(coord => !['ocean', 'mountain'].includes(tiles[hexKey(coord)]?.terrain ?? 'grassland'));
  const take = (wanted: number, fits: (coord: HexCoord) => boolean = () => true): HexCoord => {
    const usable = free.filter(fits);
    const chosen = usable[wanted % usable.length]!;
    free.splice(free.indexOf(chosen), 1);
    return chosen;
  };
  const shape = { width: SIZE, wrapsHorizontally: false };

  const home = take(spec.cities[0]);
  const rival = take(spec.cities[1], coord => mapDistance(shape, coord, home) >= 5);
  const camp = take(spec.camp, coord => mapDistance(shape, coord, home) >= 3 && mapDistance(shape, coord, rival) >= 3);
  const majors: Record<'player' | 'ai-1', Array<readonly [UnitType, HexCoord]>> = { player: [], 'ai-1': [] };
  const raiders: Array<{ type: UnitType; owner: string; at: HexCoord }> = [];
  for (const unit of spec.units) {
    if (unit.owner === 'barbarian') {
      raiders.push({ type: RAIDERS[unit.kind % RAIDERS.length]!, owner: 'barbarian', at: take(unit.slot) });
    } else {
      majors[unit.owner].push([MAJOR_UNITS[unit.kind % MAJOR_UNITS.length]!, take(unit.slot)]);
    }
  }
  const civ = (owner: 'player' | 'ai-1', city: HexCoord) => ({
    civType: 'generic',
    cities: [city],
    units: majors[owner],
    techs: techsThrough(3),
    gold: 100,
    atWarWith: spec.war ? [owner === 'player' ? 'ai-1' : 'player'] : [],
  });

  return createMicroBoard({
    seed: 'midgame',
    width: SIZE,
    height: SIZE,
    turn: 40,
    challenge,
    tiles,
    civs: { player: civ('player', rival), 'ai-1': civ('ai-1', home) },
    camps: [{ id: 'camp-1', at: camp }],
    units: raiders,
    ...extra,
  });
}

/** Land tiles nothing stands on. */
export function emptyLand(state: WorkingState): HexCoord[] {
  const taken = new Set([
    ...Object.values(state.units).map(unit => hexKey(unit.position)),
    ...Object.values(state.cities).map(city => hexKey(city.position)),
    ...Object.values(state.barbarianCamps).map(camp => hexKey(camp.position)),
  ]);
  return Object.values(state.map.tiles)
    .filter(tile => !['ocean', 'mountain'].includes(tile.terrain) && !taken.has(hexKey(tile.coord)))
    .map(tile => tile.coord);
}

const SEA_WIDTH = 48;
const SEA_HEIGHT = 8;

export interface SeaSpec {
  fleet: ReadonlyArray<number>;
  prey: ReadonlyArray<{ owner: 'player' | 'ai-1'; kind: number; at: number }>;
  islands: ReadonlyArray<number>;
}

/** Ships and prizes are drawn from the western third; the eastern third is beyond anything the fleet can see. */
export const seaSpec: fc.Arbitrary<SeaSpec> = fc.record({
  fleet: fc.array(fc.nat(63), { minLength: 1, maxLength: 3 }),
  prey: fc.array(fc.record({
    owner: fc.constantFrom<'player' | 'ai-1'>('player', 'ai-1'), kind: fc.nat(2), at: fc.nat(127),
  }), { minLength: 1, maxLength: 4 }),
  islands: fc.array(fc.nat(SEA_WIDTH * SEA_HEIGHT - 1), { maxLength: 30 }),
});

const PREY = ['transport', 'trireme', 'transport'] as const satisfies readonly UnitType[];

export function buildSeaBoard(spec: SeaSpec): WorkingState {
  const tiles: Record<string, { terrain: TerrainType }> = {};
  for (const index of spec.islands) {
    tiles[hexKey({ q: index % SEA_WIDTH, r: Math.floor(index / SEA_WIDTH) })] = { terrain: 'plains' };
  }
  const water: HexCoord[] = [];
  for (let q = 0; q < 16; q++) {
    for (let r = 0; r < SEA_HEIGHT; r++) if (!tiles[hexKey({ q, r })]) water.push({ q, r });
  }
  const take = (wanted: number) => water.splice(wanted % water.length, 1)[0]!;
  const ships = spec.fleet.map((wanted, index) => ({
    id: `raider-${index}`, type: 'pirate_frigate' as const, owner: 'pirate-1', at: take(wanted),
  }));
  const prey = spec.prey.map(prize => ({ owner: prize.owner, type: PREY[prize.kind]!, at: take(prize.at) }));

  // A home island each, far beyond the fleet, so losing every ship does not eliminate a civ.
  const homes = { player: { q: SEA_WIDTH - 2, r: 1 }, 'ai-1': { q: SEA_WIDTH - 2, r: 6 } };
  for (const home of Object.values(homes)) tiles[hexKey(home)] = { terrain: 'plains' };

  const state = createMicroBoard({
    seed: 'midgame-sea',
    width: SEA_WIDTH,
    height: SEA_HEIGHT,
    terrain: 'coast',
    turn: 40,
    tiles,
    civs: {
      player: { cities: [homes['player']], units: prey.filter(p => p.owner === 'player').map(p => [p.type, p.at] as const) },
      'ai-1': { cities: [homes['ai-1']], units: prey.filter(p => p.owner === 'ai-1').map(p => [p.type, p.at] as const) },
    },
    units: ships,
  });
  ownedPirates(state).factions['pirate-1'] = {
    id: 'pirate-1', name: 'pirate-1', spawnedRound: 1, behavior: 'raiding', maritimeStage: 3, notoriety: 2,
    shipIds: ships.map(ship => ship.id),
    headquarters: {
      kind: 'deep-sea-flotilla', flagshipUnitId: 'raider-0', relocation: { planned: null, lastRelocatedRound: null },
    },
    tributeByCiv: {}, demandByCiv: {}, contract: null, intent: null, transitionGuards: { emittedEventKeys: [] },
  };
  return state;
}

/** One boar loose by its lair in the middle of the board. */
export function addBoar(state: WorkingState, at: HexCoord): void {
  const id = 'boar';
  state.units[id] = {
    id, type: 'beast_boar', owner: 'beasts', position: { ...at }, movementPointsLeft: 2, health: 100,
    experience: 0, hasMoved: false, hasActed: false, isResting: false,
  };
  owned(state, 'beasts').lairs['lair-giant_boar'] = {
    id: 'lair-giant_boar', beastId: 'giant_boar', position: { ...at }, status: 'awake', strength: 0, unitIds: [id],
  };
}
