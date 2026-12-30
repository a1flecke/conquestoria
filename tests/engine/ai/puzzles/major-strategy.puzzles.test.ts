/**
 * #2306: what an AI civilization decides about its cities, treasury, research and neighbours. The human seat always
 * keeps a city, or the game ends at once and nothing further is decided.
 */
import type { TerrainType, UnitType } from '@/core/types';
import { hexKey } from '@/kernel/hex-utils';
import { BUILDINGS } from '@/domain/production/buildings.catalog';
import { getMarginalCivResearchGain } from '@/domain/economy/research-output.queries';
import { hasAICombatRole } from '@/domain/units/strategic-roles.queries';
import { UNIT_DEFINITIONS } from '@/domain/roster/unit-definitions.catalog';
import { techsThrough } from '../../../helpers/midgame-boards';
import { owned } from '../../../helpers/owned-state';
import {
  at, describePuzzles, moved, piece, scene, surveyed, unitOf, unitsOwnedBy, type Piece, type Puzzle, type PuzzleRun,
} from './puzzle-harness';
import { besieged, caughtSpy, ironForSale, seceded } from './strategy-boards';

const RIVAL = { cities: [at(1, 1)] };
const RIVAL_AT_WAR = { cities: [at(1, 1)], atWarWith: ['ai-1'] };
const HOME = { cities: [at(8, 8)] };

const aiCities = (run: PuzzleRun) => Object.values(run.after.cities).filter(city => city.owner === 'ai-1');
const aiCiv = (run: PuzzleRun) => run.after.civilizations['ai-1']!;
const happened = (run: PuzzleRun, type: string) => run.events.some(event => event.type === type);
const raised = (run: PuzzleRun) => unitsOwnedBy(run.after, 'ai-1')
  .filter(unit => !run.before.units[unit.id]);
const isAICombatUnit = (id: string | undefined): boolean =>
  id !== undefined && id in UNIT_DEFINITIONS && hasAICombatRole(id as UnitType);
/** A fighting unit trained this run or at the head of a queue. */
const orderedDefender = (run: PuzzleRun) => raised(run).some(unit => isAICombatUnit(unit.type))
  || aiCities(run).some(city => isAICombatUnit(city.productionQueue[0]));

const many = (count: number, type: UnitType, owner: string, place: (index: number) => [number, number]): Piece[] =>
  Array.from({ length: count }, (_, index) => piece(`${owner}-${type}-${index}`, type, owner, at(...place(index))));

