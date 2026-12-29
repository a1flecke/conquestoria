/**
 * #2306: the fifteen Micro-Arena snapshots, five archetypes at three eras each. Every board is a point reflection of
 * itself, so both civilizations (the same civilization, with the same pieces) start in the same position.
 */
import type { GameState, HexCoord, TerrainType, UnitType } from '@/core/types';
import type { OpponentChallenge } from '@/core/types/ai';
import type { WorkingState } from '@/core/working-state';
import { baseNewAirUnit } from '@/systems/air-operations-system';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { assertGameStateInvariants } from '../../helpers/game-state-invariants';
import { fixtureValue } from '../../helpers/fixture-value';
import { createMicroBoard, type MicroBoardOptions } from '../../helpers/micro-board';
import { techsThrough } from '../../helpers/midgame-boards';

export const ARENA_CIVS = ['player', 'ai-1'] as const;

export type ArenaArchetype = 'early-skirmish' | 'hill-siege' | 'archipelago' | 'combined-arms' | 'late-economy';

export interface ArenaSnapshot {
  readonly id: string;
  readonly archetype: ArenaArchetype;
  readonly era: number;
  readonly rounds: number;
  readonly build: (seed: string, challenge: OpponentChallenge) => WorkingState;
}

/** Well below the relationship at which an AI asks for peace. */
const HOSTILE = -60;
const WIDTH = 14;
const HEIGHT = 12;

const mirror = ({ q, r }: HexCoord): HexCoord => ({ q: WIDTH - 1 - q, r: HEIGHT - 1 - r });

type Placed = readonly [UnitType, number, number];

/** One side of a board. The other side is its reflection. */
interface Side {
  readonly cities: ReadonlyArray<readonly [number, number]>;
  readonly units: readonly Placed[];
  /** Aircraft based at the first city. */
  readonly air?: readonly UnitType[];
}

interface Layout {
  readonly side: Side;
  /** Terrain of one half; the reflection is added. */
  readonly terrain: ReadonlyArray<readonly [TerrainType, number, number]>;
  readonly atWar: boolean;
}

function build(layout: Layout, era: number, seed: string, challenge: OpponentChallenge): WorkingState {
  const tiles: NonNullable<MicroBoardOptions['tiles']> = Object.fromEntries(layout.terrain.flatMap(([terrain, q, r]) => (
    [{ q, r }, mirror({ q, r })].map(at => [`${at.q},${at.r}`, { terrain }] as const))));
  const cities = layout.side.cities.map(([q, r]) => ({ q, r }));
  const units = layout.side.units.map(([type, q, r]) => [type, { q, r }] as const);
  const civ = (index: 0 | 1) => ({
    civType: 'generic',
    cities: index === 0 ? cities : cities.map(mirror),
    units: index === 0 ? units : units.map(([type, at]) => [type, mirror(at)] as const),
    techs: techsThrough(era),
    gold: 100 * era,
    atWarWith: layout.atWar ? [ARENA_CIVS[index === 0 ? 1 : 0]] : [],
  });
  const state = createMicroBoard({
    seed, challenge, width: WIDTH, height: HEIGHT, era, turn: 40, tiles,
    civs: { player: civ(0), 'ai-1': civ(1) },
    verifyInvariants: false,
  });
  // At a neutral relationship both AIs make peace at once, so a contested board also makes them enemies.
  if (layout.atWar) {
    for (const [civId, enemyId] of [ARENA_CIVS, [ARENA_CIVS[1], ARENA_CIVS[0]]] as const) {
      const civ = fixtureValue(state.civilizations[civId]);
      state.civilizations[civId] = {
        ...civ,
        diplomacy: { ...civ.diplomacy, relationships: { ...civ.diplomacy.relationships, [enemyId]: HOSTILE } },
      };
    }
  }
  // Both seats are AI: nobody is waiting to take a turn.
  state.civilizations.player = { ...fixtureValue(state.civilizations.player), isHuman: false };
  let based: GameState = state;
  for (const civId of ARENA_CIVS) {
    const home = fixtureValue(fixtureValue(based.civilizations[civId]).cities[0]);
    for (const type of layout.side.air ?? []) {
      const city = fixtureValue(based.cities[home]);
      if (!city.buildings.includes('airfield')) {
        based = { ...based, cities: { ...based.cities, [home]: { ...city, buildings: [...city.buildings, 'airfield'] } } };
      }
      const aircraft = createUnit(type, civId, { ...fixtureValue(based.cities[home]).position }, state.idCounters);
      const owner = fixtureValue(based.civilizations[civId]);
      const result = baseNewAirUnit({
        ...based,
        units: { ...based.units, [aircraft.id]: aircraft },
        civilizations: { ...based.civilizations, [civId]: { ...owner, units: [...owner.units, aircraft.id] } },
      }, home, aircraft);
      if (!result.ok) throw new Error(`micro arena: ${type} cannot base at ${home}: ${result.reason}`);
      based = result.state;
    }
  }
  assertGameStateInvariants(based, `micro arena ${seed}`);
  return based as WorkingState;
}

