/**
 * #2306: the MicroBoard puzzle harness. A puzzle is a board, whose turn it is, and one question about what happened.
 * `major` plays the AI civilizations' round; `world` plays a whole game turn, where every non-major actor moves.
 *
 * A puzzle with a `gap` is a decision the AI does not make yet: it is registered with `it.fails`, so the change that
 * teaches it turns the test red until the `gap` is removed. Every puzzle, gap or not, is also built and played once
 * outside `it.fails`, so a broken board cannot pass as a known gap.
 */
import { describe, expect, it } from 'vitest';
import { processNonHumanMajorRound } from '@/engine/ai/ai-round-scheduler';
import type { GameState, HexCoord, Unit, UnitType } from '@/core/types';
import type { PirateFactionState } from '@/core/pirate-state';
import { workingStateOf, type WorkingState } from '@/core/working-state';
import { processTurn } from '@/engine/turn/turn-manager';
import { EventBus, type EventMap } from '@/kernel/event-bus';
import { mapDistance } from '@/kernel/hex-utils';
import type { Draft } from '@/kernel/immutability';
import { refreshLastSeenPresentationsForCiv } from '@/domain/visibility/last-seen.commands';
import { createMicroBoard, type MicroBoardOptions, type MicroCiv } from '../../../helpers/micro-board';
import { ownedPirates } from '../../../helpers/owned-state';
import { assertCargoReciprocity } from '../../../helpers/save-state-invariants';

export interface PuzzleRun {
  readonly before: GameState;
  readonly after: GameState;
  readonly events: ReadonlyArray<{ type: string; data: unknown }>;
}

export interface Puzzle {
  readonly name: string;
  readonly turn: 'major' | 'world';
  readonly board: () => WorkingState;
  readonly solved: (run: PuzzleRun) => boolean;
  /** Rounds to play; one unless the answer takes longer, as a siege does. */
  readonly rounds?: number;
  /** Why the AI does not solve this yet, with the issue that will. */
  readonly gap?: string;
}

class RecordingBus extends EventBus {
  readonly seen: Array<{ type: string; data: unknown }> = [];
  override emit<K extends keyof EventMap>(event: K, data: EventMap[K]): void {
    this.seen.push({ type: event, data });
    super.emit(event, data);
  }
}

function playPuzzle(puzzle: Puzzle): PuzzleRun {
  const before = puzzle.board();
  const bus = new RecordingBus();
  let after: GameState = before;
  // `rounds: 0` asks about the board as it stands.
  for (let round = 0; round < (puzzle.rounds ?? 1); round++) {
    // A game round: the AI civilizations act, then the world's turn moves everyone else and resets the units.
    if (puzzle.turn === 'major') after = processNonHumanMajorRound(after, bus).state;
    if (puzzle.turn === 'world' || puzzle.rounds !== undefined) after = processTurn(after, bus);
  }
  return { before, after, events: bus.seen };
}

/** Registers a table of puzzles. Names are unique, so a failure names one board. */
export function describePuzzles(title: string, puzzles: readonly Puzzle[]): void {
  describe(title, () => {
    it('gives every puzzle its own name', () => {
      expect(new Set(puzzles.map(puzzle => puzzle.name)).size).toBe(puzzles.length);
    });
    const runs = new Map<Puzzle, PuzzleRun>();
    const run = (puzzle: Puzzle): PuzzleRun => {
      let cached = runs.get(puzzle);
      if (!cached) runs.set(puzzle, cached = playPuzzle(puzzle));
      return cached;
    };
    for (const puzzle of puzzles) {
      if (puzzle.gap === undefined) {
        it(puzzle.name, () => expect(puzzle.solved(run(puzzle))).toBe(true));
        continue;
      }
      it(`${puzzle.name}: the board builds and plays`, () => expect(run(puzzle).after.turn).toBeGreaterThan(0));
      it.fails(`${puzzle.name} [gap: ${puzzle.gap}]`, () => expect(puzzle.solved(run(puzzle))).toBe(true));
    }
  });
}

export const at = (q: number, r: number): HexCoord => ({ q, r });

export interface Piece {
  readonly id: string;
  readonly type: UnitType;
  readonly owner: string;
  readonly at: HexCoord;
  readonly health?: number;
}