const founding: Puzzle[] = [
  ...(['grassland', 'plains', 'hills', 'forest', 'desert', 'tundra'] as const).map((terrain): Puzzle => ({
    name: `a civilization with only a settler founds its first city on ${terrain}`,
    turn: 'major',
    board: () => scene({ terrain, player: RIVAL, pieces: [piece('settler', 'settler', 'ai-1', at(7, 7))] }),
    solved: run => aiCities(run).length === 1,
  })),
  ...([
    ['with a settler beside its capital', 'standard', at(11, 10)],
    ['with a settler three tiles out', 'standard', at(13, 10)],
    ['on the Explorer tier', 'explorer', at(11, 10)],
    ['on the Veteran tier', 'veteran', at(11, 10)],
  ] as const).map(([label, challenge, start]): Puzzle => ({
    name: `a civilization at peace founds a second city within twelve rounds ${label}`,
    turn: 'major',
    rounds: 12,
    board: () => scene({
      width: 20, height: 20, challenge, player: RIVAL, ai: { cities: [at(10, 10)] },
      pieces: [piece('settler', 'settler', 'ai-1', start)],
    }),
    solved: run => aiCities(run).length >= 2,
  })),
  // #1922: a settler is not left standing while a war holds the plan.
  ...(['swordsman', 'archer'] as const).map((type): Puzzle => ({
    name: `a civilization at war still founds with its idle settler while its ${type} fights`,
    turn: 'major',
    rounds: 8,
    board: () => scene({
      width: 14, height: 14, player: RIVAL_AT_WAR, ai: HOME,
      pieces: [piece('settler', 'settler', 'ai-1', at(8, 8)), piece('guard', type, 'ai-1', at(6, 6))],
    }),
    solved: run => aiCities(run).length >= 2,
  })),
  // #2577: at the expansion soft cap, an already-owned settler on a full island still ships across to settle.
  {
    name: 'a civilization at its city soft cap still ships its idle settler across the sea to settle',
    turn: 'major',
    rounds: 10,
    board: () => {
      // Every home city sits on its own tiny island surrounded by coast; only the eastern island (q=13..15, r=4..6) has room.
      const tiles: Record<string, { terrain: TerrainType }> = {};
      for (let q = 0; q < 18; q++) {
        for (let r = 0; r < 12; r++) tiles[`${q},${r}`] = { terrain: 'coast' };
      }
      const homeCities = [at(1, 1), at(5, 1), at(9, 1), at(1, 5), at(5, 5), at(1, 9), at(8, 5)];
      for (const c of [at(15, 1), ...homeCities]) tiles[hexKey(c)] = { terrain: 'grassland' };
      tiles['9,5'] = { terrain: 'grassland' };
      for (let q = 13; q <= 15; q++) {
        for (let r = 4; r <= 6; r++) tiles[`${q},${r}`] = { terrain: 'grassland' };
      }
      return surveyed(scene({
        width: 18, height: 12, turn: 40, tiles,
        player: { cities: [at(15, 1)] },
        ai: { cities: homeCities, techs: ['galleys'] },
        pieces: [
          piece('settler', 'settler', 'ai-1', at(9, 5)),
          piece('ship', 'transport', 'ai-1', at(10, 5)),
        ],
      }), 'ai-1');
    },
    solved: run => aiCities(run).length >= 8,
  },
  // #2577: a settler stranded where every tile within EXPANSION_SEARCH_RADIUS (8) is claimed walks further to a known site.
  {
    name: 'a settler with no legal site within eight tiles walks further to a known legal site and settles',
    turn: 'major',
    rounds: 16,
    board: () => surveyed(scene({
      width: 26, height: 7, turn: 40,
      player: { cities: [at(4, 3), at(8, 3), at(12, 3), at(16, 3)] },
      ai: { cities: [at(0, 1), at(0, 5)] },
      pieces: [piece('settler', 'settler', 'ai-1', at(10, 3))],
    }), 'ai-1'),
    solved: run => aiCities(run).length >= 3,
  },
  // #2577: a settler stranded on a crowded coast where every known tile is within 3 hexes of cities explores into fog to settle.
  {
    name: 'a settler with no known legal site walks toward unexplored land to find a site and settle',
    turn: 'major',
    rounds: 10,
    board: () => {
      const state = scene({
        width: 16, height: 3, turn: 40,
        player: { cities: [at(5, 1)] },
        ai: { cities: [at(1, 1)] },
        pieces: [piece('settler', 'settler', 'ai-1', at(6, 1))],
      });
      // ai-1 knows only q <= 7 (every tile within 3 hexes of (1,1) or (5,1)); q >= 8 is unexplored legal land.
      const civ = owned(state.civilizations, 'ai-1');
      for (let q = 0; q <= 7; q++) {
        for (let r = 0; r < 3; r++) civ.visibility.tiles[`${q},${r}`] = 'visible';
      }
      for (let q = 8; q < 16; q++) {
        for (let r = 0; r < 3; r++) civ.visibility.tiles[`${q},${r}`] = 'unexplored';
      }
      return state;
    },
    solved: run => aiCities(run).length >= 2,
  },
];

const research: Puzzle[] = [
  ...([1, 2, 4, 6, 9] as const).map((era): Puzzle => ({
    name: `an era ${era} civilization with nothing to research picks something`,
    turn: 'major',
    board: () => scene({ era, turn: era * 20, player: RIVAL, ai: { ...HOME, techs: techsThrough(era) } }),
    solved: run => aiCiv(run).techState.currentResearch !== null,
  })),
];

