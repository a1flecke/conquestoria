// #1987: StrykerJS mutation testing pilot configuration (explicit/weekly run only).
export default {
  packageManager: 'yarn',
  plugins: ['@stryker-mutator/vitest-runner'],
  testRunner: 'vitest',
  // Under Yarn PnP, Stryker's default sandbox copy cannot resolve `.pnp.cjs` outside the worktree.
  // `scripts/run-mutation-pilot.sh` verifies a clean working tree before running `--inPlace` so
  // Stryker's automatic restore leaves zero diff.
  inPlace: true,
  ignorePatterns: [
    '.yarn/**',
    'scripts/**',
    'public/**',
    'dist/**',
    'src-tauri/**',
    '.verification/**',
    '.worktrees/**',
    '.claude/**',
    '.agents/**',
    'docs/**',
  ],
  coverageAnalysis: 'perTest',
  ignoreStatic: true,
  incremental: true,
  incrementalFile: '.verification/stryker-incremental.json',
  mutate: [
    'src/kernel/hex-utils.ts',
    'src/systems/city-interaction.ts',
    'src/domain/units/movement-validation.queries.ts',
    'src/domain/cities/city.turn.ts',
    'src/systems/faction-relief.ts',
    'src/engine/persistence/migrations/pipeline.ts',
  ],
  vitest: {
    configFile: 'vitest.mutation-pilot.config.ts',
    related: false,
  },
  reporters: ['clear-text', 'json'],
  jsonReporter: {
    fileName: '.verification/stryker-report.json',
  },
  concurrency: 2,
  timeoutMS: 30000,
  thresholds: {
    high: 80,
    low: 60,
    break: null,
  },
};
