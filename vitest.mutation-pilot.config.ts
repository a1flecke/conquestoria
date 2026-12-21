import { defineConfig, type ViteUserConfig } from 'vitest/config';
import baseConfigFactory from './vite.config';

/**
 * #1987 — Vitest config scoped strictly to the mirrored unit tests of the six
 * StrykerJS mutation-pilot modules so initial dry runs complete in seconds
 * without pulling in heavy campaign/simulation suites.
 */
export default defineConfig(configEnv => {
  const base = (baseConfigFactory as (env: typeof configEnv) => ViteUserConfig)(configEnv);
  return {
    ...base,
    test: {
      ...base.test,
      include: [
        'storage/save-migration*.test.ts',
        'systems/city-interaction.test.ts',
        'systems/city-production-materials.test.ts',
        'systems/city-system.test.ts',
        'systems/faction-happiness.test.ts',
        'systems/faction-modules.test.ts',
        'systems/faction-system.test.ts',
        'systems/hex-utils.test.ts',
        'systems/unit-movement*.test.ts',
      ],
      exclude: ['e2e/**'],
    },
  };
});
