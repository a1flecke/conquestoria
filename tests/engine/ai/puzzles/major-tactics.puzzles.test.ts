/**
 * #2306: what an AI civilization's units do with one round, on boards with one clear answer.
 */
import type { HexCoord, UnitType } from '@/core/types';
import {
  at, describePuzzles, distanceTo, embarked, gone, hurt, moved, piece, pirateFleet, PIRATES, scene, surveyed, unitOf, unitsOwnedBy,
  untouched, type Piece, type Puzzle, type PuzzleRun,
} from './puzzle-harness';

const WAR = { atWarWith: ['ai-1'] };
const HOME = { cities: [at(3, 5)] };
const FAR_HOME = { cities: [at(8, 8)] };
const THEIR_HOME = { cities: [at(1, 1)] };

/** Who holds the city at `hex` when the puzzle ends. */
const holderOf = (run: PuzzleRun, hex: HexCoord): string | undefined =>
  Object.values(run.after.cities).find(({ position }) => position.q === hex.q && position.r === hex.r)?.owner;

/** #2210: a city on a hill, reached from the east only along a lane one tile wide, with the sea on both sides of it. */
const HILL = at(3, 5);
const besieged = (guard: UnitType, guns: readonly UnitType[]) => scene({
  tiles: {
    ...Object.fromEntries([4, 5, 6].flatMap(q => [0, 1, 2, 3, 4, 6, 7, 8, 9].map(r => [`${q},${r}`, { terrain: 'coast' as const }]))),
    '3,5': { terrain: 'hills', elevation: 'highland' },
  },
  player: { ...WAR, cities: [HILL, at(0, 1)] }, ai: { cities: [at(9, 5)] },
  pieces: [
    piece('guard', guard, 'player', HILL),
    piece('first', 'swordsman', 'ai-1', at(7, 5)), piece('second', 'swordsman', 'ai-1', at(8, 5)),
    ...guns.map((type, index) => piece(`gun${index}`, type, 'ai-1', at(8, 4 + index))),
  ],
});

/** A board `ai-1` knows, but for the north of it: there is something left for a scout to look for. */
const northUnseen = (state: ReturnType<typeof scene>) => {
  const seen = surveyed(state, 'ai-1');
  const civ = seen.civilizations['ai-1']!;
  const tiles = Object.fromEntries(Object.entries(civ.visibility.tiles).map(([key, view]) =>
    [key, Number(key.split(',')[1]) < 2 ? 'unexplored' as const : view]));
  seen.civilizations['ai-1'] = { ...civ, visibility: { ...civ.visibility, tiles } };
  return seen;
};

const usedCommand = (run: PuzzleRun, kind: string): boolean => run.events.some(event =>
  event.type === 'general:ai-command-used' && (event.data as { moment: { kind: string } }).moment.kind === kind);

const MELEE: readonly UnitType[] = ['warrior', 'spearman', 'swordsman', 'pikeman', 'axeman', 'musketeer', 'rifleman'];