const production: Puzzle[] = [
  ...([1, 3, 5, 9] as const).map((era): Puzzle => ({
    name: `an era ${era} city with an empty queue is given something to build`,
    turn: 'major',
    board: () => scene({ era, turn: era * 20, player: RIVAL, ai: { ...HOME, techs: techsThrough(era) } }),
    solved: run => aiCities(run).every(city => city.productionQueue.length > 0),
  })),
  ...(['warrior', 'swordsman', 'archer', 'spearman'] as const).map((enemy): Puzzle => ({
    name: `a city with an enemy ${enemy} at its door raises a defender`,
    turn: 'major',
    board: () => scene({
      player: RIVAL_AT_WAR, ai: { cities: [at(7, 5)] },
      pieces: [piece('foe', enemy, 'player', at(5, 5))],
    }),
    solved: orderedDefender,
  })),
  // #2271: a late-era capital builds for research before it builds more army.
  ...([6, 9] as const).map((era): Puzzle => ({
    name: `an era ${era} capital without a single science building orders one`,
    turn: 'major',
    rounds: 3,
    board: () => scene({
      era, turn: 40, player: RIVAL, ai: { ...HOME, techs: techsThrough(era) },
      pieces: [piece('guard', 'rifleman', 'ai-1', at(8, 8)), piece('guard2', 'rifleman', 'ai-1', at(7, 8))],
    }),
    // A building counts by the science it would really add: with era 9 technology that is also a workshop.
    solved: run => aiCities(run).some(city => city.buildings.length > 0
      || city.productionQueue.some(id => BUILDINGS[id] && getMarginalCivResearchGain(run.after, 'ai-1', city.id, id) > 0)),
  })),
];

const treasury: Puzzle[] = [
  ...([500, 1000, 2000] as const).map((gold): Puzzle => ({
    name: `a threatened civilization with ${gold} gold buys a unit at once`,
    turn: 'major',
    board: () => scene({
      player: RIVAL_AT_WAR, ai: { cities: [at(7, 5)], gold },
      pieces: [piece('foe', 'swordsman', 'player', at(5, 5))],
    }),
    solved: run => raised(run).length > 0 && aiCiv(run).gold < gold,
  })),
  ...([0, 5, 40] as const).map((gold): Puzzle => ({
    name: `a threatened civilization with ${gold} gold never overspends`,
    turn: 'major',
    rounds: 3,
    board: () => scene({
      player: RIVAL_AT_WAR, ai: { cities: [at(7, 5)], gold },
      pieces: [piece('foe', 'swordsman', 'player', at(5, 5))],
    }),
    solved: run => aiCiv(run).gold >= 0,
  })),
  // An army one city cannot pay for is cut down.
  ...([14, 20] as const).map((count): Puzzle => ({
    name: `a one-city civilization with ${count} warriors does not keep them all`,
    turn: 'major',
    rounds: 3,
    board: () => scene({
      turn: 40, player: RIVAL, ai: HOME,
      pieces: many(count, 'warrior', 'ai-1', i => [3 + (i % 7), 6 + Math.floor(i / 7)]),
    }),
    solved: run => unitsOwnedBy(run.after, 'ai-1').filter(unit => unit.type === 'warrior').length < count,
  })),
];

