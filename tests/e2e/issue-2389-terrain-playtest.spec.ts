import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import {
  buildGeographicReview, buildMeadowReview, buildMovementFixture, buildWoodlandReview,
  buildWorksReview, buildWrappedMovementReview, reviewTerrainMovement, reviewWorkedPlaytest,
  type MovementFixture, type MovementReview,
} from './helpers/terrain-motion-perf';

// Supply the two production origins with CONQUESTORIA_TERRAIN_COMPARE_URL and CONQUESTORIA_PERF_BASE_URL.
// Use CONQUESTORIA_PERF_DIAGNOSTICS=1 and a fresh CONQUESTORIA_TERRAIN_PLAYTEST_OUTPUT directory per run.
// CONQUESTORIA_TERRAIN_PLAYTEST_CAPTURE=1 writes an opaque-ID visual packet instead of timing evidence.
const builds = [
  {
    variant: 'baseline', url: process.env.CONQUESTORIA_TERRAIN_COMPARE_URL,
    sha: process.env.CONQUESTORIA_TERRAIN_BASELINE_SHA ?? 'e1acbff277f9764f01d0ab202db5525c18916b96',
  },
  {
    variant: 'pilot', url: process.env.CONQUESTORIA_PERF_BASE_URL,
    sha: process.env.CONQUESTORIA_TERRAIN_PILOT_SHA ?? 'e378c1178a751f3d5b2b0ff9d3a632337e48201e',
  },
] as const;
const output = process.env.CONQUESTORIA_TERRAIN_PLAYTEST_OUTPUT;
const captureFrames = process.env.CONQUESTORIA_TERRAIN_PLAYTEST_CAPTURE === '1';

type FixtureFactory = (portrait: boolean) => MovementFixture | Promise<MovementFixture>;
type Scene = { name: string; prompt: string; fixture: FixtureFactory } & (
  | { kind: 'works' }
  | { kind: MovementReview; steps: 1 | 2 | 3; remembered?: boolean }
);

const scenes: readonly Scene[] = [
  { name: 'procedural-road-crossing', kind: 'crossing', steps: 1, fixture: () => buildMovementFixture('crossing'),
    prompt: 'Where does the road cross water? Does the landmark read at this scale?' },
  { name: 'geographic-river-gap', kind: 'crossing', steps: 1,
    fixture: () => buildGeographicReview({ script: 'new-world', size: 'large', situation: 'move' }),
    prompt: 'Is there a connected water barrier across the indicated step?' },
  { name: 'meadow-scout', kind: 'meadow', steps: 1, fixture: () => buildMeadowReview(),
    prompt: 'Which tile did the scout approach? Is any scenery easy to confuse with a road or improvement?' },
  { name: 'shallow-exploration', kind: 'fish-school', steps: 3,
    fixture: () => buildMovementFixture('new-world-shore', true, false, { inspect: true }),
    prompt: 'Locate the galley and the shallow edge. Which details appear actionable?' },
  { name: 'woodland-first-discovery', kind: 'woodland', steps: 3,
    fixture: portrait => buildWoodlandReview(false, portrait),
    prompt: 'Locate the clearing beside the route. Which map details could be mistaken for units or resources?' },
  { name: 'woodland-remembered', kind: 'woodland', steps: 3, remembered: true,
    fixture: portrait => buildWoodlandReview(true, portrait),
    prompt: 'Can you locate the same clearing when the route is repeated? What looks different along the route?' },
  { name: 'worked-valley', kind: 'works', fixture: () => buildWorksReview('completed', true),
    prompt: 'Locate the road, mill and farm. Do any decorative strokes resemble another route?' },
  { name: 'wrapped-seam', kind: 'crossing', steps: 1, fixture: () => buildWrappedMovementReview(),
    prompt: 'Use the first frame as a reference. Can you still place the same terrain after the unit crosses the map seam?' },
];

const devices = [
  { name: 'desktop', viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, hasTouch: false },
  { name: 'phone', viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, hasTouch: true },
] as const;
const motionModes = ['no-preference', 'reduce'] as const;
type Capture = { directory: string; name: string; close: boolean; wonder: boolean };
type MovementEvidence = Awaited<ReturnType<typeof reviewTerrainMovement>>;
type WorksEvidence = Awaited<ReturnType<typeof reviewWorkedPlaytest>>;
type Evidence = MovementEvidence | WorksEvidence;
type VisualMovementEvidence = Omit<MovementEvidence,
  'inputToArrivalMs' | 'p95PaintMs' | 'p95FrameGapMs' | 'paintOffsetsMs'>;
type BuildResult = {
  variant: string;
  sha: string;
  id: string;
  evidence?: Evidence | VisualMovementEvidence;
  error?: string;
};
type Pair = {
  scene: string;
  viewport: { width: number; height: number };
  deviceScaleFactor: number;
  motion: string;
  fixtureHash: string;
  builds: BuildResult[];
};

