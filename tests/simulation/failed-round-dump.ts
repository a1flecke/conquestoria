/**
 * #2310: keeps the round in which a campaign failed. With `CONQUESTORIA_DUMP_FAILED_ROUND=1` a campaign that breaks an
 * invariant writes the state before and after that round, and why the AI did what it did in it, to
 * `.verification/failed-rounds/`. `before` can be played again; without the variable nothing is written.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { GameState } from '@/core/types';
import type { AIDecisionTrace } from '@/engine/ai/ai-decision-trace';

/** What a campaign has seen of the round it is in. */
export interface RoundInPlay {
  round: number;
  before: GameState;
  /** `null` when the round itself threw. */
  after: GameState | null;
  traces: readonly AIDecisionTrace[];
}

export const FAILED_ROUNDS_DIR = resolve(process.cwd(), '.verification/failed-rounds');

/** The error to throw for `error`: with the file named in it when the round was kept, and `error` itself when not. */
export function keepFailedRound(
  seed: string, error: unknown, inPlay: RoundInPlay | null,
  { wanted = process.env.CONQUESTORIA_DUMP_FAILED_ROUND === '1', dir = FAILED_ROUNDS_DIR } = {},
): unknown {
  if (!wanted || !inPlay) return error;
  const message = error instanceof Error ? error.message : String(error);
  const file = resolve(dir, `${seed.replace(/[^\w.-]+/g, '_')}-round-${inPlay.round}.json`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, JSON.stringify({ seed, error: message, ...inPlay }));
  return new Error(`${message}\nThe round is kept in ${file}`, { cause: error });
}