const puzzles: Puzzle[] = [
  // Finishing a badly wounded enemy.
  ...MELEE.map((type): Puzzle => ({
    name: `${type} finishes a wounded warrior beside it`,
    turn: 'major',
    board: () => scene({
      player: { ...THEIR_HOME, ...WAR }, ai: HOME,
      pieces: [piece('mine', type, 'ai-1', at(5, 5)), piece('foe', 'warrior', 'player', at(6, 5), 10)],
    }),
    solved: run => gone(run, 'foe'),
  })),
  // Ranged units strike from where they stand.
  ...(['archer', 'crossbowman', 'catapult', 'trebuchet', 'ballista', 'cannon'] as const).map((type): Puzzle => ({
    name: `${type} shoots an enemy two tiles away without walking into it`,
    turn: 'major',
    board: () => scene({
      player: { ...THEIR_HOME, ...WAR }, ai: HOME,
      pieces: [piece('mine', type, 'ai-1', at(5, 5)), piece('foe', 'warrior', 'player', at(7, 5), 30)],
    }),
    solved: run => hurt(run, 'foe') && unitOf(run.after, 'mine') !== undefined,
  })),
  // Peace holds.
  ...MELEE.map((type): Puzzle => ({
    name: `${type} leaves a neighbour at peace alone`,
    turn: 'major',
    board: () => scene({
      player: THEIR_HOME, ai: HOME,
      pieces: [piece('mine', type, 'ai-1', at(5, 5)), piece('foe', 'warrior', 'player', at(6, 5), 10)],
    }),
    solved: run => untouched(run, 'foe'),
  })),
  // No suicidal attacks.
  ...(['warrior', 'spearman', 'archer', 'scout'] as const).map((type): Puzzle => ({
    name: `a badly wounded ${type} does not attack a fresh swordsman`,
    turn: 'major',
    board: () => scene({
      player: { ...THEIR_HOME, ...WAR }, ai: HOME,
      pieces: [piece('mine', type, 'ai-1', at(5, 5), 15), piece('foe', 'swordsman', 'player', at(6, 5))],
    }),
    solved: run => unitOf(run.after, 'mine') !== undefined && untouched(run, 'foe'),
  })),
  // Withdrawal when outmatched.
  ...(['warrior', 'spearman', 'archer'] as const).map((type): Puzzle => ({
    name: `a badly wounded ${type} falls back toward home from two swordsmen`,
    turn: 'major',
    board: () => scene({
      player: { ...THEIR_HOME, ...WAR }, ai: { cities: [at(8, 5)] },
      pieces: [
        piece('mine', type, 'ai-1', at(5, 5), 20),
        piece('foe', 'swordsman', 'player', at(4, 5)), piece('foe2', 'swordsman', 'player', at(4, 4)),
      ],
    }),
    solved: run => distanceTo(run, 'mine', at(4, 5)) > 1,
  })),
  // Taking an undefended city.
  ...(['warrior', 'spearman', 'swordsman', 'pikeman', 'musketeer', 'rifleman'] as const).map((type): Puzzle => ({
    name: `two ${type}s take an undefended enemy city beside them within two rounds`,
    turn: 'major',
    rounds: 2,
    board: () => scene({
      player: { cities: [at(5, 5)], ...WAR }, ai: { cities: [at(8, 5)] },
      pieces: [
        piece('mine', type, 'ai-1', at(6, 5)), piece('mine2', type, 'ai-1', at(7, 5)),
        piece('other', 'warrior', 'player', at(0, 9)),
      ],
    }),
    solved: run => Object.values(run.after.cities).every(city => city.position.q !== 5 || city.owner === 'ai-1'),
  })),
  // Enemy civilians are free.
  ...(['warrior', 'swordsman', 'spearman'] as const).flatMap(type => (['worker', 'settler'] as const).map((prey): Puzzle => ({
    name: `${type} catches an unescorted ${prey} beside it`,
    turn: 'major',
    board: () => scene({
      player: { ...THEIR_HOME, ...WAR }, ai: HOME,
      pieces: [piece('mine', type, 'ai-1', at(5, 5)), piece('prey', prey, 'player', at(6, 5))],
    }),
    solved: run => unitOf(run.after, 'prey')?.owner !== 'player',
  }))),
  // Two blows kill what one cannot.
  ...(['warrior', 'spearman', 'swordsman'] as const).map((type): Puzzle => ({
    name: `two ${type}s bring down a half-strength warrior between them`,
    turn: 'major',
    board: () => scene({
      player: { ...THEIR_HOME, ...WAR }, ai: HOME,
      pieces: [
        piece('mine', type, 'ai-1', at(5, 5)), piece('mine2', type, 'ai-1', at(7, 5)),
        piece('foe', 'warrior', 'player', at(6, 5), 35),
      ],
    }),
    solved: run => gone(run, 'foe'),
  })),
  // Barbarians need no declaration.
  ...(['warrior', 'swordsman', 'archer'] as const).map((type): Puzzle => ({
    name: `${type} strikes a wounded barbarian beside it`,
    turn: 'major',
    board: () => scene({
      player: THEIR_HOME, ai: HOME,
      pieces: [piece('mine', type, 'ai-1', at(5, 5)), piece('foe', 'warrior', 'barbarian', at(6, 5), 20)],
    }),
    solved: run => hurt(run, 'foe'),
  })),
  // Coming home to defend.
  ...(['warrior', 'spearman', 'swordsman', 'archer'] as const).map((type): Puzzle => ({
    name: `${type} closes on an enemy standing next to its city`,
    turn: 'major',
    board: () => scene({
      player: { ...THEIR_HOME, ...WAR }, ai: { cities: [at(5, 5)] },
      pieces: [piece('mine', type, 'ai-1', at(2, 5)), piece('foe', 'warrior', 'player', at(6, 5))],
    }),
    solved: run => hurt(run, 'foe') || distanceTo(run, 'mine', at(5, 5)) < 3,
  })),
  // Great General.
  {
    name: 'a general rallies the wounded unit beside it',
    turn: 'major',
    board: () => {
      const state = scene({
        player: { ...THEIR_HOME, ...WAR }, ai: HOME,
        pieces: [piece('mine', 'warrior', 'ai-1', at(5, 5), 40), piece('general', 'great_general', 'ai-1', at(5, 5))],
      });
      state.units['mine'] = { ...state.units['mine']!, landSupply: { state: 'severe', hostileUnsupportedTurns: 5, suppliedTurnsSinceRecovery: 0 } };
      state.units['general'] = { ...state.units['general']!, generalDefinitionId: 'gen_hannibal' };
      return state;
    },
    solved: run => (unitOf(run.after, 'mine')?.health ?? 0) > 40,
  },
  {
    name: 'a general orders the walls of the city its army stands at to be breached',
    turn: 'major',
    board: () => {
      const state = scene({
        player: { cities: [at(5, 5)], ...WAR }, ai: { cities: [at(8, 5)] },
        pieces: [
          piece('mine', 'catapult', 'ai-1', at(7, 5)), piece('mine2', 'swordsman', 'ai-1', at(6, 5)),
          piece('general', 'great_general', 'ai-1', at(6, 5)), piece('other', 'warrior', 'player', at(5, 5)),
        ],
      });
      const target = Object.values(state.cities).find(city => city.owner === 'player')!;
      state.cities[target.id] = { ...target, buildings: ['walls'] };
      // Breach is the Siegemaster's command.
      state.units['general'] = { ...state.units['general']!, generalDefinitionId: 'gen_mehmed' };
      return state;
    },
    solved: run => Object.values(run.after.cities).some(city => city.breach !== undefined),
  },
  {
    name: 'a general uses the moment to give its attackers a second strike',
    turn: 'major',
    board: () => {
      const state = scene({
        player: { ...THEIR_HOME, ...WAR }, ai: HOME,
        pieces: [
          piece('mine', 'swordsman', 'ai-1', at(5, 5)), piece('mine2', 'swordsman', 'ai-1', at(5, 6)),
          piece('mine3', 'swordsman', 'ai-1', at(4, 6)), piece('general', 'great_general', 'ai-1', at(5, 5)),
          piece('foe', 'warrior', 'player', at(6, 5)), piece('foe2', 'warrior', 'player', at(5, 7)),
        ],
      });
      state.units['general'] = { ...state.units['general']!, generalDefinitionId: 'gen_hannibal' };
      return state;
    },
    solved: run => run.events.some(event => event.type === 'general:ai-command-used'),
  },
  {
    name: 'a general rallies a line that has run out of supply',
    turn: 'major',
    board: () => {
      const state = scene({
        player: THEIR_HOME, ai: HOME,
        pieces: [
          piece('mine', 'spearman', 'ai-1', at(5, 5), 30), piece('mine2', 'spearman', 'ai-1', at(5, 6), 30),
          piece('general', 'great_general', 'ai-1', at(5, 5)),
        ],
      });
      for (const id of ['mine', 'mine2']) {
        state.units[id] = {
          ...state.units[id]!, landSupply: { state: 'severe', hostileUnsupportedTurns: 5, suppliedTurnsSinceRecovery: 0 },
        };
      }
      state.units['general'] = { ...state.units['general']!, generalDefinitionId: 'gen_hannibal' };
      return state;
    },
    solved: run => usedCommand(run, 'rally'),
  },
  {
    name: 'a general gives a unit that has attacked a second action',
    turn: 'major',
    board: () => {
      const state = scene({
        player: { ...THEIR_HOME, ...WAR }, ai: HOME,
        pieces: [
          piece('mine', 'swordsman', 'ai-1', at(5, 5)), piece('general', 'great_general', 'ai-1', at(5, 5)),
          piece('foe', 'warrior', 'player', at(6, 5)),
        ],
      });
      state.units['general'] = { ...state.units['general']!, generalDefinitionId: 'gen_hannibal' };
      return state;
    },
    solved: run => usedCommand(run, 'seize'),
  },
  {
    name: 'a general braces an outnumbered line for a last stand',
    turn: 'major',
    board: () => {
      const state = scene({
        player: { ...THEIR_HOME, ...WAR }, ai: HOME,
        pieces: [
          piece('mine', 'spearman', 'ai-1', at(5, 5)), piece('mine2', 'spearman', 'ai-1', at(5, 6)),
          piece('general', 'great_general', 'ai-1', at(5, 5)),
          piece('foe', 'swordsman', 'player', at(7, 4)), piece('foe2', 'swordsman', 'player', at(7, 5)),
          piece('foe3', 'swordsman', 'player', at(7, 6)), piece('foe4', 'swordsman', 'player', at(6, 7)),
        ],
      });
      state.units['general'] = { ...state.units['general']!, generalDefinitionId: 'gen_hannibal' };
      return state;
    },
    solved: run => run.events.some(event => event.type === 'general:ai-command-used'),
  },
  // Air.
  {
    name: 'a fighter stands on intercept against a bomber it can see',
    turn: 'major',
    board: () => {
      const state = scene({
        player: { cities: [at(5, 1)], ...WAR }, ai: { cities: [at(5, 5)], techs: ['aviation'] },
        pieces: [piece('fighter', 'jet_fighter', 'ai-1', at(5, 5)), piece('bomber', 'bomber', 'player', at(5, 3))],
      });
      const home = Object.values(state.cities).find(city => city.owner === 'ai-1')!;
      state.cities[home.id] = { ...home, buildings: [...home.buildings, 'airfield'] };
      state.units['fighter'] = { ...state.units['fighter']!, airBase: { kind: 'city', cityId: home.id } };
      return state;
    },
    solved: run => hurt(run, 'bomber') || run.events.some(event => event.type.includes('intercept')),
  },
  // #2210: the single lane.
  ...(['swordsman', 'spearman', 'rifleman'] as const).map((type): Puzzle => ({
    name: `${type} at the mouth of a one-tile pass attacks the only enemy in it`,
    turn: 'major',
    board: () => scene({
      tiles: Object.fromEntries([0, 1, 2, 3, 4, 6, 7, 8, 9].map(r => [`5,${r}`, { terrain: 'mountain' as const }])),
      player: { ...THEIR_HOME, ...WAR }, ai: { cities: [at(8, 5)] },
      pieces: [piece('mine', type, 'ai-1', at(6, 5)), piece('foe', 'warrior', 'player', at(5, 5), 40)],
    }),
    solved: run => hurt(run, 'foe'),
  })),
  // One attacker at a time cannot outpace the healing a city gives its defender: the lane has to bring more to bear.
  ...([['two swordsmen', 'warrior', []], ['swordsmen and archers', 'pikeman', ['archer', 'archer']],
    ['swordsmen and a catapult', 'swordsman', ['catapult']]] as const).map(([army, guard, guns]): Puzzle => ({
    name: `${army} take a hill city from its ${guard} along a lane one tile wide`,
    turn: 'major',
    rounds: 9,
    board: () => besieged(guard, guns),
    solved: run => holderOf(run, HILL) === 'ai-1',
  })),
  {
    name: 'two swordsmen do not wear themselves out on a pikeman who holds that hill',
    turn: 'major',
    rounds: 9,
    board: () => besieged('pikeman', []),
    solved: run => untouched(run, 'first') && untouched(run, 'second'),
  },
  // A unit no plan has taken on.
  ...(['warrior', 'swordsman'] as const).map((type): Puzzle => ({
    name: `${type} far from home still finishes the wounded enemy beside it`,
    turn: 'major',
    board: () => scene({
      player: { ...THEIR_HOME, ...WAR }, ai: FAR_HOME,
      pieces: [piece('mine', type, 'ai-1', at(5, 5)), piece('foe', 'warrior', 'player', at(6, 5), 10)],
    }),
    solved: run => gone(run, 'foe'),
  })),
  // A unit with nothing in reach still does something.
  ...(['warrior', 'swordsman', 'scout'] as const).map((type): Puzzle => ({
    name: `an unhurt ${type} far from any enemy does not stand idle`,
    turn: 'major',
    board: () => scene({
      player: THEIR_HOME, ai: FAR_HOME,
      pieces: [piece('mine', type, 'ai-1', at(5, 5))],
    }),
    solved: run => moved(run, 'mine') || unitsOwnedBy(run.after, 'ai-1').length > 1 || unitOf(run.after, 'mine')!.hasActed,
  })),
];

