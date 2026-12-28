import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ViteUserConfig } from 'vitest/config';
import baseConfig from '../../vite.config';
import arenaConfig from '../../vitest.arena.config';

/**
 * #1934 meta-guard, the arena's copy of `ai-long-horizon-isolation.test.ts`. The arena plays whole campaigns against
 * a frozen AI that only exists after `scripts/prepare-arena-baseline.sh`, so it MUST stay explicit-run only:
 *
 *  - the default config excludes `tests/simulation/arena/**`,
 *  - `vitest.arena.config.ts` is the one place that re-opens it, and it is the only config that drops the plain `@`
 *    alias (it resolves `@/` per source tree instead),
 *  - the directory really holds an arena test, so the guard cannot pass vacuously,
 *  - no default test script, verification script, git hook, Claude hook or CI workflow reaches the arena.
 */

const REPO_ROOT = process.cwd();
const ARENA_GLOB = 'simulation/arena/**';

function resolveConfig(config: typeof baseConfig | typeof arenaConfig): ViteUserConfig {
  return (typeof config === 'function'
    ? config({ mode: 'test', command: 'serve', isSsrBuild: false, isPreview: false })
    : config) as ViteUserConfig;
}

describe('#1934 arena isolation', () => {
  it('the default config excludes the arena directory', () => {
    expect(resolveConfig(baseConfig).test?.exclude).toContain(ARENA_GLOB);
  });

  it('the arena config is the one place that re-includes it, inheriting everything else', () => {
    const arena = resolveConfig(arenaConfig);
    const base = resolveConfig(baseConfig);
    expect(arena.test?.include).toEqual(['simulation/arena/**/*.test.ts']);
    expect(arena.test?.exclude ?? []).not.toContain(ARENA_GLOB);
    expect(arena.test?.dir).toBe(base.test?.dir);
    expect(arena.test?.maxWorkers).toBe(base.test?.maxWorkers);
    expect(arena.resolve?.alias).not.toHaveProperty('@');
    expect(arena.plugins?.some(plugin => (plugin as { name?: string } | null)?.name === 'arena-tree-aware-at-alias'))
      .toBe(true);
  });

  it('the arena directory actually contains an arena test', () => {
    expect(readdirSync(resolve(REPO_ROOT, 'tests/simulation/arena')).filter(name => name.endsWith('.test.ts')))
      .not.toHaveLength(0);
  });

  it('no default test script, verification script, hook or CI workflow reaches the arena by name', () => {
    const forbidden = [/test:arena\b/, /vitest\.arena\.config/, /prepare-arena-baseline/, /test:ai-paired\b/, /run-paired-seeds/, /test:ai-micro-arena\b/, /run-ai-micro-arena/, /run-ai-arena/];
    const explicitFiles = [
      'package.json',
      'scripts/run-test-suite.sh',
      'scripts/run-tests-by-local-tier.sh',
      'scripts/verify-before-push.sh',
      'scripts/verify-pr.sh',
      'scripts/run-durable-test-suite.sh',
      '.githooks/pre-push',
      '.githooks/pre-commit',
    ];
    const scannedDirs = ['.github/workflows', '.claude/hooks'];
    const gatingFiles = [
      ...explicitFiles.filter(rel => existsSync(resolve(REPO_ROOT, rel))),
      ...scannedDirs.flatMap(dir => readdirSync(resolve(REPO_ROOT, dir))
        .map(name => `${dir}/${name}`)
        .filter(rel => statSync(resolve(REPO_ROOT, rel)).isFile())),
    ];
    expect(gatingFiles).toContain('.github/workflows/deploy.yml');
    for (const relPath of gatingFiles) {
      // package.json defines the explicit scripts; those lines are the only allowed mentions.
      const lines = readFileSync(resolve(REPO_ROOT, relPath), 'utf8').split('\n')
        .filter(line => relPath !== 'package.json' || !/"test:(arena|ai-paired|ai-micro-arena)":/.test(line));
      for (const pattern of forbidden) {
        const offending = lines.find(line => pattern.test(line));
        expect(offending, `${relPath} references the arena (${pattern}): ${offending?.trim()}`).toBeUndefined();
      }
    }
  });
});
