/**
 * #2311, #2312: the Micro-Arena's boards for the world's own actors. The paired boards hold no lair and no fleet, and
 * little else of the world's, so their health would read "n/a" there. These play whole world turns around wounded beasts,
 * pirate fleets, barbarian bands, city-states and rebels, score them with Scorecard v2, and save the card for the report.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { BeastId, BeastLair, GameState, HexCoord, TerrainType, UnitType } from '@/core/types';
import { processTurn } from '@/engine/turn/turn-manager';
import { EventBus } from '@/kernel/event-bus';
import { at, piece, pirateFleet, PIRATES, scene, type SceneOptions } from '../../../engine/ai/puzzles/puzzle-harness';
import { simTimeout } from '../../../helpers/sim-timeout';
import { scoreNpcHealth, type CompetenceRound } from '../../ai-quality-scorecard';
import { observeCompetenceRound, watchCompetenceEvents } from '../../competence-observer';
import { MICRO_DIR } from '../micro-arena';

/** One scorecard window: a fleet that does nothing for this long counts against it. */
const ROUNDS = 10;
const LAIR = at(7, 5);

const world = (options: SceneOptions) => scene({
  ...options,
  player: { cities: [at(1, 1)], ...options.player },
  ai: { cities: [at(1, 8)], ...options.ai },
});

function beastBoard(beastId: BeastId, type: UnitType, terrain: TerrainType, where: HexCoord, health: number): GameState {
  const lairs: Record<string, BeastLair> = {
    [`lair-${beastId}`]: { id: `lair-${beastId}`, beastId, position: LAIR, status: 'awake', strength: 0, unitIds: ['beast'] },
  };
  return world({
    terrain, era: 3, lairs,
    pieces: [piece('beast', type, 'beasts', where, health), piece('intruder', 'warrior', 'player', at(4, 5))],
  });
}

const BEASTS = [
  ['giant_boar', 'beast_boar', 'forest'], ['dire_wolf', 'beast_wolf', 'tundra'],
  ['emerald_basilisk', 'beast_basilisk', 'jungle'], ['dune_wurm', 'beast_wurm', 'desert'],
  ['swamp_hydra', 'beast_hydra', 'swamp'],
] as const;

const WOUNDED_AT: ReadonlyArray<readonly [HexCoord, number]> = [[at(5, 5), 20], [at(6, 5), 35], [at(5, 4), 55], [LAIR, 30]];

const beastBoards = (): GameState[] => BEASTS.flatMap(([beastId, type, terrain]) =>
  WOUNDED_AT.map(([where, health]) => beastBoard(beastId, type, terrain, where, health)));

/** Open ocean, which a flotilla can relocate over, with a coastal shelf from q 8 where trade hulls sail. */
const sea = Object.fromEntries(Array.from({ length: 16 }, (_, index) => index + 3)
  .flatMap(q => Array.from({ length: 10 }, (_, r) => [`${q},${r}`, { terrain: q >= 8 ? 'coast' as const : 'ocean' as const }])));

function fleetBoard(ship: UnitType, pieces: ReturnType<typeof piece>[]): GameState {
  return pirateFleet(world({ width: 24, tiles: sea, pieces: [piece('flag', ship, PIRATES, at(5, 5)), ...pieces] }), 'flag');
}

const HULLS = ['pirate_frigate', 'pirate_ironclad'] as const;
const pirateBoards = (): GameState[] => HULLS.flatMap(ship => [
  fleetBoard(ship, []),
  fleetBoard(ship, [piece('trader', 'transport', 'player', at(14, 5))]),
  fleetBoard(ship, [piece('trader', 'transport', 'player', at(9, 3)), piece('guard', 'galley', 'player', at(10, 3))]),
  fleetBoard(ship, [piece('one', 'frigate', 'player', at(8, 5)), piece('two', 'frigate', 'player', at(8, 4))]),
]);

