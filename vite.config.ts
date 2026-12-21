import { defineConfig, type Plugin } from 'vite';
import { resolve } from 'path';

export default defineConfig(({ mode }) => {
  const isTauri = mode === 'tauri' || process.env.TAURI_ENV_PLATFORM !== undefined;
  const isVitest = process.env.VITEST !== undefined;
  const cacheDir = isVitest
    ? process.env.CONQUESTORIA_VITEST_CACHE_DIR ?? resolve(__dirname, '.vite/vitest')
    : resolve(__dirname, '.vite/vite');
  const plugins: Plugin[] = isTauri
    ? [{
      name: 'conquestoria-tauri-index-html',
      transformIndexHtml(html) {
        return html.replace(/\s*<link rel="manifest" href="\/conquestoria\/manifest\.json" \/>/, '');
      },
    }]
    : [];

  return {
    base: isTauri ? './' : '/conquestoria/',
    define: {
      'import.meta.env.VITE_CONQUESTORIA_DISTRIBUTION': JSON.stringify(
        isTauri ? 'tauri' : 'web',
      ),
    },
    plugins,
    cacheDir,
    resolve: {
      alias: {
        '@': resolve(__dirname, 'src'),
      },
    },
    build: {
      outDir: 'dist',
      sourcemap: true,
    },
    test: {
      globals: true,
      environment: 'node',
      // #2166: worker_threads avoids per-process fork/import overhead (~2x faster wall-clock
      // on tests/core/ with zero process.chdir() usage in the repo).
      pool: 'threads',
      dir: resolve(__dirname, 'tests'),
      // Three directories are explicit-run only and excluded here UNCONDITIONALLY so
      // `yarn test` / `test:regular` / `test:intensive-simulations` / `verify:push` / the pre-push hooks
      // / CI can never discover them:
      //  - `simulation/long-horizon/**` — the #1005 heavyweight AI campaign suite
      //    (300-500 turn deterministic campaigns), via `vitest.long-horizon.config.ts`
      //    (`yarn test:ai-long`). Guarded by `tests/scripts/ai-long-horizon-isolation.test.ts`.
      //  - `perf/report/**` — the #1007 local wall-clock performance reporter, via
      //    `vitest.perf.config.ts` (`yarn perf:report`). Guarded by
      //    `tests/scripts/perf-isolation.test.ts`. (The #1007 ALGORITHMIC budgets —
      //    `tests/perf/algorithmic-budgets.test.ts` — DO run in the ordinary suite,
      //    intensive-simulations local tier; only the wall-clock reporter is excluded.)
      //  - `simulation/arena/**` — the #1934 arena (current AI vs a frozen earlier AI), via
      //    `vitest.arena.config.ts` (`yarn test:arena`). Guarded by `tests/scripts/arena-isolation.test.ts`.
      exclude: ['e2e/**', 'simulation/long-horizon/**', 'simulation/arena/**', 'perf/report/**'],
      // A test the profile measured as heavy must declare a budget sized from that measurement; this compares the
      // declared timeout with scripts/data/test-budget-ledger.json after each file (scripts/test-budget.mjs).
      setupFiles: [resolve(__dirname, 'tests/setup/test-budget-guard.ts')],
      // Vitest only manages workers inside one process. A local 25% budget leaves
      // headroom for up to four concurrent worktree runs; CI is isolated and can use
      // the available parallelism. VITEST_MAX_WORKERS is Vitest's official override.
      maxWorkers: process.env.VITEST_MAX_WORKERS ?? (process.env.CI ? '100%' : '25%'),
    },
  };
});
