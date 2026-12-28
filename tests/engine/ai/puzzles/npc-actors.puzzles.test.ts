/**
 * #2306: what everyone who is not a civilization does with one world turn. Both civilizations keep a city, or the game
 * ends at once and no actor moves.
 */
import type { BeastId, BeastLair, GameState, HexCoord, TerrainType, UnitType } from '@/core/types';
import { hexKey, mapDistance } from '@/kernel/hex-utils';
import { startStampedeWarning } from '@/systems/stampede-system';
import { techsThrough } from '../../../helpers/midgame-boards';
import {
  at, describePuzzles, distanceTo, gone, hurt, moved, piece, pirateFleet, PIRATES, scene, unitOf, unitsOwnedBy, untouched,
  type Puzzle, type PuzzleRun, type SceneOptions,
} from './puzzle-harness';

const world = (options: SceneOptions = {}) => scene({
  ...options,
  player: { cities: [at(1, 1)], ...options.player },
  ai: { cities: [at(1, 8)], ...options.ai },
});
const count = (run: PuzzleRun, type: string) => run.events.filter(event => event.type === type).length;

// --- Barbarians ---

// A camp's temper is derived from the game and the camp id (#1089). On this seed `camp-1` raids, `camp` hunts and
// `camp-2` gathers an army first.
const RAIDERS = { id: 'camp-1', at: at(8, 5) };
/** A raider out of its camp, with whatever stands in front of it. */
const raid = (pieces: ReturnType<typeof piece>[], extra: SceneOptions = {}, camp = RAIDERS) =>
  world({ camps: [camp], ...extra, pieces });
/** Barbarians bring advanced troops only against a civilization that has reached them. */
const ADVANCED = { cities: [at(1, 1)], techs: techsThrough(3) };

