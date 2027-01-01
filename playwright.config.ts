import { defineConfig, devices, type PlaywrightTestConfig } from '@playwright/test';

const port = Number(process.env.CONQUESTORIA_E2E_PORT ?? 5173);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid E2E port');
const baseURL = `http://127.0.0.1:${port}/conquestoria/`;

export function resolvePlaywrightDevCommand(ci = process.env.CI): string {
  const command = ci
    ? 'yarn dev --mode e2e --host 127.0.0.1'
    : './scripts/run-with-mise.sh yarn dev --mode e2e --host 127.0.0.1';
  return `${command} --port ${port} --strictPort`;
}

/**
 * #1466: the default browser job stays Chromium-only (every spec assumes Chromium), but audio work needs
 * evidence from other engines. `CONQUESTORIA_PLAYWRIGHT_CROSS_ENGINE=1` adds the WebKit and Firefox projects
 * for the specs that were written to run on them; never enable it for the whole suite.
 */
export function resolvePlaywrightProjects(
  crossEngine = process.env.CONQUESTORIA_PLAYWRIGHT_CROSS_ENGINE,
): NonNullable<PlaywrightTestConfig['projects']> {
  const projects: NonNullable<PlaywrightTestConfig['projects']> = [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
  ];
  if (crossEngine === '1') {
    projects.push(
      { name: 'webkit', use: { ...devices['Desktop Safari'] } },
      { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
    );
  }
  return projects;
}

export default defineConfig({
  testDir: './tests/e2e',
  workers: process.env.CI ? undefined : 1,
  reporter: [
    ['line'],
    ...(process.env.PLAYWRIGHT_JUNIT_OUTPUT_FILE ? [['junit'] as ['junit']] : []),
    ['html', { outputFolder: 'playwright-report', open: 'never' }],
  ],
  timeout: 30_000,
  expect: {
    timeout: 5_000,
  },
  webServer: {
    command: resolvePlaywrightDevCommand(),
    url: baseURL,
    reuseExistingServer: false,
    timeout: 60_000,
  },
  use: {
    baseURL,
    trace: 'retain-on-failure',
    // #1486: these smoke tests assert live network/renderer behavior, not PWA caching.
    // Trace response-body collection can race worker destruction, seen in Chromium 149's
    // ServiceWorkerDevToolsAgentHost::CreateNetworkFactoryParamsForDevTools.
    // PWA/offline tests must opt in explicitly with serviceWorkers: 'allow'.
    serviceWorkers: 'block',
    // Run the app in its reduced-motion mode by default: the DOM sprites' infinite CSS idle
    // animations and the canvas unit-movement tweens are decorative, add per-frame style/paint
    // work, and on GitHub's GPU-less shared runners every extra frame competes with the
    // campaign mount that already runs close to the test budgets (see CAMPAIGN_READY_TIMEOUT_MS
    // in issue-910-vassalage.spec.ts). Specs that assert motion opt back in with
    // `page.emulateMedia({ reducedMotion: 'no-preference' })` (issue-365-map-presentation.spec.ts).
    // Must be a context option: `reducedMotion` is not a Playwright Test `use` fixture and is
    // silently ignored there.
    contextOptions: { reducedMotion: 'reduce' },
  },
  // #1439: the idle-campaign perf diagnostic is opt-in. It measures instead of
  // asserting, so it must never change the default web-smoke outcome; set
  // CONQUESTORIA_PERF_DIAGNOSTICS=1 to discover it (see package.json
  // test:web-smoke:perf).
  testIgnore: process.env.CONQUESTORIA_PERF_DIAGNOSTICS
    ? []
    : [
        '**/issue-1439-idle-campaign.perf-diagnostic.spec.ts',
        '**/issue-1439-campaign-start.perf-diagnostic.spec.ts',
        '**/issue-2389-terrain-playtest.spec.ts',
        '**/issue-2389-terrain-recognition.spec.ts',
      ],
  projects: resolvePlaywrightProjects(),
});