/** #2312: camps with a band at home, a raider abroad and a stray out of every camp's reach. */
const barbarianBoards = (): GameState[] => [at(8, 5), at(9, 3), at(7, 7)].flatMap(camp => (['warrior', 'swordsman', 'archer'] as const)
  .map((type, index) => world({
    width: 24,
    camps: [{ id: `camp-${index + 1}`, at: camp }],
    player: { cities: [at(1, 1)] },
    pieces: [
      piece('home', type, 'barbarian', camp),
      piece('abroad', type, 'barbarian', at(camp.q - 3, camp.r)),
      piece('stray', type, 'barbarian', at(19, 8)),
      piece('sentry', 'warrior', 'player', at(3, 3)), piece('worker', 'worker', 'player', at(4, 5)),
    ],
  })));

/** #2312: city-states at peace and under attack, with the attacker near enough to draw the guard out. */
const cityStateBoards = (): GameState[] => (['sparta', 'carthage'] as const).flatMap(definitionId => [
  [],
  [piece('near', 'warrior', 'player', at(9, 5))],
  [piece('one', 'swordsman', 'player', at(9, 5)), piece('two', 'archer', 'player', at(9, 6))],
].map(pieces => {
  const board = world({ minorCivs: [{ definitionId, at: at(7, 5) }], pieces });
  const id = `mc-${definitionId}`;
  const minor = board.minorCivs[id]!;
  if (pieces.length > 0) board.minorCivs[id] = { ...minor, diplomacy: { ...minor.diplomacy, atWarWith: ['player'] } };
  return board;
}));

/** #2312: bands risen outside a city, with farms to burn and sometimes someone to hunt. */
const rebelBoards = (): GameState[] => [
  [], [piece('worker', 'worker', 'player', at(8, 5))], [piece('guard', 'warrior', 'player', at(4, 4))],
].flatMap(others => (['warrior', 'swordsman', 'archer'] as const).map(type => world({
  player: { cities: [at(5, 5)] },
  tiles: Object.fromEntries(['6,5', '6,4', '4,6', '5,7', '7,4'].map(key => [key, { improvement: 'farm' as const, owner: 'player' }])),
  pieces: [piece('rebel', type, 'rebels', at(7, 5)), piece('other', type, 'rebels', at(4, 6)), ...others],
})));

function play(board: GameState): CompetenceRound[] {
  const bus = new EventBus();
  const watched = watchCompetenceEvents(bus);
  const rounds: CompetenceRound[] = [];
  let state = board;
  for (let round = 0; round < ROUNDS && !state.gameOver; round++) {
    const before = state;
    state = processTurn(state, bus);
    rounds.push(observeCompetenceRound(before, state, watched.take()));
  }
  return rounds;
}

const HEALTH = [
  'beastRegenRetreatRate', 'pirateRaidAndRelocationRate', 'barbarianZeroStrayFreezeRate',
  'minorCivGarrisonIntegrity', 'rebelActiveEngagementRate',
] as const;

describe('micro arena: the world\'s own actors (#2311, #2312)', () => {
  it('every kind of actor keeps busy and sensible, at 90 or better', () => {
    // Each board is its own scorecard run: a window is per board, so one busy fleet cannot cover for an idle one.
    const cards = [...beastBoards(), ...pirateBoards(), ...barbarianBoards(), ...cityStateBoards(), ...rebelBoards()]
      .map(board => scoreNpcHealth(play(board)));
    const totals = Object.fromEntries(HEALTH.map(id => {
      const hits = cards.reduce((sum, card) => sum + card[id].hits, 0);
      const opportunities = cards.reduce((sum, card) => sum + card[id].opportunities, 0);
      return [id, { hits, opportunities, score: opportunities === 0 ? null : Math.round((100 * hits) / opportunities) }];
    }));
    mkdirSync(MICRO_DIR, { recursive: true });
    writeFileSync(resolve(MICRO_DIR, 'npc-health.json'), JSON.stringify({ cards, totals }));
    console.log(HEALTH.map(id => `${id} ${totals[id]?.score} (${totals[id]?.hits}/${totals[id]?.opportunities})`).join('\n'));

    for (const id of HEALTH) {
      expect(totals[id]?.opportunities, id).toBeGreaterThanOrEqual(8);
      expect(totals[id]?.score, id).toBeGreaterThanOrEqual(90);
    }
  }, simTimeout(20_000));
});