const diplomacy: Puzzle[] = [
  ...(['swordsman', 'pikeman', 'musketeer'] as const).map((type): Puzzle => ({
    name: `four ${type}s beside an almost undefended neighbour go to war`,
    turn: 'major',
    board: () => scene({
      turn: 40, player: { cities: [at(2, 5)] }, ai: { cities: [at(7, 5)] },
      pieces: [
        piece('a', type, 'ai-1', at(4, 5)), piece('b', type, 'ai-1', at(4, 4)), piece('c', type, 'ai-1', at(4, 6)),
        piece('d', type, 'ai-1', at(7, 5)), piece('militia', 'warrior', 'player', at(2, 5)),
      ],
    }),
    solved: run => aiCiv(run).diplomacy.atWarWith.includes('player'),
  })),
  ...([3, 5, 7] as const).map((count): Puzzle => ({
    name: `one warrior facing ${count} riflemen declares no war`,
    turn: 'major',
    rounds: 6,
    board: () => scene({
      turn: 40, player: { cities: [at(2, 5)] }, ai: { cities: [at(7, 5)] },
      pieces: [piece('guard', 'warrior', 'ai-1', at(7, 5)), ...many(count, 'rifleman', 'player', i => [3, 2 + i])],
    }),
    solved: run => aiCiv(run).diplomacy.atWarWith.length === 0,
  })),
  ...(['swordsman', 'knight', 'rifleman'] as const).map((type): Puzzle => ({
    name: `an army of ${type}s declares no war on a civilization it has never met`,
    turn: 'major',
    rounds: 2,
    board: () => scene({
      width: 24, height: 24, turn: 40, player: RIVAL, ai: { cities: [at(20, 20)] },
      pieces: [piece('a', type, 'ai-1', at(20, 20)), piece('b', type, 'ai-1', at(19, 20))],
    }),
    solved: run => aiCiv(run).diplomacy.atWarWith.length === 0,
  })),
  ...(['swordsman', 'rifleman', 'knight'] as const).map((type): Puzzle => ({
    name: `a defenceless civilization at war with ${type}s asks for peace`,
    turn: 'major',
    board: () => scene({
      turn: 40, player: RIVAL_AT_WAR, ai: { cities: [at(7, 5)] },
      pieces: many(3, type, 'player', i => [4, 4 + i]),
    }),
    solved: run => happened(run, 'diplomacy:peace-requested'),
  })),
  // A war neither side is fighting.
  ...([40, 80, 160] as const).map((turn): Puzzle => ({
    name: `a war with no contact by turn ${turn} is offered an end`,
    turn: 'major',
    rounds: 6,
    board: () => scene({
      turn, player: RIVAL_AT_WAR, ai: HOME,
      pieces: [piece('theirs', 'warrior', 'player', at(1, 1))],
    }),
    solved: run => happened(run, 'diplomacy:peace-requested') || aiCiv(run).diplomacy.atWarWith.length === 0,
  })),
];

const statecraft: Puzzle[] = [
  {
    name: 'a civilization that can prove who struck it goes public',
    turn: 'major',
    board: caughtSpy,
    solved: run => happened(run, 'espionage:went-public'),
  },
  {
    name: 'a route to a foreign supplier carries terms to buy the missing material',
    turn: 'major',
    board: ironForSale,
    solved: run => (run.after.marketplace?.tradeRoutes ?? []).some(route => route.procurement !== undefined),
  },
  // Persia is a trader: its preferred Legacy path is the economic one.
  {
    name: 'a trader civilization at peace builds toward the economic victory within twenty rounds',
    turn: 'major',
    rounds: 20,
    board: () => scene({
      turn: 100, era: 4, player: RIVAL, ai: { ...HOME, civType: 'persia', techs: techsThrough(4) },
      pieces: [piece('guard', 'warrior', 'ai-1', at(8, 8))],
    }),
    solved: run => aiCities(run).some(city => [...city.buildings, city.productionQueue[0]!].some(id => ECONOMIC_BUILDINGS.includes(id))),
  },
];

const ECONOMIC_BUILDINGS = ['marketplace', 'harbor', 'bank', 'stock_exchange', 'caravanserai'];