async function play(
  page: Page, url: string, scene: Scene, fixture: MovementFixture,
  pilotMotion: boolean, capture?: Capture,
): Promise<Evidence> {
  if (scene.kind === 'works') return reviewWorkedPlaytest(page, url, fixture, capture);
  return reviewTerrainMovement(page, url, scene.steps, capture, scene.kind,
    scene.kind === 'fish-school' ? { expected: pilotMotion } : undefined,
    scene.kind === 'woodland' ? {
      expected: pilotMotion && !scene.remembered,
      inspect: !scene.remembered,
      reopen: !scene.remembered,
    } : undefined,
    { fixture, inspectCoast: scene.kind === 'fish-school' });
}

function writeSummary(directory: string) {
  const pairs: Pair[] = readdirSync(directory).filter(file => file.startsWith('pair-') && file.endsWith('.json'))
    .sort().map(file => JSON.parse(readFileSync(join(directory, file), 'utf8')) as Pair);
  const successful = pairs.filter(pair => pair.builds.length === 2 && pair.builds.every(build => build.evidence && !build.error));
  const rows = [
    '# Terrain playtest',
    '',
    `Completed pairs with passing assertions: ${successful.length}/${pairs.length}.`,
    '',
    captureFrames ? 'Visual run. Screenshot readback is excluded from timing evidence.' : 'Timing run. No screenshot readback.',
    '',
    '| Scene | Viewport | Motion | Builds verified | Idle paints / callbacks by variant |',
    '| --- | --- | --- | ---: | --- |',
    ...pairs.map(pair => {
      const verified = pair.builds.filter(build => build.evidence && !build.error);
      const idle = verified.map(build => `${build.variant} ${build.evidence!.idlePaints}/${build.evidence!.idleRaf}`).join(', ');
      return `| ${pair.scene} | ${pair.viewport.width}×${pair.viewport.height} | ${pair.motion} | ${verified.length}/2 | ${idle} |`;
    }),
    '',
    'See per-pair JSON for SHA, build order, fixture digest, coordinates, timing and errors.',
    'The worked-valley scene permits the existing ambient wonder paints while motion is allowed.',
    'Human recognition, enjoyment and second-start preference are pending. Physical-device performance belongs to #2393.',
  ];
  writeFileSync(join(directory, 'summary.md'), `${rows.join('\n')}\n`);
}

test.afterAll(() => {
  if (output && existsSync(output)) writeSummary(output);
});

for (const [sceneIndex, scene] of scenes.entries()) {
  for (const [deviceIndex, device] of devices.entries()) {
    for (const [motionIndex, motion] of motionModes.entries()) {
      test(`${scene.name} / ${device.name} / ${motion}`, async ({ browser }, testInfo) => {
        test.skip(!builds.every(build => build.url), 'Supply both production bundle URLs');
        test.setTimeout(120_000);
        const fixture = await scene.fixture(device.hasTouch);
        const directory = output ?? testInfo.outputPath();
        const blind = join(directory, 'blind');
        mkdirSync(captureFrames ? blind : directory, { recursive: true });
        const order = (sceneIndex + deviceIndex + motionIndex) % 2 === 0 ? builds : [...builds].reverse();
        const pair: Pair = {
          scene: scene.name, viewport: device.viewport, deviceScaleFactor: device.deviceScaleFactor, motion,
          fixtureHash: createHash('sha256').update(fixture.save).digest('hex'), builds: [],
        };
        const key = `pair-${scene.name}-${device.name}-${motion}`;
        try {
          for (const build of order) {
            const id = randomUUID();
            const record: BuildResult = { variant: build.variant, sha: build.sha, id };
            pair.builds.push(record);
            const page = await browser.newPage({
              viewport: device.viewport, deviceScaleFactor: device.deviceScaleFactor,
              hasTouch: device.hasTouch, reducedMotion: motion, serviceWorkers: 'block',
            });
            try {
              if (captureFrames) writeFileSync(join(blind, `${id}.txt`), `${scene.prompt}\n`);
              const evidence = await play(page, build.url!, scene, fixture, build.variant === 'pilot' && motion === 'no-preference',
                captureFrames ? { directory: blind, name: id, close: false, wonder: false } : undefined);
              const { idlePaints, idleRaf, idleAmbient } = evidence;
              record.evidence = evidence;
              if (captureFrames && 'target' in evidence) {
                const { start, target, steps, paints, raf } = evidence;
                record.evidence = { start, target, steps, paints, raf, idlePaints, idleRaf, idleAmbient };
              }
              if (scene.kind !== 'works' && 'target' in evidence) expect(evidence.target).toEqual(fixture.targets[scene.steps - 1]);
              const expectedAmbient = scene.kind === 'works' && motion === 'no-preference' ? idleAmbient : 0;
              expect([idlePaints, idleRaf], 'Only the existing ambient wonder can request settled frames')
                .toEqual([expectedAmbient, expectedAmbient]);
            } catch (error) {
              record.error = error instanceof Error ? error.message : String(error);
            } finally {
              await page.close();
            }
          }
        } finally {
          const report = JSON.stringify(pair, null, 2);
          writeFileSync(join(directory, `${key}.json`), report);
          await testInfo.attach('paired-playtest', { body: report, contentType: 'application/json' });
          if (!output) writeSummary(directory);
        }
        expect(pair.builds.flatMap(build => build.error ? [`${build.variant}: ${build.error}`] : [])).toEqual([]);
      });
    }
  }
}