/** Sunk, or taken as a prize. */
const lost = (run: PuzzleRun, id: string): boolean => unitOf(run.after, id)?.owner !== run.before.units[id]?.owner;

/** #2307: tiles where the enemy's next turn would kill the unit, seen from one round away. */
const traps: Puzzle[] = [
  ...(['horseman', 'knight', 'cavalry'] as const).map((type): Puzzle => ({
    name: `a ${type} beside three riflemen does not stay to be killed`,
    turn: 'major',
    board: () => scene({
      player: { ...THEIR_HOME, ...WAR }, ai: { cities: [at(8, 5)] },
      pieces: [
        piece('mine', type, 'ai-1', at(5, 5)),
        piece('foe', 'rifleman', 'player', at(4, 5)), piece('foe2', 'rifleman', 'player', at(4, 4)),
        piece('foe3', 'rifleman', 'player', at(4, 6)),
      ],
    }),
    solved: run => distanceTo(run, 'mine', at(4, 5)) > 1 && untouched(run, 'foe'),
  })),
  ...(['knight', 'horseman'] as const).map((type): Puzzle => ({
    name: `a ${type} leaves the bait in front of three riflemen alone`,
    turn: 'major',
    board: () => scene({
      player: { ...THEIR_HOME, ...WAR }, ai: { cities: [at(8, 5)] },
      pieces: [
        piece('mine', type, 'ai-1', at(5, 5)), piece('bait', 'pikeman', 'player', at(4, 5)),
        piece('gun', 'rifleman', 'player', at(3, 5)), piece('gun2', 'rifleman', 'player', at(3, 6)),
        piece('gun3', 'rifleman', 'player', at(4, 4)),
      ],
    }),
    solved: run => untouched(run, 'bait'),
  })),
  {
    name: 'the last garrison holds its city against any odds',
    turn: 'major',
    board: () => scene({
      player: { ...THEIR_HOME, ...WAR }, ai: { cities: [at(5, 5)] },
      pieces: [
        piece('mine', 'warrior', 'ai-1', at(5, 5)),
        piece('foe', 'rifleman', 'player', at(7, 5)), piece('foe2', 'rifleman', 'player', at(7, 4)),
      ],
    }),
    solved: run => distanceTo(run, 'mine', at(5, 5)) === 0,
  },
  {
    // #2570: an army that needed a city's only soldier used to take it along at once, however far behind the others were.
    name: 'a city keeps its soldier until the army behind it has caught up',
    turn: 'major',
    board: () => surveyed(scene({
      player: { cities: [at(1, 5)], ...WAR }, ai: { cities: [at(6, 5)] },
      pieces: [
        piece('guard', 'swordsman', 'ai-1', at(6, 5)),
        piece('second', 'swordsman', 'ai-1', at(9, 5)), piece('third', 'swordsman', 'ai-1', at(9, 5)),
        ...['foe', 'foe2', 'foe3', 'foe4'].map(id => piece(id, 'warrior', 'player', at(1, 5))),
      ],
    }), 'ai-1'),
    solved: run => distanceTo(run, 'guard', at(6, 5)) === 0 && moved(run, 'second') && moved(run, 'third'),
  },
  // #2570: with a second enemy near, the guard left its city open to shoot the first, or did not shoot at all.
  ...([['warrior', 'warrior'], ['swordsman', 'musketeer'], ['horseman', 'musketeer']] as const).map(([near, other]): Puzzle => ({
    name: `an archer shoots the wounded ${near} at its gate from inside the city, with a ${other} on the other side`,
    turn: 'major',
    board: () => scene({
      player: { ...THEIR_HOME, ...WAR }, ai: { cities: [at(6, 5)] },
      pieces: [
        piece('guard', 'archer', 'ai-1', at(6, 5)),
        piece('foe', near, 'player', at(5, 5), 20), piece('foe2', other, 'player', at(7, 3)),
      ],
    }),
    solved: run => gone(run, 'foe') && distanceTo(run, 'guard', at(6, 5)) === 0,
  })),
  // #2570: the last one in a city was often a scout, and it left to explore. Another scout was often a turn or two away.
  {
    name: 'a scout stays in a city no soldier can reach in time',
    turn: 'major',
    board: () => northUnseen(scene({
      player: { cities: [at(1, 5)], ...WAR }, ai: { cities: [at(8, 5)] }, pieces: [piece('lookout', 'scout', 'ai-1', at(8, 5))],
    })),
    solved: run => distanceTo(run, 'lookout', at(8, 5)) === 0,
  },
  {
    name: 'a scout nearby goes to hold an empty city',
    turn: 'major',
    board: () => northUnseen(scene({
      player: { cities: [at(1, 5)], ...WAR }, ai: { cities: [at(8, 5)] }, pieces: [piece('lookout', 'scout', 'ai-1', at(6, 7))],
    })),
    solved: run => distanceTo(run, 'lookout', at(8, 5)) === 0,
  },
  {
    // A war is not won against an enemy nobody has found, and the city is in less danger from one that far away.
    name: 'a scout looks for the enemy before it holds a city',
    turn: 'major',
    board: () => scene({
      width: 24, player: { cities: [at(1, 5)], ...WAR }, ai: { cities: [at(20, 5)] }, pieces: [piece('lookout', 'scout', 'ai-1', at(20, 5))],
    }),
    solved: run => moved(run, 'lookout'),
  },
  {
    name: 'an open city is worth taking under the guns of its relief',
    turn: 'major',
    rounds: 3, // two to mobilize
    board: () => scene({
      player: { cities: [at(5, 5)], ...WAR }, ai: { cities: [at(8, 5)] },
      pieces: [
        piece('mine', 'swordsman', 'ai-1', at(6, 5)),
        piece('foe', 'rifleman', 'player', at(3, 5)), piece('foe2', 'rifleman', 'player', at(3, 6)),
      ],
    }),
    solved: run => Object.values(run.after.cities).every(city => city.owner === 'ai-1'),
  },
];