const land: Puzzle[] = [
  ...(['grassland', 'plains', 'hills', 'forest', 'desert'] as const).map((terrain: TerrainType): Puzzle => ({
    name: `a worker among ${terrain} starts an improvement within three rounds`,
    turn: 'major',
    rounds: 3,
    board: () => scene({
      terrain, player: RIVAL, ai: { cities: [at(7, 7)], techs: techsThrough(3) },
      pieces: [piece('worker', 'worker', 'ai-1', at(7, 6))],
    }),
    solved: run => happened(run, 'improvement:started'),
  })),
  ...(['warrior', 'scout', 'swordsman'] as const).map((type): Puzzle => ({
    name: `a ${type} with nothing to guard goes exploring`,
    turn: 'major',
    board: () => scene({
      width: 20, height: 20, turn: 40, player: RIVAL, ai: { cities: [at(12, 12)] },
      pieces: [piece('mine', type, 'ai-1', at(12, 11)), piece('guard', 'warrior', 'ai-1', at(12, 12))],
    }),
    solved: run => moved(run, 'mine'),
  })),
  ...(['swordsman', 'spearman'] as const).map((type): Puzzle => ({
    name: `two ${type}s clear a barbarian camp beside their city within three rounds`,
    turn: 'major',
    rounds: 3,
    board: () => scene({
      player: RIVAL, ai: HOME, camps: [{ id: 'camp', at: at(6, 6) }],
      pieces: [piece('a', type, 'ai-1', at(7, 6)), piece('b', type, 'ai-1', at(7, 5))],
    }),
    solved: run => run.after.barbarianCamps['camp'] === undefined,
  })),
  // Below the standard tier's retreat line (40).
  ...([20, 35] as const).map((health): Puzzle => ({
    name: `a warrior at ${health} health at home recovers instead of wandering`,
    turn: 'major',
    rounds: 2,
    board: () => scene({ player: RIVAL, ai: HOME, pieces: [piece('mine', 'warrior', 'ai-1', at(8, 8), health)] }),
    solved: run => (unitOf(run.after, 'mine')?.health ?? 0) > health,
  })),
];

const reunion: Puzzle[] = [
  {
    name: 'a rich civilization buys back a breakaway city that is ready to talk',
    turn: 'major',
    board: () => seceded(80, 1000),
    solved: run => aiCities(run).length === 2,
  },
  {
    name: 'a breakaway city that is not ready to talk stays gone',
    turn: 'major',
    board: () => seceded(20, 1000),
    solved: run => aiCities(run).length === 1,
  },
  {
    name: 'a poor civilization does not buy back its breakaway city',
    turn: 'major',
    board: () => seceded(80, 10),
    solved: run => aiCities(run).length === 1 && aiCiv(run).gold >= 0,
  },
];

const reorder: Puzzle[] = (['library', 'marketplace'] as const).map((building): Puzzle => ({
  name: `a besieged city with a ${building} at the head of its queue puts a defender first`,
  turn: 'major',
  board: () => besieged(building),
  solved: orderedDefender,
}));

/** #2596: bombers over an industrial city that has an airfield, a garrison and its one Mobile AA. */
const bombed = (bombers: number): Puzzle => ({
  name: `a city with an airfield that sees enemy bombers (${bombers}) orders a fighter`,
  turn: 'major',
  rounds: 2,
  board: () => {
    const state = acquainted(scene({
      turn: 40, player: RIVAL_AT_WAR, ai: { cities: [at(7, 5)], techs: ['aviation', 'air-superiority', 'jet-aviation'], gold: 400 },
      pieces: [
        piece('guard', 'infantry', 'ai-1', at(7, 5)), piece('flak', 'mobile_aa', 'ai-1', at(7, 5)),
        ...many(bombers, 'bomber', 'player', i => [3, 4 + i]),
      ],
    }));
    const home = Object.values(state.cities).find(city => city.owner === 'ai-1')!;
    state.cities[home.id] = { ...home, buildings: [...home.buildings, 'workshop', 'forge', 'factory', 'airfield'] };
    return state;
  },
  solved: run => raised(run).some(unit => unit.type === 'jet_fighter')
    || aiCities(run).some(city => city.productionQueue.includes('jet_fighter')),
});

/** Two shores and the sea between them: the human city on the western one, the AI's on the eastern one. */
const STRAIT = Object.fromEntries([5, 6, 7, 8].flatMap(q =>
  Array.from({ length: 11 }, (_, r) => [`${q},${r}`, { terrain: 'coast' as TerrainType }])));
const acrossTheStrait = (options: { techs?: string[]; war?: boolean; pieces: Piece[] }) => acquainted(scene({
  width: 14, height: 11, turn: 40, tiles: STRAIT,
  player: { cities: [at(4, 5)], ...(options.war ? { atWarWith: ['ai-1'] } : {}) },
  ai: { cities: [at(9, 5)], techs: options.techs ?? [] },
  pieces: options.pieces,
}));

