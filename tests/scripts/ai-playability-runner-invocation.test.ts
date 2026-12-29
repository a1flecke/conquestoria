import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  computeWatchEnvironmentFingerprint,
  discoverAIFastProbes,
  INVARIANTS_DIR,
  PUZZLES_DIR,
  selectAffectedAIProbes,
} from '../../scripts/ai-fast-probe-selector.mjs';
import {
  createWarmAIProbeSession,
  DEFAULT_IDLE_TTL_MS,
  DEFAULT_MAX_RUNS,
  hasActiveHeavyVerification,
  MAX_IDLE_TTL_MS,
  warmStatePaths,
} from '../../scripts/ai-fast-warm-runner.mjs';

/**
 * #1133 item K & #2446:
 *  - Pins `run-ai-playability-regressions.sh` to direct `yarn vitest run` with `--experimental.fsModuleCache`.
 *  - Proves `ai-fast-probe-selector.mjs` selects narrow affected probes and falls back to full `ai-fast` on
 *    shared-helper, config/setup, broad-module, dynamic-import, deleted-file, and empty changes.
 *  - Proves `ai-fast-warm-runner.mjs` invalidates edited puzzles and narrow AI modules (break -> fail -> fix -> pass),
 *    falls back and closes on shared-helper/config edits or active heavy verification, leaks no state across reordered
 *    cases or separate worktrees, enforces bounded run limits, and never reuses a prior passing result.
 */
describe('#1133 / #2446 AI playability runner invocation shape', () => {
  const scriptPath = resolve(process.cwd(), 'scripts/run-ai-playability-regressions.sh');
  const contents = readFileSync(scriptPath, 'utf8');

  it('invokes yarn vitest run directly with --experimental.fsModuleCache', () => {
    expect(contents).toMatch(/yarn vitest run/);
    expect(contents).toMatch(/--experimental\.fsModuleCache/);
  });

  it('does not route through the yarn test package-script layer', () => {
    expect(contents).not.toMatch(/yarn test\b/);
  });
});

describe('#2446 affected AI fast probe selector and safe fallbacks', () => {
  const repoRoot = process.cwd();
  const probes = discoverAIFastProbes(repoRoot);

  it('discovers all Layer 1 invariants and Layer 2 MicroBoard puzzles', () => {
    expect(INVARIANTS_DIR).toBe('tests/engine/ai/invariants');
    expect(PUZZLES_DIR).toBe('tests/engine/ai/puzzles');
    expect(probes.invariants.length).toBeGreaterThanOrEqual(7);
    expect(probes.puzzles.length).toBeGreaterThanOrEqual(3);
    expect(probes.all.length).toBe(probes.invariants.length + probes.puzzles.length);
  });

  it('selects only the edited puzzle or invariant file and marks partial selection clearly', () => {
    const puzzleEdit = selectAffectedAIProbes({
      root: repoRoot,
      changedFiles: ['tests/engine/ai/puzzles/npc-actors.puzzles.test.ts'],
    });
    expect(puzzleEdit.mode).toBe('affected');
    expect(puzzleEdit.fallbackReason).toBeNull();
    expect(puzzleEdit.partialSelection).toBe(true);
    expect(puzzleEdit.satisfiesFullAiFastGate).toBe(false);
    expect(puzzleEdit.invariants).toEqual([]);
    expect(puzzleEdit.puzzles).toEqual(['tests/engine/ai/puzzles/npc-actors.puzzles.test.ts']);

    const multiEdit = selectAffectedAIProbes({
      root: repoRoot,
      changedFiles: [
        'tests/engine/ai/invariants/unit-reservation.test.ts',
        'tests/engine/ai/puzzles/major-tactics.puzzles.test.ts',
      ],
      order: 'reverse',
    });
    expect(multiEdit.mode).toBe('affected');
    expect(multiEdit.selectedFiles).toEqual([
      'tests/engine/ai/puzzles/major-tactics.puzzles.test.ts',
      'tests/engine/ai/invariants/unit-reservation.test.ts',
    ]);
  });

  it('falls back to full ai-fast on shared helpers, config/setup, broad core, deleted, or empty changes', () => {
    const cases: Array<[string, string[], RegExp]> = [
      ['shared puzzle harness', ['tests/engine/ai/puzzles/puzzle-harness.ts'], /^shared-helper-changed:/],
      ['shared strategy boards', ['tests/engine/ai/puzzles/strategy-boards.ts'], /^shared-helper-changed:/],
      ['shared test helper', ['tests/helpers/owned-state.ts'], /^shared-helper-changed:/],
      ['vite config', ['vite.config.ts'], /^config-or-setup-changed:/],
      ['budget guard setup', ['tests/setup/test-budget-guard.ts'], /^config-or-setup-changed:/],
      ['broad core module', ['src/core/types.ts'], /^broad-src-module-changed:/],
      ['deleted/missing file', ['src/engine/ai/does-not-exist-anymore.ts'], /^deleted-or-missing-file:/],
      ['no changes', [], /^no-changes-full-fallback$/],
      ['docs only', ['docs/ai-campaign-diagnostics.md'], /^non-code-changes-full-fallback$/],
    ];

    for (const [label, changedFiles, reasonPattern] of cases) {
      const sel = selectAffectedAIProbes({ root: repoRoot, changedFiles });
      expect(sel.mode, label).toBe('full');
      expect(sel.fallbackReason, label).toMatch(reasonPattern);
      expect(sel.satisfiesFullAiFastGate, label).toBe(true);
      expect(sel.partialSelection, label).toBe(false);
      expect(sel.selectedFiles.length, label).toBe(probes.all.length);
    }
  });
});