export const piece = (id: string, type: UnitType, owner: string, coord: HexCoord, health?: number): Piece =>
  ({ id, type, owner, at: coord, ...(health === undefined ? {} : { health }) });

export interface SceneOptions extends Omit<MicroBoardOptions, 'units' | 'civs'> {
  readonly pieces?: readonly Piece[];
  /** The two seats' cities, techs, wars and gold. Their units are the `pieces`. */
  readonly player?: MicroCiv;
  readonly ai?: MicroCiv;
}

/** A board whose every unit is named, so a puzzle can ask what became of it. */
export function scene(options: SceneOptions = {}): WorkingState {
  const { pieces = [], player = {}, ai = {}, ...board } = options;
  const state = createMicroBoard({
    ...board,
    civs: { player: { units: [], ...player }, 'ai-1': { units: [], ...ai } },
    units: pieces.map(({ id, type, owner, at: coord }) => ({ id, type, owner, at: coord })),
  });
  for (const { id, health } of pieces) {
    if (health !== undefined) state.units[id] = { ...state.units[id]!, health };
  }
  return state;
}

/** Puts soldiers aboard a ship, as if they had embarked on an earlier turn. A `scene` starts them on land. */
export function embarked(state: WorkingState, ship: string, soldiers: readonly string[]): WorkingState {
  const hull = state.units[ship]!;
  state.units[ship] = { ...hull, cargoUnitIds: [...soldiers] };
  for (const id of soldiers) state.units[id] = { ...state.units[id]!, transportId: ship, position: { ...hull.position } };
  assertCargoReciprocity(state);
  return state;
}

/** Shows `civId` the whole board but the `fog` tiles. What it has seen it still knows once its units move away. */
export function surveyed(state: WorkingState, civId: string, fog: readonly string[] = []): WorkingState {
  const civ = state.civilizations[civId]!;
  const tiles = Object.fromEntries(Object.keys(state.map.tiles).map(key => [key, fog.includes(key) ? 'fog' as const : 'visible' as const]));
  state.civilizations[civId] = { ...civ, visibility: { ...civ.visibility, tiles } };
  return workingStateOf(refreshLastSeenPresentationsForCiv(state, civId));
}

/** The owner of the pirate ships on a board. */
export const PIRATES = 'pirate-1';

/** Gives the pirate ship `flagship` a faction to sail it, out raiding. */
export function pirateFleet(state: WorkingState, flagship: string): WorkingState {
  const faction: Draft<PirateFactionState> = {
    id: PIRATES, name: PIRATES, spawnedRound: 1, behavior: 'raiding', maritimeStage: 3, notoriety: 2, shipIds: [flagship],
    headquarters: { kind: 'deep-sea-flotilla', flagshipUnitId: flagship, relocation: { planned: null, lastRelocatedRound: null } },
    tributeByCiv: {}, demandByCiv: {}, contract: null, intent: null, transitionGuards: { emittedEventKeys: [] },
  };
  ownedPirates(state).factions[PIRATES] = faction;
  return state;
}

export const unitOf = (state: GameState, id: string): Unit | undefined => state.units[id];
export const unitsOwnedBy = (state: GameState, owner: string): Unit[] =>
  Object.values(state.units).filter(unit => unit.owner === owner);
export const gone = (run: PuzzleRun, id: string): boolean => run.after.units[id] === undefined;
export const hurt = (run: PuzzleRun, id: string): boolean => {
  const now = run.after.units[id];
  return now === undefined || now.health < run.before.units[id]!.health;
};
export const untouched = (run: PuzzleRun, id: string): boolean => !hurt(run, id);
export const moved = (run: PuzzleRun, id: string): boolean => {
  const now = run.after.units[id];
  const then = run.before.units[id]!.position;
  return now !== undefined && (now.position.q !== then.q || now.position.r !== then.r);
};
/** How far `id` ended from `target`; `Infinity` when it is gone. */
export const distanceTo = (run: PuzzleRun, id: string, target: HexCoord): number => {
  const now = run.after.units[id];
  return now ? mapDistance(run.after.map, now.position, target) : Number.POSITIVE_INFINITY;
};