const barbarians: Puzzle[] = [
  ...(['worker', 'caravan'] as const).map((prey): Puzzle => ({
    name: `a raiding camp's warrior strikes the ${prey} beside it`,
    turn: 'world',
    board: () => raid([piece('prey', prey, 'player', at(5, 5)), piece('raider', 'warrior', 'barbarian', at(6, 5))]),
    solved: run => hurt(run, 'prey'),
  })),
  ...(['warrior', 'archer', 'axeman'] as const).map((type): Puzzle => ({
    name: `a ${type} raider attacks the badly wounded warrior beside it`,
    turn: 'world',
    board: () => raid([piece('prey', 'warrior', 'player', at(5, 5), 20), piece('raider', type, 'barbarian', at(6, 5))]),
    solved: run => hurt(run, 'prey'),
  })),
  ...(['spearman', 'swordsman'] as const).flatMap((type): Puzzle[] => [
    {
      name: `a ${type} raider attacks a warrior of a civilization that has iron-age troops`,
      turn: 'world',
      board: () => raid(
        [piece('prey', 'warrior', 'player', at(5, 5), 20), piece('raider', type, 'barbarian', at(6, 5))],
        { player: ADVANCED },
      ),
      solved: run => hurt(run, 'prey'),
    },
    {
      name: `a ${type} raider holds back from a stone-age civilization`,
      turn: 'world',
      board: () => raid([piece('prey', 'warrior', 'player', at(5, 5), 20), piece('raider', type, 'barbarian', at(6, 5))]),
      solved: run => untouched(run, 'prey'),
    },
  ]),
  ...(['warrior', 'archer', 'spearman'] as const).map((type): Puzzle => ({
    name: `a nearly dead ${type} raider breaks off from a fresh swordsman`,
    turn: 'world',
    board: () => raid([piece('foe', 'swordsman', 'player', at(5, 5)), piece('raider', type, 'barbarian', at(6, 5), 10)]),
    solved: run => unitOf(run.after, 'raider') !== undefined && untouched(run, 'foe') && distanceTo(run, 'raider', at(5, 5)) > 1,
  })),
  ...([3, 5, 6] as const).map((strength): Puzzle => ({
    name: `a strength ${strength} camp whose cooldown has run out sends out a raider`,
    turn: 'world',
    board: () => world({ camps: [{ id: 'camp', at: at(7, 5), strength, spawnCooldown: 1 }] }),
    solved: run => unitsOwnedBy(run.after, 'barbarian').length === 1,
  })),
  {
    name: 'a camp still cooling down sends nobody',
    turn: 'world',
    board: () => world({ camps: [{ id: 'camp', at: at(7, 5), spawnCooldown: 3 }] }),
    solved: run => unitsOwnedBy(run.after, 'barbarian').length === 0,
  },
  ...(['warrior', 'archer'] as const).map((type): Puzzle => ({
    name: `${type} raiders do not fight one another`,
    turn: 'world',
    board: () => raid([piece('one', type, 'barbarian', at(5, 5), 20), piece('two', type, 'barbarian', at(6, 5))]),
    solved: run => untouched(run, 'one') && untouched(run, 'two'),
  })),
  ...(['swordsman', 'archer'] as const).map((type): Puzzle => ({
    name: `a raiding camp's ${type} goes for a ruined city beside it`,
    turn: 'world',
    rounds: 2,
    board: () => {
      const state = raid([piece('raider', type, 'barbarian', at(5, 5))], { player: { ...ADVANCED, cities: [at(4, 5)] } });
      const city = Object.values(state.cities).find(candidate => candidate.owner === 'player')!;
      state.cities[city.id] = { ...city, hp: 20 };
      return state;
    },
    solved: run => count(run, 'barbarian:city-attacked') > 0
      || Object.values(run.after.cities).some(city => city.owner === 'player' && (city.hp ?? 100) < 20)
      || distanceTo(run, 'raider', at(4, 5)) <= 1,
  })),
  {
    name: 'a raider finishes a nearly dead swordsman beside it',
    turn: 'world',
    board: () => raid(
      [piece('prey', 'swordsman', 'player', at(5, 5), 5), piece('raider', 'warrior', 'barbarian', at(6, 5))],
      { player: ADVANCED },
    ),
    solved: run => hurt(run, 'prey'),
  },
  // --- #2312: strays, joint blows, a guard left at home, and raiders that fend for themselves ---
  ...(['warrior', 'archer'] as const).map((type): Puzzle => ({
    name: `a ${type} that strayed out of every camp's reach heads back toward one`,
    turn: 'world',
    board: () => world({ width: 24, camps: [{ id: 'camp-1', at: at(14, 5) }], pieces: [piece('stray', type, 'barbarian', at(3, 5))] }),
    solved: run => distanceTo(run, 'stray', at(14, 5)) < mapDistance(run.before.map, at(3, 5), at(14, 5)),
  })),
  ...(['warrior', 'archer'] as const).map((type): Puzzle => ({
    name: `a ${type} raider with no camp left does not stand still`,
    turn: 'world',
    board: () => world({ pieces: [piece('stray', type, 'barbarian', at(5, 5))] }),
    solved: run => moved(run, 'stray'),
  })),
  {
    name: 'a camp with three raiders keeps one at home while the others go for a worker',
    turn: 'world',
    rounds: 2,
    board: () => raid([
      piece('one', 'warrior', 'barbarian', at(8, 5)), piece('two', 'warrior', 'barbarian', at(7, 5)),
      piece('three', 'warrior', 'barbarian', at(8, 4)), piece('prey', 'worker', 'player', at(2, 5)),
    ]),
    solved: run => {
      const raiders = ['one', 'two', 'three'];
      return raiders.filter(id => distanceTo(run, id, RAIDERS.at) <= 1).length === 1
        && raiders.filter(id => distanceTo(run, id, at(2, 5)) <= 2).length === 2;
    },
  },
  {
    name: 'two raiders strike the one warrior they can bring down',
    turn: 'world',
    board: () => raid([
      piece('one', 'warrior', 'barbarian', at(6, 5)), piece('two', 'warrior', 'barbarian', at(5, 4)),
      // More than one blow will take, less than two.
      piece('fresh', 'warrior', 'player', at(6, 4)), piece('weak', 'warrior', 'player', at(5, 5), 75),
    ]),
    solved: run => gone(run, 'weak') && untouched(run, 'fresh'),
  },
  ...(['farm', 'mine'] as const).map((improvement): Puzzle => ({
    name: `a raider wrecks the ${improvement} it stands on`,
    turn: 'world',
    board: () => raid([piece('raider', 'warrior', 'barbarian', at(5, 5))], { tiles: { '5,5': { improvement, owner: 'player' } } }),
    solved: run => run.after.map.tiles['5,5']!.improvement !== improvement,
  })),
];

// --- Beasts ---

const LAIR = at(7, 5);
const lair = (beastId: BeastId, status: BeastLair['status'], unitIds: string[]): Record<string, BeastLair> => ({
  [`lair-${beastId}`]: { id: `lair-${beastId}`, beastId, position: LAIR, status, strength: 0, unitIds },
});
const BEASTS = [
  ['giant_boar', 'beast_boar', 'forest'], ['dire_wolf', 'beast_wolf', 'tundra'],
  ['emerald_basilisk', 'beast_basilisk', 'jungle'], ['dune_wurm', 'beast_wurm', 'desert'],
  ['swamp_hydra', 'beast_hydra', 'swamp'],
] as const;
const wild = (beastId: BeastId, type: UnitType, terrain: TerrainType, where: HexCoord, others: ReturnType<typeof piece>[], health?: number) =>
  world({ terrain, era: 3, lairs: lair(beastId, 'awake', ['beast']), pieces: [piece('beast', type, 'beasts', where, health), ...others] });

