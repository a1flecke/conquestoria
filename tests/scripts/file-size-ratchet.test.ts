import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  baselineFor,
  countLines,
  GROWTH_ALLOWANCE,
  LARGE_FILE_LINES,
  measureSourceFiles,
  ratchetProblems,
  SHRINK_ALLOWANCE,
} from '../../scripts/file-size-ratchet.mjs';

const ROOT = resolve(__dirname, '../..');
const BASELINE_PATH = resolve(ROOT, 'scripts/data/file-size-baseline.json');
const readBaseline = () => JSON.parse(readFileSync(BASELINE_PATH, 'utf8'));

describe('#1978 — large source files do not grow unrecorded', () => {
  it('matches the checked-in baseline', () => {
    expect(
      ratchetProblems(measureSourceFiles(), readBaseline()),
      'Split the file, or run ./scripts/dev.sh file-size-refresh and say why it grew in the PR.',
    ).toEqual([]);
  });

  it('records the constants the check enforces, so editing the JSON numbers cannot loosen it', () => {
    const baseline = readBaseline();
    expect([baseline.threshold, baseline.growthAllowance, baseline.shrinkAllowance])
      .toEqual([LARGE_FILE_LINES, GROWTH_ALLOWANCE, SHRINK_ALLOWANCE]);
  });

  describe('each direction fails when it should (synthetic sizes)', () => {
    const base = baselineFor({ 'src/engine/ai/basic-ai.ts': 2000, 'src/adapters/ui/city-panel.ts': 1500, 'src/small.ts': 40 });

    it('fails a +50-line edit to basic-ai.ts and allows one within the allowance', () => {
      const grown = ratchetProblems({ 'src/engine/ai/basic-ai.ts': 2050, 'src/adapters/ui/city-panel.ts': 1500, 'src/small.ts': 40 }, base);
      expect(grown).toHaveLength(1);
      expect(grown[0]).toMatch(/^src\/engine\/ai\/basic-ai\.ts: grew to 2050 lines, 50 past its baseline of 2000/);
      expect(ratchetProblems({ 'src/engine/ai/basic-ai.ts': 2000 + GROWTH_ALLOWANCE, 'src/adapters/ui/city-panel.ts': 1500, 'src/small.ts': 40 }, base))
        .toEqual([]);
    });

    it('fails a file that crosses the threshold without a baseline entry', () => {
      const problems = ratchetProblems({ 'src/engine/ai/basic-ai.ts': 2000, 'src/adapters/ui/city-panel.ts': 1500, 'src/small.ts': LARGE_FILE_LINES + 1 }, base);
      expect(problems).toEqual([expect.stringMatching(/^src\/small\.ts: 1001 lines crosses the 1000-line threshold/)]);
    });

    it('requires a shrink, a drop under the threshold and a deletion to be recorded', () => {
      expect(ratchetProblems({ 'src/engine/ai/basic-ai.ts': 2000 - SHRINK_ALLOWANCE - 1, 'src/adapters/ui/city-panel.ts': 1500, 'src/small.ts': 40 }, base))
        .toEqual([expect.stringMatching(/^src\/engine\/ai\/basic-ai\.ts: shrank to 1974 lines/)]);
      expect(ratchetProblems({ 'src/engine/ai/basic-ai.ts': 2000, 'src/adapters/ui/city-panel.ts': 990, 'src/small.ts': 40 }, base))
        .toEqual([expect.stringMatching(/^src\/adapters\/ui\/city-panel\.ts: now 990 lines, under the threshold/)]);
      expect(ratchetProblems({ 'src/engine/ai/basic-ai.ts': 2000, 'src/small.ts': 40 }, base))
        .toEqual([expect.stringMatching(/^src\/adapters\/ui\/city-panel\.ts: in the baseline but no longer exists/)]);
    });

    it('refreshing produces a baseline the same sizes satisfy, listing only large files', () => {
      const sizes = { 'src/a.ts': 1200, 'src/b.ts': 1000, 'src/c.ts': 5 };
      expect(baselineFor(sizes).files).toEqual({ 'src/a.ts': 1200 });
      expect(ratchetProblems(sizes, baselineFor(sizes))).toEqual([]);
    });
  });

  it('counts lines the way wc -l does', () => {
    expect(countLines('')).toBe(0);
    expect(countLines('a\nb\n')).toBe(2);
    expect(countLines('a\nb')).toBe(1);
  });
});