function snapshots(
  archetype: ArenaArchetype, rounds: number, layouts: ReadonlyArray<readonly [number, Layout]>,
): ArenaSnapshot[] {
  return layouts.map(([era, layout]) => ({
    id: `${archetype}-era${era}`, archetype, era, rounds,
    build: (seed: string, challenge: OpponentChallenge) => build(layout, era, seed, challenge),
  }));
}

// --- Early expansion and skirmish: one city, a settler, open ground to fight over ---

const open: Layout['terrain'] = [['forest', 5, 4], ['forest', 5, 7], ['hills', 4, 8], ['hills', 6, 2], ['plains', 6, 6]];

const skirmish = (front: UnitType, second: UnitType): Layout => ({
  atWar: true,
  terrain: open,
  side: {
    cities: [[2, 5]],
    units: [['settler', 2, 7], ['worker', 2, 4], [front, 5, 5], [second, 4, 4], [front, 3, 6]],
  },
});

// --- A single lane between two mountain walls, into a city on a hill ---

const wall: Layout['terrain'] = [
  ...[0, 1, 2, 3, 4, 7, 8, 9, 10, 11].map(r => ['mountain', 6, r] as const),
  ['hills', 2, 5], ['forest', 4, 7],
];

const siege = (front: UnitType, second: UnitType, ranged: UnitType): Layout => ({
  atWar: true,
  terrain: wall,
  side: { cities: [[2, 5]], units: [[front, 5, 5], [front, 4, 6], [second, 4, 4], [ranged, 3, 5], [ranged, 3, 6]] },
});

// --- Two shores and the sea between them ---

const sea: Layout['terrain'] = [5, 6].flatMap(q => Array.from({ length: HEIGHT }, (_, r) => ['coast', q, r] as const));

const islands = (land: UnitType, support: UnitType, hull: UnitType, warship: UnitType): Layout => ({
  atWar: true,
  terrain: sea,
  side: {
    cities: [[4, 5]],
    units: [[land, 4, 4], [land, 4, 6], [support, 3, 5], [support, 2, 5], [hull, 5, 4], [warship, 5, 7]],
  },
});

// --- Two cities a side, with armour, guns and whatever flies ---

const front = (line: UnitType, armour: UnitType, gun: UnitType, air?: UnitType): Layout => ({
  atWar: true,
  terrain: [['hills', 5, 3], ['forest', 6, 5], ['forest', 5, 8]],
  side: {
    cities: [[2, 2], [2, 8]],
    units: [[line, 4, 3], [line, 4, 7], [armour, 4, 5], [gun, 3, 4], [line, 2, 8]],
    ...(air ? { air: [air] } : {}),
  },
});

// --- Two developed cities a side at peace: the economy and the race to win ---

const economy = (guard: UnitType): Layout => ({
  atWar: false,
  terrain: [['hills', 1, 4], ['hills', 3, 7], ['forest', 3, 2], ['plains', 1, 9], ['mountain', 6, 5]],
  side: {
    cities: [[2, 2], [3, 8]],
    units: [['worker', 2, 3], ['worker', 3, 7], [guard, 2, 2], [guard, 3, 8]],
  },
});

export const ARENA_SNAPSHOTS: readonly ArenaSnapshot[] = [
  ...snapshots('early-skirmish', 30, [
    [1, skirmish('axeman', 'archer')],
    [2, skirmish('swordsman', 'spearman')],
    [3, skirmish('pikeman', 'archer')],
  ]),
  ...snapshots('hill-siege', 25, [
    [2, siege('swordsman', 'chariot', 'archer')],
    [3, siege('pikeman', 'knight', 'archer')],
    [4, siege('pikeman', 'knight', 'catapult')],
  ]),
  ...snapshots('archipelago', 35, [
    [4, islands('pikeman', 'crossbowman', 'steamship', 'trireme')],
    [5, islands('musketeer', 'marine', 'troop_transport', 'trireme')],
    [6, islands('musketeer', 'marine', 'troop_transport', 'frigate')],
  ]),
  ...snapshots('combined-arms', 30, [
    [8, front('machine_gunner', 'cavalry', 'artillery')],
    [9, front('infantry', 'tank', 'artillery', 'wwii_fighter')],
    [10, front('infantry', 'tank', 'rocket_artillery', 'jet_fighter')],
  ]),
  ...snapshots('late-economy', 35, [
    [8, economy('machine_gunner')],
    [9, economy('infantry')],
    [10, economy('infantry')],
  ]),
];