function writeSyntheticWorktree(root: string, initialValue: number): void {
  mkdirSync(join(root, 'src/engine/ai'), { recursive: true });
  mkdirSync(join(root, 'tests/engine/ai/invariants'), { recursive: true });
  mkdirSync(join(root, 'tests/engine/ai/puzzles'), { recursive: true });
  mkdirSync(join(root, 'tests/setup'), { recursive: true });

  writeFileSync(
    join(root, 'vite.config.mjs'),
    `import { resolve } from 'node:path';
export default {
  resolve: { alias: { '@': resolve(import.meta.dirname, 'src') } },
  test: { globals: true, environment: 'node', pool: 'threads', dir: resolve(import.meta.dirname, 'tests') },
};
`,
  );

  writeFileSync(
    join(root, 'src/engine/ai/narrow-score.ts'),
    `export function narrowScore(x: number): number { return x + ${initialValue}; }\n`,
  );

  writeFileSync(
    join(root, 'tests/engine/ai/puzzles/puzzle-harness.ts'),
    `export const HARNESS_BONUS = 10;\n`,
  );

  writeFileSync(
    join(root, 'tests/engine/ai/invariants/inv-a.test.ts'),
    `describe('inv-a', () => {
  it('holds invariant', () => {
    expect(1 + 1).toBe(2);
  });
});
`,
  );

  writeFileSync(
    join(root, 'tests/engine/ai/puzzles/puz-a.test.ts'),
    `import { narrowScore } from '@/engine/ai/narrow-score';
import { HARNESS_BONUS } from './puzzle-harness';
describe('puz-a', () => {
  it('evaluates narrow AI score with harness', () => {
    expect(narrowScore(5) + HARNESS_BONUS).toBe(15 + ${initialValue});
  });
});
`,
  );

  writeFileSync(
    join(root, 'tests/engine/ai/puzzles/puz-b.test.ts'),
    `import { HARNESS_BONUS } from './puzzle-harness';
describe('puz-b', () => {
  it('remains isolated from puz-a regardless of order', () => {
    const local = [HARNESS_BONUS];
    local.push(1);
    expect(local).toEqual([10, 1]);
  });
});
`,
  );
}

