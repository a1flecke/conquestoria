#!/usr/bin/env tsx
/**
 * #1998: Replay an exported Conquestoria diagnostics bundle and optionally emit a
 * self-contained Vitest regression fixture.
 *
 * Usage:
 *   ./scripts/run-with-mise.sh yarn tsx scripts/replay-diagnostics.ts <bundle.json> [--out <fixture.test.ts>]
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DiagnosticsBundle } from '../src/application/diagnostics-journal';
import { replayIntentWindow } from '../src/application/diagnostics-replay';

export function generateReplayFixtureSource(bundle: DiagnosticsBundle, label: string): string {
  if (!bundle.replayWindow) {
    throw new Error('Diagnostics bundle does not contain a replayWindow');
  }
  const serializedWindow = JSON.stringify(bundle.replayWindow);
  const serializedExpected = bundle.save ? JSON.stringify(bundle.save) : 'null';
  const safeLabel = label.replace(/['\\]/g, '');

  return [
    "import { describe, expect, it } from 'vitest';",
    "import type { GameState } from '@/core/types';",
    "import type { DiagnosticsReplayWindow } from '@/application/intent-journal';",
    "import { replayIntentWindow } from '@/application/diagnostics-replay';",
    "import { assertSimulationEquivalent } from '../helpers/deterministic-state';",
    '',
    `const REPLAY_WINDOW: DiagnosticsReplayWindow = ${serializedWindow};`,
    `const EXPECTED_END_STATE: GameState | null = ${serializedExpected};`,
    '',
    `describe('diagnostics replay: ${safeLabel}', () => {`,
    "  it('replays recorded intents deterministically to the captured end state', () => {",
    '    const result = replayIntentWindow(REPLAY_WINDOW);',
    '    expect(result.steps.length).toBe(REPLAY_WINDOW.intents.length);',
    '    if (EXPECTED_END_STATE) {',
    '      assertSimulationEquivalent(result.finalState, EXPECTED_END_STATE);',
    '    }',
    '  });',
    '});',
    '',
  ].join('\n');
}

function main(argv: readonly string[]): number {
  const bundlePath = argv[0];
  if (!bundlePath) {
    console.error('Usage: replay-diagnostics.ts <bundle.json> [--out <fixture.test.ts>]');
    return 2;
  }
  let outPath: string | null = null;
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === '--out' && argv[i + 1]) {
      outPath = argv[++i] ?? null;
    } else {
      console.error(`Unknown argument: ${argv[i]}`);
      return 2;
    }
  }

  const bundle = JSON.parse(readFileSync(resolve(bundlePath), 'utf8')) as DiagnosticsBundle;
  if (!bundle.replayWindow) {
    console.error('Bundle contains no replayWindow (baseState + intents).');
    return 1;
  }

  const result = replayIntentWindow(bundle.replayWindow as Parameters<typeof replayIntentWindow>[0]);
  console.log(
    `Replayed ${result.appliedCount}/${result.steps.length} intent(s) from turn ${bundle.replayWindow.baseTurn} to turn ${result.finalState.turn}.`,
  );

  if (outPath) {
    const absOut = resolve(outPath);
    mkdirSync(dirname(absOut), { recursive: true });
    writeFileSync(absOut, generateReplayFixtureSource(bundle, basename(bundlePath, '.json')));
    console.log(`Wrote Vitest fixture to ${outPath}`);
  }
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
