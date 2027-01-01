import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { buildGeographicReview, buildMovementFixture, reviewTerrainMovement } from './helpers/terrain-motion-perf';
import {
  classifyAnswer, promptVersion, readReviewRecords, scoreRecognition, visibleCrossingEdge, writeReviewPage,
  type KeyEntry, type Point, type Question,
} from './helpers/terrain-recognition';

// Capture with CONQUESTORIA_PERF_DIAGNOSTICS=1, the two production URLs,
// and a fresh CONQUESTORIA_TERRAIN_RECOGNITION_OUTPUT directory. Give a
// reviewer only blind/. To score, set CONQUESTORIA_TERRAIN_RECOGNITION_RESPONSES
// to a JSON file with { model, promptVersion, answers: { [id]: "yes" | "no" | "uncertain" } }.
const directory = process.env.CONQUESTORIA_TERRAIN_RECOGNITION_OUTPUT;
const responses = process.env.CONQUESTORIA_TERRAIN_RECOGNITION_RESPONSES;
const builds = [
  { build: 'baseline', sha: process.env.CONQUESTORIA_TERRAIN_BASELINE_SHA ?? 'e1acbff277f9764f01d0ab202db5525c18916b96',
    url: process.env.CONQUESTORIA_TERRAIN_COMPARE_URL },
  { build: 'pilot', sha: process.env.CONQUESTORIA_TERRAIN_PILOT_SHA ?? 'e378c1178a751f3d5b2b0ff9d3a632337e48201e',
    url: process.env.CONQUESTORIA_PERF_BASE_URL },
] as const;
const devices = [
  { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, hasTouch: false },
  { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, hasTouch: true },
] as const;
const motions = ['no-preference', 'reduce'] as const;
const views = [
  ...devices.map(device => ({ device, zoom: 'normal' })),
  { device: devices[0], zoom: 'close' },
] as const;
const fixtures = [
  { name: 'road-crossing', fixture: () => buildMovementFixture('crossing'), crossing: true },
  { name: 'held-out-road-crossing', fixture: () => buildMovementFixture('crossing', false, false, undefined, 'terrain-recognition-holdout'), crossing: true },
  { name: 'geographic-gap', fixture: () => buildGeographicReview({ script: 'new-world', size: 'large', situation: 'move' }), crossing: false },
  { name: 'coastal-resources', fixture: () => buildMovementFixture('new-world-shore', true, false, { inspect: true }), crossing: null },
] as const;

function writeJson(path: string, value: unknown) {
  writeFileSync(path, JSON.stringify(value, null, 2));
}

test('recognition scorer detects incorrect, uncertain and missing answers', () => {
  expect(classifyAnswer('yes', 'yes')).toBe('correct');
  expect(classifyAnswer('no', 'yes')).toBe('wrong');
  expect(classifyAnswer('uncertain', 'yes')).toBe('uncertain');
  expect(classifyAnswer(undefined, 'yes')).toBe('missing');
  expect(() => classifyAnswer('maybe', 'yes')).toThrow('Invalid recognition answer');
  const key: KeyEntry[] = [
    { id: 'crossing', task: 'crossing', fixture: 'road', build: 'pilot', sha: 'test',
      motion: 'reduce', viewport: '390x844', zoom: 'normal', expected: 'yes' },
    { id: 'gap', task: 'crossing', fixture: 'gap', build: 'pilot', sha: 'test',
      motion: 'reduce', viewport: '390x844', zoom: 'normal', expected: 'no' },
  ];
  expect(scoreRecognition(key, { model: 'control', promptVersion, answers: { crossing: 'no', gap: 'no' } }).counts)
    .toEqual({ 'pilot / crossing / 390x844 / normal / reduce': { correct: 1, wrong: 1, uncertain: 0, missing: 0 } });
  expect(() => scoreRecognition(key, { model: 'control', promptVersion, answers: { unmatched: 'yes' } }))
    .toThrow('unknown question ID');
});

test('score completed terrain recognition packet', () => {
  test.skip(!directory || !responses, 'Supply a recognition directory and reviewer responses');
  const path = directory!;
  const keys = readReviewRecords<KeyEntry>(path, readdirSync(path).filter(file => file.startsWith('key-')));
  expect(keys.length, 'Review packet has at least one question').toBeGreaterThan(0);
  const result = scoreRecognition(keys, JSON.parse(readFileSync(responses!, 'utf8')));
  writeJson(join(path, 'scores.json'), result);
  console.log(JSON.stringify(result.counts, null, 2));
});