/** The two civilizations have met, and the AI has seen the whole board once. */
function acquainted(state: ReturnType<typeof scene>) {
  owned(state.civilizations, 'ai-1').knownCivilizations = ['player'];
  owned(state.civilizations, 'player').knownCivilizations = ['ai-1'];
  return surveyed(state, 'ai-1');
}

const war: Puzzle[] = [
  bombed(1),
  bombed(3),
  // #2210: a rival whose army nobody has looked at.
  ...([2, 9] as const).map((row): Puzzle => ({
    name: `a scout goes to look at the rival city in row ${row} before anybody speaks of war`,
    turn: 'major',
    rounds: 4,
    board: () => acquainted(scene({
      width: 20, height: 12, turn: 40, player: { cities: [at(3, row)] }, ai: { cities: [at(14, 5)] },
      pieces: [piece('scout', 'scout', 'ai-1', at(13, 5)), piece('guard', 'warrior', 'ai-1', at(14, 5))],
    })),
    solved: run => (aiCiv(run).visibility.lastSeen?.[`3,${row}`]?.observedTurn ?? 0) > run.before.turn,
  })),
  // #1866: an army with no way over is no reason for a war, and no way to win one.
  ...(['swordsman', 'rifleman', 'knight'] as const).map((type): Puzzle => ({
    name: `an army of ${type}s without a ship declares no war across the sea`,
    turn: 'major',
    rounds: 6,
    board: () => acrossTheStrait({ pieces: many(5, type, 'ai-1', i => [9 + i % 2, 3 + i]) }),
    solved: run => aiCiv(run).diplomacy.atWarWith.length === 0,
  })),
  ...(['swordsman', 'rifleman', 'knight'] as const).map((type): Puzzle => ({
    name: `an army of ${type}s without a ship offers an end to a war across the sea`,
    turn: 'major',
    rounds: 2,
    board: () => acrossTheStrait({ war: true, pieces: many(5, type, 'ai-1', i => [9 + i % 2, 3 + i]) }),
    solved: run => happened(run, 'diplomacy:peace-requested') || aiCiv(run).diplomacy.atWarWith.length === 0,
  })),
  ...(['trireme', 'frigate'] as const).map((type): Puzzle => ({
    name: `a port with an enemy ${type} off its shore puts a warship in its queue`,
    turn: 'major',
    rounds: 12,
    board: () => acrossTheStrait({
      war: true, techs: ['galleys', 'triremes'],
      pieces: [piece('foe', type, 'player', at(7, 5)), piece('a', 'swordsman', 'ai-1', at(9, 5)), piece('b', 'swordsman', 'ai-1', at(10, 5))],
    }),
    solved: run => [...raised(run).map(unit => unit.type), ...aiCities(run).flatMap(city => city.productionQueue)]
      .some(id => UNIT_DEFINITIONS[id as UnitType]?.domain === 'naval' && UNIT_DEFINITIONS[id as UnitType].strength > 0),
  })),
  ...(['warrior', 'swordsman', 'rifleman'] as const).map((type): Puzzle => ({
    name: `a civilization at war with fourteen ${type}s and one city trains no more of them`,
    turn: 'major',
    rounds: 8,
    board: () => scene({
      width: 20, height: 12, turn: 40, player: { cities: [at(2, 5)], atWarWith: ['ai-1'] }, ai: { cities: [at(16, 5)] },
      pieces: many(14, type, 'ai-1', i => [14 + i % 5, 2 + Math.floor(i / 5) * 3]),
    }),
    solved: run => !raised(run).some(unit => isAICombatUnit(unit.type)),
  })),
  ...(['swordsman', 'rifleman', 'knight'] as const).map((type): Puzzle => ({
    name: `at war a ${type} goes with the settler, and the new city has a guard`,
    turn: 'major',
    rounds: 10,
    board: () => surveyed(scene({
      width: 20, height: 12, turn: 40, player: { cities: [at(2, 5)], atWarWith: ['ai-1'] }, ai: { cities: [at(15, 5)] },
      pieces: [
        piece('settler', 'settler', 'ai-1', at(15, 5)), piece('escort', type, 'ai-1', at(15, 5)),
        piece('guard', type, 'ai-1', at(15, 5)), piece('theirs', 'warrior', 'player', at(2, 5)),
      ],
    }), 'ai-1'),
    solved: run => aiCities(run).length === 2 && aiCities(run).slice(1).every(city =>
      unitsOwnedBy(run.after, 'ai-1').some(unit => hexKey(unit.position) === hexKey(city.position) && isAICombatUnit(unit.type))),
  })),
  // #2578: a frontier within 16 hexes as the crow flies but >16 walking steps around a bay still gets a pathfinder journey.
  {
    name: 'a scout walks around a long bay to reach unexplored land that is near as the crow flies',
    turn: 'major',
    rounds: 6,
    board: () => {
      const bay = Object.fromEntries(Array.from({ length: 18 }, (_, q) => [`${q},6`, { terrain: 'coast' as TerrainType }]));
      const state = surveyed(scene({
        width: 21, height: 10, turn: 40, tiles: bay,
        player: { cities: [at(0, 9)] },
        ai: { cities: [at(2, 2)] },
        pieces: [piece('lookout', 'scout', 'ai-1', at(2, 5)), piece('guard', 'warrior', 'ai-1', at(2, 2))],
      }), 'ai-1');
      const civ = owned(state.civilizations, 'ai-1');
      for (let q = 0; q <= 9; q++) {
        for (let r = 7; r <= 9; r++) civ.visibility.tiles[`${q},${r}`] = 'unexplored';
      }
      return state;
    },
    solved: run => (unitOf(run.after, 'lookout')?.position.q ?? 0) >= 10,
  },
  // #2578: an auto-exploring scout crosses a mountain ridge via forced march instead of oscillating along its foot.
  {
    name: 'a scout crosses a mountain ridge to reach unexplored land beyond it',
    turn: 'major',
    rounds: 4,
    board: () => {
      const ridge = Object.fromEntries(Array.from({ length: 15 }, (_, q) => [`${q},6`, { terrain: 'mountain' as TerrainType }]));
      const state = surveyed(scene({
        width: 15, height: 10, turn: 40, tiles: ridge,
        player: { cities: [at(0, 9)] },
        ai: { cities: [at(2, 2)] },
        pieces: [piece('lookout', 'scout', 'ai-1', at(7, 5)), piece('guard', 'warrior', 'ai-1', at(2, 2))],
      }), 'ai-1');
      const civ = owned(state.civilizations, 'ai-1');
      for (let q = 0; q < 15; q++) {
        for (let r = 7; r <= 9; r++) civ.visibility.tiles[`${q},${r}`] = 'unexplored';
      }
      return state;
    },
    solved: run => (unitOf(run.after, 'lookout')?.position.r ?? 0) >= 6,
  },
  // #2578: at war with a known enemy, a distant frontier scout keeps exploring instead of walking back across the continent.
  {
    name: 'at war a distant frontier scout keeps exploring instead of walking back to a rear city',
    turn: 'major',
    rounds: 2,
    board: () => {
      const state = surveyed(scene({
        width: 25, height: 9, turn: 40,
        player: { cities: [at(1, 4)], atWarWith: ['ai-1'] },
        ai: { cities: [at(5, 4)] },
        pieces: [piece('lookout', 'scout', 'ai-1', at(19, 4))],
      }), 'ai-1');
      const civ = owned(state.civilizations, 'ai-1');
      for (let q = 22; q < 25; q++) {
        for (let r = 0; r < 9; r++) civ.visibility.tiles[`${q},${r}`] = 'unexplored';
      }
      return state;
    },
    solved: run => (unitOf(run.after, 'lookout')?.position.q ?? 0) > 19,
  },
];

describePuzzles('founding puzzles', founding);
describePuzzles('research puzzles', research);
describePuzzles('production puzzles', production);
describePuzzles('treasury puzzles', treasury);
describePuzzles('diplomacy puzzles', diplomacy);
describePuzzles('land and unit upkeep puzzles', land);
describePuzzles('reunification puzzles', reunion);
describePuzzles('statecraft puzzles', statecraft);
describePuzzles('queue order puzzles', reorder);
describePuzzles('war and reach puzzles', war);