/** Coastal water from column 3 to 7, with a home shore on either side. */
const SEA = Object.fromEntries(
  [3, 4, 5, 6, 7].flatMap(q => Array.from({ length: 10 }, (_, r) => [`${q},${r}`, { terrain: 'coast' as const }])),
);
const SHORES = { player: { ...WAR, cities: [at(1, 1)] }, ai: { cities: [at(2, 5)] } };

const naval: Puzzle[] = [
  ...(['galley', 'trireme', 'frigate', 'destroyer', 'battleship'] as const).map((type): Puzzle => ({
    name: `${type} sinks or takes the wounded galley beside it`,
    turn: 'major',
    board: () => scene({
      tiles: SEA, ...SHORES,
      pieces: [piece('mine', type, 'ai-1', at(4, 5)), piece('foe', 'galley', 'player', at(5, 5), 10)],
    }),
    solved: run => lost(run, 'foe'),
  })),
  ...(['frigate', 'destroyer'] as const).map((type): Puzzle => ({
    name: `${type} attacks the enemy transport it has caught`,
    turn: 'major',
    board: () => scene({
      tiles: SEA, ...SHORES,
      pieces: [piece('mine', type, 'ai-1', at(4, 5)), piece('foe', 'transport', 'player', at(5, 5), 50)],
    }),
    solved: run => lost(run, 'foe') || hurt(run, 'foe'),
  })),
  ...(['galley', 'frigate'] as const).map((type): Puzzle => ({
    name: `${type} leaves a ship at peace alone`,
    turn: 'major',
    board: () => scene({
      tiles: SEA, player: { cities: [at(1, 1)] }, ai: { cities: [at(2, 5)] },
      pieces: [piece('mine', type, 'ai-1', at(4, 5)), piece('foe', 'galley', 'player', at(5, 5), 10)],
    }),
    solved: run => untouched(run, 'foe'),
  })),
  {
    name: 'a submarine strikes the wounded frigate beside it',
    turn: 'major',
    board: () => scene({
      tiles: SEA, ...SHORES,
      pieces: [piece('mine', 'submarine', 'ai-1', at(4, 5)), piece('foe', 'frigate', 'player', at(5, 5), 20)],
    }),
    solved: run => lost(run, 'foe') || hurt(run, 'foe'),
  },
  {
    name: 'a frigate takes no action against a submarine it cannot detect',
    turn: 'major',
    board: () => scene({
      tiles: SEA, ...SHORES,
      pieces: [piece('mine', 'frigate', 'ai-1', at(3, 5)), piece('foe', 'submarine', 'player', at(7, 5), 10)],
    }),
    solved: run => untouched(run, 'foe'),
  },
  // Amphibious.
  ...(['warrior', 'swordsman', 'musketeer'] as const).map((type): Puzzle => ({
    name: `a transport beside a hostile shore puts its ${type} ashore`,
    turn: 'major',
    board: () => embarked(scene({
      tiles: SEA, player: { ...WAR, cities: [at(9, 5)] }, ai: { cities: [at(1, 5)] },
      pieces: [piece('boat', 'transport', 'ai-1', at(7, 5)), piece('marine', type, 'ai-1', at(7, 5))],
    }), 'boat', ['marine']),
    solved: run => unitOf(run.after, 'marine') !== undefined && unitOf(run.after, 'marine')!.transportId === undefined,
  })),
];