const beasts: Puzzle[] = [
  ...BEASTS.map(([beastId, type, terrain]): Puzzle => ({
    name: `the ${beastId} attacks the intruder beside it`,
    turn: 'world',
    board: () => wild(beastId, type, terrain, at(6, 5), [piece('prey', 'warrior', 'player', at(5, 5))]),
    solved: run => hurt(run, 'prey'),
  })),
  ...BEASTS.map(([beastId, type, terrain]): Puzzle => ({
    name: `the ${beastId} closes on an intruder inside its territory`,
    turn: 'world',
    board: () => wild(beastId, type, terrain, LAIR, [piece('prey', 'warrior', 'player', at(5, 5))]),
    solved: run => hurt(run, 'prey') || distanceTo(run, 'beast', at(5, 5)) < mapDistance(run.before.map, LAIR, at(5, 5)),
  })),
  ...BEASTS.map(([beastId, type, terrain]): Puzzle => ({
    name: `the ${beastId} stays home from an intruder beyond its leash`,
    turn: 'world',
    rounds: 3,
    board: () => wild(beastId, type, terrain, LAIR, [piece('far', 'warrior', 'player', at(1, 2))]),
    solved: run => untouched(run, 'far') && distanceTo(run, 'beast', LAIR) <= 4,
  })),
  {
    name: 'the swamp_hydra knits itself back together',
    turn: 'world',
    board: () => wild('swamp_hydra', 'beast_hydra', 'swamp', LAIR, [], 40),
    solved: run => (unitOf(run.after, 'beast')?.health ?? 0) > 40,
  },
  // --- #2311: hurt beasts fall back, packs act together, and a beast moves as far as it can ---
  {
    name: 'a badly wounded swamp_hydra turns for its lair instead of biting',
    turn: 'world',
    board: () => wild('swamp_hydra', 'beast_hydra', 'swamp', at(5, 5), [piece('prey', 'warrior', 'player', at(4, 5))], 20),
    solved: run => untouched(run, 'prey') && distanceTo(run, 'beast', LAIR) === 1,
  },
  {
    name: 'a wounded swamp_hydra on its lair holds and heals with prey at its side',
    turn: 'world',
    board: () => wild('swamp_hydra', 'beast_hydra', 'swamp', LAIR, [piece('prey', 'warrior', 'player', at(6, 5))], 30),
    solved: run => untouched(run, 'prey') && (unitOf(run.after, 'beast')?.health ?? 0) > 30,
  },
  {
    name: 'a wounded swamp_hydra on its lair still finishes a nearly dead warrior',
    turn: 'world',
    board: () => wild('swamp_hydra', 'beast_hydra', 'swamp', LAIR, [piece('prey', 'warrior', 'player', at(6, 5), 5)], 30),
    solved: run => gone(run, 'prey'),
  },
  {
    name: 'a swamp_hydra three tiles out walks all the way home over three turns',
    turn: 'world',
    rounds: 3,
    board: () => wild('swamp_hydra', 'beast_hydra', 'swamp', at(4, 5), [], 20),
    solved: run => distanceTo(run, 'beast', LAIR) === 0 && (unitOf(run.after, 'beast')?.health ?? 0) > 20,
  },
  {
    name: 'a healed swamp_hydra goes hunting again',
    turn: 'world',
    board: () => wild('swamp_hydra', 'beast_hydra', 'swamp', LAIR, [piece('prey', 'warrior', 'player', at(5, 5))], 70),
    solved: run => distanceTo(run, 'beast', at(5, 5)) === 1,
  },
  {
    name: 'a badly wounded giant_boar breaks off and goes to ground',
    turn: 'world',
    board: () => wild('giant_boar', 'beast_boar', 'plains', at(5, 5), [piece('prey', 'warrior', 'player', at(4, 5))], 30),
    solved: run => untouched(run, 'prey') && distanceTo(run, 'beast', LAIR) === 0,
  },
  {
    name: 'a badly wounded giant_boar cornered on its den still bites',
    turn: 'world',
    board: () => wild('giant_boar', 'beast_boar', 'forest', LAIR, [piece('prey', 'warrior', 'player', at(6, 5), 30)], 39),
    solved: run => hurt(run, 'prey'),
  },
  {
    name: 'a hurt giant_boar does not throw its life away on a knight beside it',
    turn: 'world',
    board: () => wild('giant_boar', 'beast_boar', 'plains', at(5, 5), [piece('prey', 'knight', 'player', at(4, 5))], 45),
    solved: run => untouched(run, 'prey') && unitOf(run.after, 'beast') !== undefined && distanceTo(run, 'beast', LAIR) === 0,
  },
  {
    name: 'a hurt giant_boar does not go hunting',
    turn: 'world',
    board: () => wild('giant_boar', 'beast_boar', 'plains', at(6, 5), [piece('prey', 'warrior', 'player', at(4, 5))], 50),
    solved: run => untouched(run, 'prey') && distanceTo(run, 'beast', LAIR) === 0,
  },
  {
    name: 'a giant_boar runs its whole movement at an intruder',
    turn: 'world',
    board: () => wild('giant_boar', 'beast_boar', 'plains', LAIR, [piece('prey', 'warrior', 'player', at(4, 5))]),
    solved: run => distanceTo(run, 'beast', at(4, 5)) === 1,
  },
  {
    name: 'a giant_boar goes round a ridge to reach its quarry',
    turn: 'world',
    rounds: 3,
    board: () => world({
      terrain: 'plains', era: 3, lairs: lair('giant_boar', 'awake', ['beast']),
      tiles: { '6,5': { terrain: 'mountain' }, '6,4': { terrain: 'mountain' } },
      pieces: [piece('beast', 'beast_boar', 'beasts', LAIR), piece('prey', 'warrior', 'player', at(5, 5))],
    }),
    solved: run => hurt(run, 'prey'),
  },
  {
    name: 'a storm_roc flies over the mountains that wall it in',
    turn: 'world',
    board: () => world({
      terrain: 'plains', era: 3, lairs: lair('storm_roc', 'awake', ['beast']),
      tiles: Object.fromEntries(Array.from({ length: 10 }, (_, r) => [`6,${r}`, { terrain: 'mountain' as const }])),
      pieces: [piece('beast', 'beast_roc', 'beasts', LAIR), piece('prey', 'warrior', 'player', at(4, 5))],
    }),
    solved: run => distanceTo(run, 'beast', at(4, 5)) === 1,
  },
  {
    name: 'two dire_wolves strike the one warrior they can bring down',
    turn: 'world',
    board: () => world({
      terrain: 'tundra', era: 3, lairs: lair('dire_wolf', 'awake', ['wolf-a', 'wolf-b']),
      pieces: [
        piece('wolf-a', 'beast_wolf', 'beasts', at(6, 5)), piece('wolf-b', 'beast_wolf', 'beasts', at(5, 4)),
        piece('fresh', 'warrior', 'player', at(6, 4)), piece('weak', 'warrior', 'player', at(5, 5), 25),
      ],
    }),
    solved: run => gone(run, 'weak') && untouched(run, 'fresh'),
  },
  {
    name: 'a dire_wolf pack comes at its quarry from different sides',
    turn: 'world',
    board: () => world({
      terrain: 'tundra', era: 3, lairs: lair('dire_wolf', 'awake', ['wolf-a', 'wolf-b', 'wolf-c']),
      pieces: [
        piece('wolf-a', 'beast_wolf', 'beasts', at(8, 4)), piece('wolf-b', 'beast_wolf', 'beasts', at(8, 5)),
        piece('wolf-c', 'beast_wolf', 'beasts', at(7, 6)), piece('prey', 'warrior', 'player', at(5, 5)),
      ],
    }),
    solved: run => ['wolf-a', 'wolf-b', 'wolf-c'].filter(id => distanceTo(run, id, at(5, 5)) === 1).length === 3,
  },
  {
    name: 'a giant_boar does not see a forest guardian two tiles off among the trees',
    turn: 'world',
    board: () => world({
      terrain: 'forest', era: 3, lairs: lair('giant_boar', 'awake', ['beast']), player: { civType: 'lothlorien' },
      pieces: [piece('beast', 'beast_boar', 'beasts', LAIR), piece('prey', 'warrior', 'player', at(5, 5))],
    }),
    solved: run => !moved(run, 'beast') && untouched(run, 'prey'),
  },
  {
    name: 'a giant_boar sees the forest guardian beside it',
    turn: 'world',
    board: () => world({
      terrain: 'forest', era: 3, lairs: lair('giant_boar', 'awake', ['beast']), player: { civType: 'lothlorien' },
      pieces: [piece('beast', 'beast_boar', 'beasts', LAIR), piece('prey', 'warrior', 'player', at(6, 5))],
    }),
    solved: run => hurt(run, 'prey'),
  },
  {
    name: 'a lair dormant before its era stays asleep',
    turn: 'world',
    rounds: 5,
    board: () => world({ terrain: 'swamp', era: 1, lairs: lair('swamp_hydra', 'dormant', []) }),
    solved: run => unitsOwnedBy(run.after, 'beasts').length === 0,
  },
];

