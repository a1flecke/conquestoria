import { resolve } from 'node:path';
import { treeDigest } from '../helpers/tree-digest';

/**
 * Which campaigns a paired-seed comparison plays and where their results live (#1934). The statistics are in
 * `paired-seeds.ts`; `scripts/run-paired-seeds.sh` drives the runs.
 */

export type PairedSide = 'baseline' | 'current';

/**
 * The matrix campaigns that finish in under ten minutes each, covering every tier, three map sizes and hot seat.
 * `PAIRED_SEEDS_SCENARIOS` names others (`lh-late-era-medium` for a late-era change).
 */
const DEFAULT_PAIRED_SCENARIOS = [
  'lh-explorer-small', 'lh-veteran-small', 'lh-hotseat-medium', 'lh-standard-medium', 'lh-standard-large',
] as const;

/** Three new seeds per campaign: 15 pairs, enough for a change seen in most seeds to be told from luck. */
const DEFAULT_SEEDS_PER_SCENARIO = 3;

export interface PairedCampaign {
  scenario: string;
  variant: string;
  /** Rounds to play instead of the scenario's own, for trying the tool out; null plays the whole campaign. */
  rounds: number | null;
}

export interface PairedSettings {
  scenarios: readonly string[];
  seedsPerScenario: number;
  rounds: number | null;
}

function positiveInteger(name: string, raw: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) throw new Error(`${name} must be a whole number above 0, not "${raw}"`);
  return value;
}

export function readPairedSettings(env: Readonly<Record<string, string | undefined>>): PairedSettings {
  const scenarios = env.PAIRED_SEEDS_SCENARIOS?.split(',').map(name => name.trim()).filter(Boolean)
    ?? [...DEFAULT_PAIRED_SCENARIOS];
  if (scenarios.length === 0) throw new Error('PAIRED_SEEDS_SCENARIOS names no scenario');
  if (new Set(scenarios).size !== scenarios.length) throw new Error('PAIRED_SEEDS_SCENARIOS names a scenario twice');
  return {
    scenarios,
    seedsPerScenario: env.PAIRED_SEEDS_COUNT
      ? positiveInteger('PAIRED_SEEDS_COUNT', env.PAIRED_SEEDS_COUNT)
      : DEFAULT_SEEDS_PER_SCENARIO,
    rounds: env.PAIRED_SEEDS_ROUNDS ? positiveInteger('PAIRED_SEEDS_ROUNDS', env.PAIRED_SEEDS_ROUNDS) : null,
  };
}

/** Every campaign once, by seed first, so a run that stops early has covered every scenario. */
export function planPairedCampaigns(settings: PairedSettings): PairedCampaign[] {
  return Array.from({ length: settings.seedsPerScenario }, (_, i) => `alt${i + 1}`)
    .flatMap(variant => settings.scenarios.map(scenario => ({ scenario, variant, rounds: settings.rounds })));
}

/**
 * The campaigns both revisions finished, and for each of the others which revision did not. A game that crashes leaves
 * no result; its seed cannot be compared, and the report must say so.
 */
export function splitFinishedCampaigns(
  campaigns: readonly PairedCampaign[],
  finished: (side: PairedSide, campaign: PairedCampaign) => boolean,
): { both: PairedCampaign[]; leftOut: string[] } {
  const both: PairedCampaign[] = [];
  const leftOut: string[] = [];
  for (const campaign of campaigns) {
    const unfinished = (['baseline', 'current'] as const).filter(side => !finished(side, campaign));
    if (unfinished.length === 0) both.push(campaign);
    else leftOut.push(`${campaign.scenario} ${campaign.variant} (${unfinished.join(' and ')})`);
  }
  return { both, leftOut };
}

const ROOT = process.cwd();
const BASELINE_SRC = resolve(ROOT, '.verification/arena-baseline/src');

/**
 * Results are filed under the content of everything that produced them: the revision's `src/` and the test harness
 * that plays it. A changed file gets a new directory, so a result is never reused for code that did not make it, and
 * a second experiment against the same baseline plays only its own side.
 */
export function pairedResultDir(side: PairedSide): string {
  const src = side === 'baseline' ? BASELINE_SRC : resolve(ROOT, 'src');
  const digest = treeDigest(src, resolve(ROOT, 'tests/simulation'), resolve(ROOT, 'tests/helpers'));
  return resolve(ROOT, '.verification/paired-seeds', digest.slice(0, 16));
}

export function pairedResultName(campaign: PairedCampaign): string {
  return `${campaign.scenario}.${campaign.variant}${campaign.rounds === null ? '' : `.r${campaign.rounds}`}.json`;
}