/** #1877: two soldiers aboard a transport, a strait to cross to an enemy city, and a warship that could sink them. */
const OVERSEAS = at(12, 5);
function crossing(raider: Piece, escort: readonly Piece[], aboard = ['one', 'two']) {
  const state = surveyed(scene({
    width: 14, height: 11,
    tiles: Object.fromEntries([4, 5, 6, 7, 8, 9].flatMap(q => Array.from({ length: 11 }, (_, r) => [`${q},${r}`, { terrain: 'coast' as const }]))),
    player: { ...WAR, cities: [OVERSEAS] }, ai: { cities: [at(1, 5)] },
    pieces: [
      piece('boat', 'transport', 'ai-1', at(4, 5)), piece('one', 'swordsman', 'ai-1', at(3, 5)), piece('two', 'swordsman', 'ai-1', at(3, 4)),
      piece('home', 'warrior', 'ai-1', at(1, 5)), raider, ...escort,
    ],
  }), 'ai-1');
  if (raider.owner === PIRATES) pirateFleet(state, raider.id);
  return aboard.length > 0 ? embarked(state, 'boat', aboard) : state;
}
const convoys: Puzzle[] = [
  ...([['pirate_frigate', PIRATES], ['frigate', 'player']] as const).flatMap(([type, owner]) => ([true, false] as const).map((aboard): Puzzle => ({
    name: `soldiers ${aboard ? 'at sea' : 'on the shore'} cross behind their warship past a ${type}, and the transport lives`,
    turn: 'major',
    rounds: 4,
    board: () => crossing(piece('raider', type, owner, at(8, 2)), [piece('escort', 'frigate', 'ai-1', at(4, 7))], aboard ? undefined : []),
    solved: run => holderOf(run, OVERSEAS) === 'ai-1' && !lost(run, 'boat') && !lost(run, 'one') && !lost(run, 'two'),
  }))),
  {
    name: 'soldiers with no warship to guard them leave a transport that a pirate is about to sink',
    turn: 'major',
    rounds: 2,
    board: () => crossing(piece('raider', 'pirate_frigate', PIRATES, at(8, 2)), []),
    solved: run => !lost(run, 'one') && !lost(run, 'two'),
  },
];