// --- Pirates ---

const sea = (from: number, to: number) => Object.fromEntries(
  Array.from({ length: to - from + 1 }, (_, q) => from + q)
    .flatMap(q => Array.from({ length: 10 }, (_, r) => [`${q},${r}`, { terrain: 'coast' as const }])),
);
function fleet(flagship: UnitType, pieces: ReturnType<typeof piece>[]) {
  return pirateFleet(world({ tiles: sea(3, 8), pieces: [piece('flag', flagship, PIRATES, at(5, 5)), ...pieces] }), 'flag');
}
const SHIPS = ['pirate_galley', 'pirate_corsair', 'pirate_frigate'] as const;
/** Two ports on the west shore of the same sea: (2, 7) is three tiles from the flag, (2, 2) six. */
const ports = () => pirateFleet(world({
  tiles: sea(3, 8), player: { cities: [at(2, 2), at(2, 7)] },
  pieces: [piece('flag', 'pirate_frigate', PIRATES, at(5, 5))],
}), 'flag');
function withBattery(state: ReturnType<typeof ports>, where: HexCoord) {
  const city = Object.values(state.cities).find(candidate => hexKey(candidate.position) === hexKey(where))!;
  state.cities[city.id] = { ...city, buildings: [...city.buildings, 'coastal_battery'] };
  return state;
}
/** A wide sea with the flag at (5, 5). */
const openSea = (flagship: UnitType, pieces: ReturnType<typeof piece>[]) => pirateFleet(world({
  width: 24, tiles: sea(3, 18), pieces: [piece('flag', flagship, PIRATES, at(5, 5)), ...pieces],
}), 'flag');

