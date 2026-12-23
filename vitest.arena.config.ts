import { existsSync, statSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import type { Plugin } from 'vite';
import { defineConfig, type ViteUserConfig } from 'vitest/config';
import baseConfigFactory from './vite.config';

/**
 * #1934 Phase 0: the ONLY config that can see `tests/simulation/arena/**`.
 *
 * The arena plays the current AI against a frozen copy of an earlier AI in the same game. The frozen copy is the
 * earlier revision's whole `src/` tree, extracted by `scripts/prepare-arena-baseline.sh <ref>` into
 * `.verification/arena-baseline/src`. Both trees use the `@/` alias, so the plain alias cannot serve them: this
 * config resolves `@/x` against the tree the importing file belongs to. A module of the frozen tree therefore only
 * ever loads frozen modules, and the two AIs share nothing but the plain-data `GameState` they are handed.
 *
 * Like the long-horizon config, this one is used by `yarn test:arena` and nothing else; `vite.config.ts` excludes
 * the arena directory unconditionally.
 *
 * `scripts/run-paired-seeds.sh` (`yarn test:ai-paired`) uses it too. There no game mixes the two AIs: the same campaign
 * is played once per tree, and `PAIRED_SEEDS_SIDE=baseline` points the tests' own `@/` imports at the frozen tree.
 */
const CURRENT_SRC = resolve(__dirname, 'src');
const BASELINE_SRC = resolve(__dirname, '.verification/arena-baseline/src');

const TESTS_SRC = process.env.PAIRED_SEEDS_SIDE === 'baseline' ? BASELINE_SRC : CURRENT_SRC;

const SUFFIXES = ['', '.ts', '.tsx', '/index.ts', '/index.tsx'];

function resolveInTree(root: string, request: string): string | null {
  const base = resolve(root, request);
  for (const suffix of SUFFIXES) {
    const candidate = `${base}${suffix}`;
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

function treeAwareAtAlias(): Plugin {
  return {
    name: 'arena-tree-aware-at-alias',
    enforce: 'pre',
    resolveId(source, importer) {
      if (!source.startsWith('@/')) return null;
      const fromBaseline = importer?.startsWith(`${BASELINE_SRC}${sep}`) ?? false;
      const [request, query] = source.slice(2).split('?', 2);
      const resolved = resolveInTree(fromBaseline ? BASELINE_SRC : TESTS_SRC, request!);
      if (!resolved) return null;
      return query ? `${resolved}?${query}` : resolved;
    },
  };
}

export default defineConfig(configEnv => {
  const base = (baseConfigFactory as (env: typeof configEnv) => ViteUserConfig)(configEnv);
  const { '@': _currentTreeAlias, ...otherAliases } = (base.resolve?.alias ?? {}) as Record<string, string>;
  return {
    ...base,
    plugins: [treeAwareAtAlias(), ...(base.plugins ?? [])],
    resolve: { ...base.resolve, alias: otherAliases },
    test: {
      ...base.test,
      include: ['simulation/arena/**/*.test.ts'],
      exclude: ['e2e/**'],
    },
  };
});