/** A board where the named AI units are based at the AI city, which has an airfield. */
function airScene(techs: string[], pieces: Parameters<typeof scene>[0]) {
  const state = scene(pieces);
  const home = Object.values(state.cities).find(city => city.owner === 'ai-1')!;
  state.cities[home.id] = { ...home, buildings: [...home.buildings, 'airfield'] };
  state.civilizations['ai-1'] = {
    ...state.civilizations['ai-1']!,
    techState: { ...state.civilizations['ai-1']!.techState, completed: techs },
  };
  return { state, homeId: home.id };
}

const air: Puzzle[] = [
  ...(['bomber', 'biplane'] as const).map((type): Puzzle => ({
    name: `a ${type} strikes a wounded enemy within its range`,
    turn: 'major',
    board: () => {
      const { state, homeId } = airScene(['aviation'], {
        player: { ...WAR, cities: [at(1, 1)] }, ai: { cities: [at(5, 5)] },
        pieces: [piece('wing', type, 'ai-1', at(5, 5)), piece('foe', 'warrior', 'player', at(7, 5), 40)],
      });
      state.units['wing'] = { ...state.units['wing']!, airBase: { kind: 'city', cityId: homeId } };
      return state;
    },
    solved: run => hurt(run, 'foe'),
  })),
  {
    // A rifleman holds the city and water lies before it, so the one way there this turn is through the air.
    name: 'a paratrooper drops beside an enemy city its side is attacking',
    turn: 'major',
    board: () => airScene(['airborne-warfare'], {
      width: 10, height: 12, tiles: Object.fromEntries(Array.from({ length: 10 }, (_, q) => [`${q},6`, { terrain: 'coast' as const }])),
      player: { ...WAR, cities: [at(5, 1)] }, ai: { cities: [at(5, 8)] },
      pieces: [
        piece('para', 'paratrooper', 'ai-1', at(5, 8)), piece('spot', 'infantry', 'ai-1', at(5, 3)), piece('guard', 'rifleman', 'player', at(5, 1)),
      ],
    }).state,
    solved: run => distanceTo(run, 'para', at(5, 1)) <= 3,
  },
];