const pirates: Puzzle[] = [
  ...SHIPS.flatMap(ship => (['transport', 'galley'] as const).map((prey): Puzzle => ({
    name: `a ${ship} attacks the wounded ${prey} beside it`,
    turn: 'world',
    board: () => fleet(ship, [piece('prey', prey, 'player', at(6, 5), 30)]),
    solved: run => hurt(run, 'prey'),
  }))),
  ...SHIPS.map((ship): Puzzle => ({
    name: `a ${ship} sails toward a transport four tiles off`,
    turn: 'world',
    rounds: 2,
    board: () => fleet(ship, [piece('prey', 'transport', 'player', at(5, 1))]),
    solved: run => gone(run, 'prey') || hurt(run, 'prey') || distanceTo(run, 'flag', at(5, 1)) < 4,
  })),
  ...SHIPS.map((ship): Puzzle => ({
    name: `a ${ship} stays on the water with nothing to hunt`,
    turn: 'world',
    rounds: 3,
    board: () => fleet(ship, []),
    solved: run => {
      const flag = run.after.units['flag'];
      return flag !== undefined && run.after.map.tiles[hexKey(flag.position)]!.terrain === 'coast';
    },
  })),
  ...SHIPS.map((ship): Puzzle => ({
    name: `a ${ship} leaves a transport of its own faction alone`,
    turn: 'world',
    board: () => fleet(ship, [piece('friend', 'pirate_galley', PIRATES, at(6, 5), 30)]),
    solved: run => untouched(run, 'friend'),
  })),
  // --- #2311: a fleet hunts what it senses, weighs the plunder against the risk, and runs from a fight it cannot win ---
  ...(['pirate_corsair', 'pirate_frigate'] as const).map((ship): Puzzle => ({
    name: `a ${ship} passes over a guarded transport for an unguarded one farther off`,
    turn: 'world',
    board: () => fleet(ship, [
      piece('guarded', 'transport', 'player', at(5, 3)), piece('guard', 'galley', 'player', at(5, 1)),
      piece('free', 'transport', 'player', at(5, 9)),
    ]),
    solved: run => untouched(run, 'guarded') && (hurt(run, 'free') || distanceTo(run, 'flag', at(5, 9)) < 4),
  })),
  {
    name: 'a pirate_frigate heads for the port without a coastal battery',
    turn: 'world',
    board: () => withBattery(ports(), at(2, 7)),
    solved: run => distanceTo(run, 'flag', at(2, 2)) < mapDistance(run.before.map, at(5, 5), at(2, 2)),
  },
  {
    name: 'a pirate_frigate takes the nearer of two ports with no guns',
    turn: 'world',
    board: () => ports(),
    solved: run => distanceTo(run, 'flag', at(2, 7)) < mapDistance(run.before.map, at(5, 5), at(2, 7)),
  },
  {
    name: 'a pirate_frigate never notices a submerged submarine three tiles off',
    turn: 'world',
    board: () => fleet('pirate_frigate', [piece('boat', 'submarine', 'player', at(5, 2), 20)]),
    solved: run => !moved(run, 'flag'),
  },
  {
    name: 'a pirate_frigate hunts a surface warship three tiles off',
    turn: 'world',
    board: () => fleet('pirate_frigate', [piece('boat', 'galley', 'player', at(5, 2), 20)]),
    solved: run => distanceTo(run, 'flag', at(5, 2)) < 3,
  },
  ...SHIPS.map((ship): Puzzle => ({
    name: `a ${ship} works the shipping lane to a transport ten tiles off`,
    turn: 'world',
    board: () => openSea(ship, [piece('prey', 'transport', 'player', at(15, 5))]),
    solved: run => distanceTo(run, 'flag', at(15, 5)) < 10,
  })),
  {
    name: 'a pirate_frigate does not know of a warship ten tiles off',
    turn: 'world',
    board: () => openSea('pirate_frigate', [piece('far', 'galley', 'player', at(15, 5))]),
    solved: run => !moved(run, 'flag'),
  },
  {
    name: 'a pirate_frigate runs from two frigates it cannot face',
    turn: 'world',
    board: () => openSea('pirate_frigate', [
      piece('one', 'frigate', 'player', at(8, 5)), piece('two', 'frigate', 'player', at(8, 4)),
    ]),
    solved: run => untouched(run, 'one') && distanceTo(run, 'flag', at(8, 5)) > 3,
  },
];