for (const [sceneIndex, scene] of fixtures.entries()) {
  for (const [viewIndex, { device, zoom }] of views.entries()) {
    if (zoom === 'close' && scene.crossing !== true) continue;
    for (const [motionIndex, motion] of motions.entries()) {
      const viewport = `${device.viewport.width}x${device.viewport.height}`;
      const pairId = `${scene.name}-${viewport}-${zoom}-${motion}`;
      test(`capture ${pairId}`, async ({ browser }) => {
        test.skip(!!responses || !directory || !builds.every(build => build.url), 'Supply both builds and a fresh recognition output');
        test.setTimeout(120_000);
        const path = directory!;
        const blind = join(path, 'blind');
        const frames = join(path, 'frames');
        mkdirSync(blind, { recursive: true });
        mkdirSync(frames, { recursive: true });
        const fixture = await scene.fixture();
        const questions: Question[] = [];
        const answers: KeyEntry[] = [];
        const order = (sceneIndex + viewIndex + motionIndex) % 2 === 0 ? builds : [...builds].reverse();
        const coastal = scene.crossing === null;
        for (const { build, sha, url } of order) {
          const imageId = randomUUID();
          const image = `${imageId}.png`;
          const page = await browser.newPage({ ...device, reducedMotion: motion, serviceWorkers: 'block' });
          let edge: Awaited<ReturnType<typeof visibleCrossingEdge>> | undefined;
          try {
            await reviewTerrainMovement(page, url!, coastal ? 3 : 1, {
              directory: frames, name: imageId, close: zoom === 'close', closeSteps: 4, wonder: false,
              reviewRange: coastal ? undefined : async current => {
                edge = await visibleCrossingEdge(current, fixture.start, fixture.targets[0]!);
              },
              movementReferences: coastal ? [fixture.start, { q: 51, r: 47 }] : undefined,
            }, coastal ? 'fish-school' : 'crossing',
            coastal ? { expected: build === 'pilot' && motion === 'no-preference' } : undefined,
            undefined, { fixture, inspectCoast: coastal });
          } finally {
            await page.close();
          }
          copyFileSync(join(frames, `${imageId}-${coastal ? 'during' : 'range'}.png`), join(blind, image));
          const add = (task: string, expected: KeyEntry['expected'], markers: readonly Point[], prompt: string) => {
            const id = randomUUID();
            questions.push({ id, image, prompt, markers });
            answers.push({ id, task, build, sha, fixture: scene.name, viewport, zoom, motion, expected, edgeContrast: edge?.contrast });
          };
          if (coastal) {
            const points = JSON.parse(readFileSync(join(frames, `${imageId}-references.json`), 'utf8')) as Point[];
            expect(points).toHaveLength(2);
            for (const { x, y } of points) {
              expect(x).toBeGreaterThan(0.025);
              expect(x).toBeLessThan(0.975);
              expect(y).toBeGreaterThan(0.025);
              expect(y).toBeLessThan(0.975);
            }
            const prompt = 'From the visible map, does the indicated hex contain a gameplay resource?';
            add('resource-absent', 'no', [points[0]!], prompt);
            add('resource-present', 'yes', [points[1]!], prompt);
          } else {
            add('crossing', scene.crossing ? 'yes' : 'no', edge!.markers,
              'Is there a connected river crossing along the hex edge between the two reference circles?');
          }
        }
        writeJson(join(path, `key-${pairId}.json`), answers);
        writeJson(join(path, `questions-${pairId}.json`), questions.sort((a, b) => a.id.localeCompare(b.id)));
      });
    }
  }
}

test.afterAll(() => {
  if (!directory || responses) return;
  const blind = join(directory, 'blind');
  mkdirSync(blind, { recursive: true });
  const questions = readReviewRecords<Question>(directory, readdirSync(directory).filter(file => file.startsWith('questions-')))
    .sort((a, b) => a.id.localeCompare(b.id));
  writeJson(join(blind, 'questions.json'), { promptVersion, questions });
  writeReviewPage(blind, questions);
});