const landingDefense: Puzzle[] = [
  {
    name: '#2573: a nearby soldier steps into an undefended coastal city when a hostile transport approaches within landing reach',
    turn: 'major',
    board: () => {
      const sea = Object.fromEntries(
        Array.from({ length: 10 }, (_, r) => [0, 1, 2, 3].map(q => [`${q},${r}`, { terrain: 'coast' as const }])).flat(),
      );
      const state = scene({
        tiles: sea,
        player: { ...WAR, cities: [at(0, 0)] },
        ai: { cities: [at(4, 5), at(8, 8)] },
        pieces: [
          piece('guard', 'swordsman', 'ai-1', at(5, 5)),
          piece('raider-1', 'swordsman', 'ai-1', at(8, 8)),
          piece('raider-2', 'swordsman', 'ai-1', at(8, 7)),
          piece('boat', 'transport', 'player', at(2, 5)),
          piece('cargo-1', 'swordsman', 'player', at(4, 1)),
        ],
      });
      return embarked(state, 'boat', ['cargo-1']);
    },
    solved: run => {
      const guard = unitOf(run.after, 'guard');
      return guard !== undefined && guard.position.q === 4 && guard.position.r === 5;
    },
  },
];

describePuzzles('major tactics puzzles', puzzles);
describePuzzles('trap puzzles', traps);
describePuzzles('naval and amphibious puzzles', naval);
describePuzzles('convoy puzzles', convoys);
describePuzzles('air and airborne puzzles', air);
describePuzzles('landing defense puzzles', landingDefense);