// --- City-states ---

const SEAT = at(6, 5);
function cityState(pieces: ReturnType<typeof piece>[], atWar: boolean, definitionId = 'sparta') {
  const id = `mc-${definitionId}`;
  const state = world({
    player: { cities: [at(1, 1)], ...(atWar ? { atWarWith: [id] } : {}) },
    minorCivs: [{ definitionId, at: SEAT }], pieces,
  });
  // The board records a war only on a civilization's side.
  if (atWar) {
    const minor = state.minorCivs[id]!;
    state.minorCivs[id] = { ...minor, diplomacy: { ...minor.diplomacy, atWarWith: ['player'] } };
  }
  return state;
}
const garrison = (run: PuzzleRun) => Object.values(run.before.units).find(unit => unit.owner.startsWith('mc-'))!.id;
const minorUnits = (state: GameState) => Object.values(state.units).filter(unit => unit.owner.startsWith('mc-'));

const cityStates: Puzzle[] = [
  ...(['warrior', 'scout', 'worker'] as const).map((type): Puzzle => ({
    name: `a city-state garrison strikes the wounded enemy ${type} at its gates`,
    turn: 'world',
    board: () => cityState([piece('foe', type, 'player', at(7, 5), 30)], true),
    solved: run => hurt(run, 'foe'),
  })),
  ...(['archer', 'swordsman'] as const).map((type): Puzzle => ({
    name: `a city-state garrison finishes a nearly dead ${type} at its gates`,
    turn: 'world',
    board: () => cityState([piece('foe', type, 'player', at(7, 5), 5)], true),
    solved: run => hurt(run, 'foe'),
  })),
  ...(['sparta', 'carthage', 'alexandria'] as const).flatMap(definitionId => [
    {
      name: `${definitionId} leaves a neighbour at peace alone`,
      turn: 'world',
      rounds: 3,
      board: () => cityState([piece('guest', 'warrior', 'player', at(7, 5), 30)], false, definitionId),
      solved: (run: PuzzleRun) => untouched(run, 'guest'),
    } as Puzzle,
    {
      name: `${definitionId} keeps its army at home in peacetime`,
      turn: 'world',
      rounds: 8,
      board: () => cityState([], false, definitionId),
      solved: (run: PuzzleRun) => minorUnits(run.after).length > 0
        && minorUnits(run.after).every(unit => mapDistance(run.after.map, unit.position, SEAT) <= 3),
    } as Puzzle,
  ]),
  ...(['warrior', 'scout'] as const).map((type): Puzzle => ({
    name: `a city-state garrison strikes a wounded barbarian ${type} at its gates`,
    turn: 'world',
    board: () => cityState([piece('raider', type, 'barbarian', at(7, 5), 25)], false),
    solved: run => hurt(run, 'raider'),
  })),
  ...(['sparta', 'carthage', 'alexandria'] as const).map((definitionId): Puzzle => ({
    name: `${definitionId} at war gets a second defender within thirty rounds`,
    turn: 'world',
    rounds: 30,
    board: () => cityState([], true, definitionId),
    solved: run => minorUnits(run.after).length >= 2,
  })),
  {
    name: 'a city-state does not abandon its city to chase an enemy',
    turn: 'world',
    rounds: 3,
    board: () => cityState([piece('bait', 'scout', 'player', at(9, 8))], true),
    solved: run => unitOf(run.after, garrison(run)) !== undefined && distanceTo(run, garrison(run), SEAT) <= 2,
  },
  // --- #2312: a guard at home, joint blows, shooters that step back ---
  {
    name: 'a city-state archer shoots an enemy galley off its coast',
    turn: 'world',
    board: () => {
      const id = 'mc-sparta';
      const state = world({
        player: { cities: [at(1, 1)], atWarWith: [id] },
        tiles: Object.fromEntries(['8,5', '8,4', '9,4', '9,5', '8,6'].map(key => [key, { terrain: 'coast' as const }])),
        minorCivs: [{ definitionId: 'sparta', at: SEAT }],
        pieces: [piece('ship', 'galley', 'player', at(8, 5)), piece('bow', 'archer', id, at(7, 5))],
      });
      const minor = state.minorCivs[id]!;
      state.minorCivs[id] = { ...minor, diplomacy: { ...minor.diplomacy, atWarWith: ['player'] } };
      return state;
    },
    solved: run => hurt(run, 'ship'),
  },
  {
    name: 'two city-state soldiers bring down one intruder together',
    turn: 'world',
    board: () => cityState([
      piece('second', 'warrior', 'mc-sparta', at(7, 4)),
      // Next to both soldiers, with more health than either takes off alone.
      piece('intruder', 'warrior', 'player', at(7, 5), 80),
    ], true),
    solved: run => gone(run, 'intruder'),
  },
  ...(['warrior', 'swordsman'] as const).map((type): Puzzle => ({
    name: `a city-state archer steps back from a ${type} and still shoots`,
    turn: 'world',
    board: () => cityState([piece('bow', 'archer', 'mc-sparta', at(7, 5)), piece('foe', type, 'barbarian', at(8, 5))], false),
    solved: run => hurt(run, 'foe') && moved(run, 'bow') && distanceTo(run, 'bow', at(8, 5)) === 2,
  })),
  ...([at(2, 5), at(6, 8)] as const).map((from): Puzzle => ({
    name: `a city-state guard stands in its city while an enemy comes near from ${from.q},${from.r}`,
    turn: 'world',
    board: () => cityState([piece('foe', 'swordsman', 'barbarian', from)], false),
    solved: run => mapDistance(run.after.map, unitOf(run.after, garrison(run))!.position, SEAT) === 0,
  })),
  {
    name: 'a city-state sends its second soldier after a raider and keeps the first at home',
    turn: 'world',
    board: () => cityState([piece('second', 'swordsman', 'mc-sparta', at(7, 5)), piece('raider', 'scout', 'barbarian', at(9, 5))], false),
    solved: run => hurt(run, 'raider') || distanceTo(run, 'second', at(9, 5)) === 1,
  },
  {
    name: 'a city-state never leaves its city to a lone swordsman by chasing a scout',
    turn: 'world',
    rounds: 4,
    board: () => cityState([piece('bait', 'scout', 'player', at(9, 5)), piece('lurker', 'swordsman', 'player', at(3, 5))], true),
    solved: run => unitOf(run.after, garrison(run)) !== undefined && distanceTo(run, garrison(run), SEAT) <= 1,
  },
];

