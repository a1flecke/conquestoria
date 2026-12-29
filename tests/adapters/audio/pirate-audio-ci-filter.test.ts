import { fixtureValue } from '../../helpers/fixture-value';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PIRATE_AUDIO_SOURCES, type PirateAudioSource } from '../../../src/adapters/audio/pirate-audio-sources';

/**
 * #2002 — the `pirate-audio-reproducibility` job in `.github/workflows/deploy.yml` runs the deterministic generator
 * check only when one of its inputs changed. Its `case` pattern is generated from `PIRATE_AUDIO_SOURCES` here and the
 * workflow must match it exactly, so a new source asset or output directory cannot be added without the filter.
 */
const ROOT = resolve(__dirname, '../../..');
const WORKFLOW = '.github/workflows/deploy.yml';
const GENERATOR = 'scripts/generate-pirate-sfx.sh';

/** Inputs that are not audio assets: the generator, its declaration, its test, the toolchain and the workflow. */
const LEADING_INPUTS = [GENERATOR, 'src/adapters/audio/pirate-audio-sources.ts', 'tests/adapters/audio/pirate-sfx-generator.test.ts'];
const TRAILING_INPUTS = ['package.json', 'yarn.lock', '.yarnrc.yml', '.yarn/*', WORKFLOW];

export function pirateAudioCiPattern(sources: readonly PirateAudioSource[]): string {
  const outputDirs: string[] = [];
  for (const file of sources.flatMap(source => source.localFiles)) {
    const dir = `public/${file.slice(0, file.lastIndexOf('/'))}/*`;
    if (!outputDirs.includes(dir)) outputDirs.push(dir);
  }
  const assets = [...new Set(sources.flatMap(source => source.sourceAssetFiles ?? []))].map(file => `public/${file}`);
  return [...LEADING_INPUTS, ...outputDirs, ...assets, ...TRAILING_INPUTS].join('|');
}

/** The `case` pattern the job's change-detection step uses today. */
function workflowPattern(): string {
  const workflow = readFileSync(resolve(ROOT, WORKFLOW), 'utf8');
  const start = workflow.indexOf('\n  pirate-audio-reproducibility:\n');
  expect(start, 'the pirate-audio-reproducibility job exists').toBeGreaterThan(-1);
  const nextJob = workflow.slice(start + 1).search(/\n {2}[a-z][a-z0-9-]*:\n/);
  const job = workflow.slice(start, nextJob === -1 ? undefined : start + 1 + nextJob);
  const match = /case "\$file" in\n\s+(\S+)\)\n/.exec(job);
  expect(match, 'the job detects changes with a single-line `case "$file" in` pattern').not.toBeNull();
  return fixtureValue(match![1]);
}

/** Bash `case` glob semantics for the patterns used here: `*` matches anything, including `/`. */
function caseMatches(pattern: string, path: string): boolean {
  return pattern.split('|').some(alternative => {
    const regex = new RegExp(`^${alternative.split('*').map(part => part.replace(/[.+?^${}()[\]\\]/g, '\\$&')).join('.*')}$`);
    return regex.test(path);
  });
}

describe('#2002 — pirate audio CI path filter', () => {
  it('is exactly the pattern generated from PIRATE_AUDIO_SOURCES', () => {
    const expected = pirateAudioCiPattern(PIRATE_AUDIO_SOURCES);
    expect(
      workflowPattern(),
      `Replace the case pattern in ${WORKFLOW}'s pirate-audio-reproducibility job with:\n              ${expected})`,
    ).toBe(expected);
  });

  it('covers every output, source asset and fixed input', () => {
    const pattern = workflowPattern();
    const paths = [
      ...PIRATE_AUDIO_SOURCES.flatMap(source => [...source.localFiles, ...(source.sourceAssetFiles ?? [])]).map(file => `public/${file}`),
      ...LEADING_INPUTS,
      'package.json', 'yarn.lock', '.yarnrc.yml', '.yarn/releases/yarn-4.6.0.cjs', WORKFLOW,
    ];
    expect(paths.filter(path => !caseMatches(pattern, path))).toEqual([]);
    expect(caseMatches(pattern, 'src/domain/cities/city.turn.ts')).toBe(false);
    expect(caseMatches(pattern, 'public/audio/sfx/archer-attack.ogg')).toBe(false);
  });

  it('declares every audio asset the generator script reads, so the filter cannot miss one', () => {
    const script = readFileSync(resolve(ROOT, GENERATOR), 'utf8');
    const declared = new Set(PIRATE_AUDIO_SOURCES.flatMap(source => [...(source.sourceAssetFiles ?? []), ...source.localFiles]));
    const read = [...new Set([...script.matchAll(/\baudio\/[a-z0-9/_-]+\.ogg\b/g)].map(match => match[0]))].sort();
    expect(read.length, 'the generator still names its source assets').toBeGreaterThan(0);
    expect(read.filter(path => !declared.has(path))).toEqual([]);
  });

  it('changes when a source asset or an output directory is added', () => {
    const base = pirateAudioCiPattern(PIRATE_AUDIO_SOURCES);
    const withAsset = pirateAudioCiPattern([
      ...PIRATE_AUDIO_SOURCES,
      { ...fixtureValue(PIRATE_AUDIO_SOURCES[0]), id: 'probe', sourceAssetFiles: ['audio/sfx/probe-source.ogg'], localFiles: ['audio/music/pirates/probe.ogg'] },
    ]);
    expect(withAsset).not.toBe(base);
    expect(caseMatches(withAsset, 'public/audio/sfx/probe-source.ogg')).toBe(true);
    expect(caseMatches(withAsset, 'public/audio/music/pirates/probe.ogg')).toBe(true);
    expect(caseMatches(base, 'public/audio/sfx/probe-source.ogg')).toBe(false);
  });
});