describe('#2446 worktree-local warm runner invalidation, fallback, ordering, and bounded lifecycle', () => {
  const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), 'conquestoria-ai-warm-')));
  afterAll(() => {
    rmSync(tempRoot, { recursive: true, force: true });
  });

  it('invalidates narrow AI and puzzle edits (pass -> break -> fix), checks reordered runs, and falls back on shared-helper edits', async () => {
    const wtA = join(tempRoot, 'wt-a');
    const wtB = join(tempRoot, 'wt-b');
    writeSyntheticWorktree(wtA, 1);
    writeSyntheticWorktree(wtB, 1);

    // Worktree isolation: distinct state paths and distinct environment fingerprints.
    expect(warmStatePaths(wtA).socketPath).not.toBe(warmStatePaths(wtB).socketPath);
    expect(computeWatchEnvironmentFingerprint(wtA)).not.toBe(computeWatchEnvironmentFingerprint(wtB));
    expect(DEFAULT_IDLE_TTL_MS).toBeLessThanOrEqual(MAX_IDLE_TTL_MS);
    expect(DEFAULT_MAX_RUNS).toBeGreaterThan(0);

    // Dynamic import inside a module triggers ambiguous-dependency fallback.
    writeFileSync(
      join(wtA, 'src/engine/ai/dynamic-loader.ts'),
      'export async function load(name: string) { return import(name); }\n',
    );
    const dynamicSel = selectAffectedAIProbes({
      root: wtA,
      changedFiles: ['src/engine/ai/dynamic-loader.ts'],
    });
    expect(dynamicSel.mode).toBe('full');
    expect(dynamicSel.fallbackReason).toBe('ambiguous-dynamic-import:src/engine/ai/dynamic-loader.ts');

    const session = await createWarmAIProbeSession({ root: wtA, idleTtlMs: 30_000, maxRuns: 5 });
    try {
      // 1. Initial warm run of narrow AI module selects ONLY puz-a.test.ts and passes.
      const first = await session.runSelection({ changedFiles: ['src/engine/ai/narrow-score.ts'] });
      expect(first.ok).toBe(true);
      expect(first.usedWarmWorker).toBe(true);
      expect(first.reusedPriorPass).toBe(false);
      expect(first.partialSelection).toBe(true);
      expect(first.satisfiesFullAiFastGate).toBe(false);
      expect(first.selection?.selectedFiles).toEqual(['tests/engine/ai/puzzles/puz-a.test.ts']);
      expect(first.caseCounts).toEqual({ passed: 1, failed: 0, skipped: 0, total: 1 });

      // 2. Break the narrow AI module -> warm worker MUST invalidate and FAIL immediately.
      writeFileSync(
        join(wtA, 'src/engine/ai/narrow-score.ts'),
        'export function narrowScore(x: number): number { return x + 999; }\n',
      );
      const broken = await session.runSelection({ changedFiles: ['src/engine/ai/narrow-score.ts'] });
      expect(broken.ok).toBe(false);
      expect(broken.usedWarmWorker).toBe(true);
      expect(broken.invalidatedFiles).toContain('src/engine/ai/narrow-score.ts');
      expect(broken.caseCounts).toEqual({ passed: 0, failed: 1, skipped: 0, total: 1 });

      // 3. Fix the narrow AI module -> warm worker MUST invalidate again and PASS immediately.
      writeFileSync(
        join(wtA, 'src/engine/ai/narrow-score.ts'),
        'export function narrowScore(x: number): number { return x + 1; }\n',
      );
      const fixed = await session.runSelection({ changedFiles: ['src/engine/ai/narrow-score.ts'] });
      expect(fixed.ok).toBe(true);
      expect(fixed.usedWarmWorker).toBe(true);
      expect(fixed.invalidatedFiles).toContain('src/engine/ai/narrow-score.ts');
      expect(fixed.caseCounts).toEqual({ passed: 1, failed: 0, skipped: 0, total: 1 });

      // 4. Reordered cases (puz-b then puz-a) pass with zero state leakage.
      const reversed = await session.runSelection({
        changedFiles: [
          'tests/engine/ai/puzzles/puz-a.test.ts',
          'tests/engine/ai/puzzles/puz-b.test.ts',
        ],
        order: 'reverse',
      });
      expect(reversed.ok).toBe(true);
      expect(reversed.selection?.selectedFiles).toEqual([
        'tests/engine/ai/puzzles/puz-b.test.ts',
        'tests/engine/ai/puzzles/puz-a.test.ts',
      ]);
      expect(reversed.caseCounts).toEqual({ passed: 2, failed: 0, skipped: 0, total: 2 });

      // 5. Editing shared helper invalidates envFingerprint, closes the warm worker, and forces full fallback.
      writeFileSync(join(wtA, 'tests/engine/ai/puzzles/puzzle-harness.ts'), 'export const HARNESS_BONUS = 20;\n');
      const helperEdit = await session.runSelection({ changedFiles: ['tests/engine/ai/puzzles/puz-a.test.ts'] });
      expect(helperEdit.ok).toBe(false);
      expect(helperEdit.usedWarmWorker).toBe(false);
      expect(helperEdit.fallbackTriggered).toBe(true);
      expect(helperEdit.fallbackReason).toBe('environment-or-shared-helper-changed');
      expect(session.isClosed()).toBe(true);
    } finally {
      await session.close('test-cleanup');
    }
  }, 60_000);

  it('enforces bounded maxRuns lifecycle and yields to active heavy verification in the same worktree', async () => {
    const wt = join(tempRoot, 'wt-lifecycle');
    writeSyntheticWorktree(wt, 1);

    const bounded = await createWarmAIProbeSession({ root: wt, idleTtlMs: 30_000, maxRuns: 1 });
    try {
      const r1 = await bounded.runSelection({ changedFiles: ['tests/engine/ai/invariants/inv-a.test.ts'] });
      expect(r1.ok).toBe(true);
      expect(r1.runsCompleted).toBe(1);

      const r2 = await bounded.runSelection({ changedFiles: ['tests/engine/ai/invariants/inv-a.test.ts'] });
      expect(r2.usedWarmWorker).toBe(false);
      expect(r2.fallbackTriggered).toBe(true);
      expect(r2.fallbackReason).toBe('warm-worker-max-runs-reached');
      expect(bounded.isClosed()).toBe(true);
    } finally {
      await bounded.close('test-cleanup');
    }

    const capacitySession = await createWarmAIProbeSession({ root: wt, idleTtlMs: 30_000, maxRuns: 5 });
    try {
      mkdirSync(join(wt, '.verification'), { recursive: true });
      writeFileSync(join(wt, '.verification/full-suite.running'), 'active');
      expect(hasActiveHeavyVerification(wt)).toBe(true);

      const yielded = await capacitySession.runSelection({ changedFiles: ['tests/engine/ai/invariants/inv-a.test.ts'] });
      expect(yielded.usedWarmWorker).toBe(false);
      expect(yielded.fallbackTriggered).toBe(true);
      expect(yielded.fallbackReason).toBe('host-heavy-verification-active');
      expect(capacitySession.isClosed()).toBe(true);
    } finally {
      await capacitySession.close('test-cleanup');
    }
  }, 60_000);
});