// --- Rebels (#2312) ---

const uprising = (pieces: ReturnType<typeof piece>[], extra: SceneOptions = {}) =>
  world({ player: { cities: [at(5, 5)] }, ...extra, pieces });
const rebel = (health?: number, type: UnitType = 'swordsman', where: HexCoord = at(6, 5)) =>
  piece('rebel', type, 'rebels', where, health);

const rebels: Puzzle[] = [
  ...(['warrior', 'swordsman'] as const).map((type): Puzzle => ({
    name: `a ${type} rebel band beside the city never walks into it`,
    turn: 'world',
    rounds: 3,
    board: () => uprising([rebel(undefined, type)]),
    solved: run => distanceTo(run, 'rebel', at(5, 5)) > 0,
  })),
  ...(['warrior', 'archer', 'worker', 'scout', 'settler'] as const).map((prey): Puzzle => ({
    name: `a rebel band strikes the wounded ${prey} beside it`,
    turn: 'world',
    board: () => uprising([rebel(), piece('prey', prey, 'player', at(7, 5), 20)]),
    solved: run => hurt(run, 'prey'),
  })),
  ...([at(8, 5), at(8, 7)]).map((where): Puzzle => ({
    name: `a rebel band at ${hexKey(where)} closes on the city it rose against`,
    turn: 'world',
    rounds: 3,
    board: () => uprising([rebel(undefined, 'swordsman', where)]),
    solved: run => distanceTo(run, 'rebel', at(5, 5)) < mapDistance(run.before.map, where, at(5, 5)),
  })),
  ...([20, 40] as const).map((health): Puzzle => ({
    name: `a rebel band at ${health} health pulls back from the garrison`,
    turn: 'world',
    board: () => uprising([rebel(health), piece('guard', 'swordsman', 'player', at(7, 5))]),
    solved: run => moved(run, 'rebel'),
  })),
  ...([20, 50] as const).map((health): Puzzle => ({
    name: `a rebel band at ${health} health rests and recovers`,
    turn: 'world',
    rounds: 3,
    board: () => uprising([rebel(health)]),
    solved: run => (unitOf(run.after, 'rebel')?.health ?? 0) > health,
  })),
  ...(['farm', 'mine'] as const).map((improvement): Puzzle => ({
    name: `a rebel band standing on a ${improvement} wrecks it`,
    turn: 'world',
    board: () => uprising([rebel()], { tiles: { '6,5': { improvement, owner: 'player' } } }),
    solved: run => run.after.map.tiles['6,5']!.improvement !== improvement,
  })),
  ...(['swordsman', 'archer'] as const).map((type): Puzzle => ({
    name: `a ${type} rebel band attacks a weak garrison`,
    turn: 'world',
    board: () => uprising([rebel(undefined, type), piece('guard', 'warrior', 'player', at(5, 5), 25)]),
    solved: run => hurt(run, 'guard'),
  })),
];

