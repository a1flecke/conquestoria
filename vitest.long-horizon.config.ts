import { defineConfig, type ViteUserConfig } from 'vitest/config';
import { BaseSequencer } from 'vitest/node';
import baseConfigFactory from './vite.config';

/**
 * #1934: the slowest campaigns start first, so none is left to run alone at the end. The order is by measured time (see
 * `campaign-scenarios.ts`); a file not named here is short and goes last.
 */
const SLOWEST_FIRST = [
  'lh-veteran-large', 'lh-standard-medium', 'lh-veteran-medium', 'lh-late-era-medium', 'lh-standard-large',
  'lh-explorer-small', 'lh-hotseat-medium', 'lh-veteran-small', 'lh-standard-small',
];

class SlowestFirstSequencer extends BaseSequencer {
  override async sort(files: Parameters<BaseSequencer['sort']>[0]) {
    const rank = (moduleId: string) => {
      const index = SLOWEST_FIRST.findIndex(seed => moduleId.endsWith(`/matrix/${seed}.test.ts`));
      return index < 0 ? SLOWEST_FIRST.length : index;
    };
    return [...files].sort((left, right) => rank(left.moduleId) - rank(right.moduleId));
  }
}

/**
 * #1005 — the ONLY config that can see `tests/simulation/long-horizon/**`.
 *
 * The default `vite.config.ts` excludes that directory unconditionally, so the
 * long-horizon campaign suite is invisible to `yarn test`, `test:fast`,
 * `test:slow`, `verify:push`, the pre-push hooks and CI — by construction, not
 * by a list somebody has to remember to update. This config re-opens it and is
 * used by `scripts/run-ai-long-horizon.sh` (`yarn test:ai-long`) and nothing
 * else. `tests/scripts/ai-long-horizon-isolation.test.ts` guards both halves.
 */
export default defineConfig(configEnv => {
  const base = (baseConfigFactory as (env: typeof configEnv) => ViteUserConfig)(configEnv);
  return {
    ...base,
    test: {
      ...base.test,
      include: ['simulation/long-horizon/**/*.test.ts'],
      exclude: ['e2e/**'],
      sequence: { ...base.test?.sequence, sequencer: SlowestFirstSequencer },
    },
  };
});
