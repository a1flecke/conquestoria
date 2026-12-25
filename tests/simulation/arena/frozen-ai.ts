/** The frozen AI the arenas play against, extracted by `scripts/prepare-arena-baseline.sh <ref>`. */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { prepareMajorCivStrategicPlan } from '@/engine/ai/ai-prepared-turn';
import { processPreparedAITurn } from '@/engine/ai/basic-ai';
import { speakingOlderDemands, type ArenaAI } from '../arena-match';

export const BASELINE_DIR = resolve(process.cwd(), '.verification/arena-baseline');

export const CURRENT_AI: ArenaAI = { prepare: prepareMajorCivStrategicPlan, executePrepared: processPreparedAITurn };

/** A tree frozen before #2056 keeps its AI in `src/ai`, a later one in `src/engine/ai`. */
function frozenModule(name: string): string {
  const current = resolve(BASELINE_DIR, `src/engine/ai/${name}.ts`);
  return existsSync(current) ? current : resolve(BASELINE_DIR, `src/ai/${name}.ts`);
}

export async function loadBaselineAI(): Promise<{ ai: ArenaAI; baseline: { ref: string; sha: string } }> {
  const manifestPath = resolve(BASELINE_DIR, 'baseline.json');
  if (!existsSync(manifestPath)) {
    throw new Error('arena: no frozen AI. Run ./scripts/prepare-arena-baseline.sh <ref> first.');
  }
  const baseline = JSON.parse(readFileSync(manifestPath, 'utf8')) as { ref: string; sha: string };
  const prepared = await import(frozenModule('ai-prepared-turn')) as {
    prepareMajorCivStrategicPlan: ArenaAI['prepare'];
  };
  const turn = await import(frozenModule('basic-ai')) as {
    processPreparedAITurn: ArenaAI['executePrepared'];
  };
  if (prepared.prepareMajorCivStrategicPlan === CURRENT_AI.prepare) {
    throw new Error('arena: the frozen AI resolved to the current tree; check vitest.arena.config.ts');
  }
  return {
    ai: speakingOlderDemands({
      prepare: prepared.prepareMajorCivStrategicPlan, executePrepared: turn.processPreparedAITurn,
    }),
    baseline,
  };
}