// --- Stampedes ---

const stampede = (severity: 'explorer' | 'standard' | 'veteran', pieces: ReturnType<typeof piece>[] = []) => () =>
  startStampedeWarning(world({
    width: 14, height: 14, terrain: 'plains', player: { cities: [at(7, 7)] }, ai: { cities: [at(1, 12)] }, pieces,
  }), 'player', severity) as ReturnType<typeof world>;
const herd = (state: GameState) => unitsOwnedBy(state, 'crisis-force');
const SEVERITIES = [['explorer', 2], ['standard', 3], ['veteran', 4]] as const;

const stampedes: Puzzle[] = [
  ...SEVERITIES.map(([severity, size]): Puzzle => ({
    name: `a ${severity} stampede gathers ${size} herds and warns first`,
    turn: 'world',
    rounds: 0,
    board: stampede(severity),
    solved: run => herd(run.after).length === size && run.after.stampedes?.['player']?.phase === 'warning',
  })),
  ...SEVERITIES.map(([severity]): Puzzle => ({
    name: `a ${severity} stampede is under way one round after its warning`,
    turn: 'world',
    board: stampede(severity),
    solved: run => run.after.stampedes?.['player']?.phase === 'active',
  })),
  ...SEVERITIES.map(([severity]): Puzzle => ({
    name: `${severity} herds move once the stampede starts`,
    turn: 'world',
    rounds: 2,
    board: stampede(severity),
    solved: run => herd(run.before).some(unit => {
      const now = run.after.units[unit.id];
      return now === undefined || hexKey(now.position) !== hexKey(unit.position);
    }),
  })),
  ...SEVERITIES.map(([severity]): Puzzle => ({
    name: `a ${severity} stampede left alone ends by itself`,
    turn: 'world',
    rounds: 10,
    board: stampede(severity),
    solved: run => run.after.stampedes?.['player']?.phase === 'resolved' && herd(run.after).length === 0,
  })),
  ...SEVERITIES.map(([severity]): Puzzle => ({
    name: `${severity} herds never end a round on a city`,
    turn: 'world',
    rounds: 4,
    board: stampede(severity),
    solved: run => herd(run.after).every(unit =>
      Object.values(run.after.cities).every(city => hexKey(city.position) !== hexKey(unit.position))),
  })),
  {
    name: 'a stampede whose herds are all killed is defeated',
    turn: 'world',
    board: () => {
      const state = stampede('standard')();
      for (const unit of herd(state)) delete state.units[unit.id];
      return state;
    },
    solved: run => run.after.stampedes?.['player']?.outcome === 'defeated',
  },
];

describePuzzles('barbarian puzzles', barbarians);
describePuzzles('beast puzzles', beasts);
describePuzzles('pirate puzzles', pirates);
describePuzzles('city-state puzzles', cityStates);
describePuzzles('rebel puzzles', rebels);
describePuzzles('stampede puzzles', stampedes);
