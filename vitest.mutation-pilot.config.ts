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
        'tests/storage/save-migration*.test.ts',
        'tests/engine/persistence/save-migrations*.test.ts',
        'tests/systems/city-interaction.test.ts',
        'tests/domain/production/city-materials.commands.test.ts',
        'tests/domain/cities/city.turn.test.ts',
        'tests/systems/faction-happiness.test.ts',
        'tests/systems/faction-modules.test.ts',
        'tests/systems/faction-system.test.ts',
        'tests/kernel/hex-utils.test.ts',
        'tests/systems/unit-movement*.test.ts',
      ],
      exclude: ['e2e/**'],
    },
  };
});
