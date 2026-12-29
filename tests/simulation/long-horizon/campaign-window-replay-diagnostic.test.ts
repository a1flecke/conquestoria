import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CAMPAIGN_WINDOW_CACHE_DIR,
  DEFAULT_CAMPAIGN_WINDOW_SCENARIO_SEED,
  DEFAULT_CAMPAIGN_WINDOWS,
  replayCampaignWindowPack,
  type CampaignWindowReplayMode,
} from '../campaign-window-replay';
import { scenarioBySeed } from './campaign-scenarios';

/**
 * #2445: Explicit local campaign window replay diagnostic (early 46-50, mid 146-150, late 296-300).
 *
 * Opt-in (`CAMPAIGN_WINDOW_REPLAY=1`, invoked by `./scripts/run-ai-window-replay.sh`).
 * Invisible to default CI, `yarn test`, `verify:push`, and the full `yarn test:ai-long` matrix.
 *
 * PARTIAL EVIDENCE ONLY: this diagnostic can never satisfy a full campaign gate or prove that
 * intervening rounds behaved correctly.
 */
const ENABLED = process.env.CAMPAIGN_WINDOW_REPLAY === '1';

function parseMode(raw: string | undefined): CampaignWindowReplayMode {
  if (!raw || raw === 'reproduce-baseline') return 'reproduce-baseline';
  if (raw === 'compare-changed-code') return 'compare-changed-code';
  throw new Error(`CAMPAIGN_WINDOW_MODE must be "reproduce-baseline" or "compare-changed-code", got "${raw}"`);
}

describe.skipIf(!ENABLED)('campaign window replay diagnostic (#2445)', () => {
  it('replays early, middle and late windows with parity, populated late workload, and partial-evidence metadata', () => {
    const seed = process.env.CAMPAIGN_WINDOW_SEED || DEFAULT_CAMPAIGN_WINDOW_SCENARIO_SEED;
    const scenario = scenarioBySeed(seed);
    const mode = parseMode(process.env.CAMPAIGN_WINDOW_MODE);
    const forceCapture = process.env.CAMPAIGN_WINDOW_CAPTURE === '1';
    const generateIfMissing = process.env.CAMPAIGN_WINDOW_GENERATE_IF_MISSING === '1';
    const cacheDir = process.env.CAMPAIGN_WINDOW_DIR || DEFAULT_CAMPAIGN_WINDOW_CACHE_DIR;
    const windowIds = process.env.CAMPAIGN_WINDOW_IDS
      ? process.env.CAMPAIGN_WINDOW_IDS.split(',').map(part => part.trim()).filter(Boolean)
      : undefined;
    const reportPath = resolve(
      process.cwd(),
      process.env.CAMPAIGN_WINDOW_REPORT || `.verification/ai-window-replay/${seed}.json`,
    );

    const report = replayCampaignWindowPack({
      scenario,
      windows: DEFAULT_CAMPAIGN_WINDOWS,
      windowIds,
      cacheDir,
      mode,
      forceCapture,
      generateIfMissing,
    });

    expect(report.evidence.partialEvidence).toBe(true);
    expect(report.evidence.satisfiesFullCampaignGate).toBe(false);
    expect(report.evidence.interveningRoundsVerified).toBe(false);
    expect(report.windows.length).toBeGreaterThan(0);

    if (mode === 'reproduce-baseline') {
      for (const win of report.windows) {
        expect(win.parity.matched, `window ${win.windowId} parity mismatches`).toBe(true);
      }
    }

    const lateWindow = report.windows.find(win => win.windowId === 'late');
    if (lateWindow) {
      const lastRound = lateWindow.rounds.at(-1);
      expect(lastRound, 'late window must complete all configured rounds').toBeDefined();
      expect(lastRound!.unitCount, 'late-game workload must be populated with units').toBeGreaterThan(20);
      expect(lastRound!.cityCount, 'late-game workload must be populated with cities').toBeGreaterThan(8);
    }

    mkdirSync(dirname(reportPath), { recursive: true });
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);

    const windowLines = report.windows.map(win => {
      const last = win.rounds.at(-1);
      const phases = win.timings.phases;
      return `  - ${win.windowId} (rounds ${win.roundRange.start}-${win.roundRange.end}): `
        + `restore=${win.restoreMs}ms majorAI=${phases.majorAIMs}ms world=${phases.worldMs}ms `
        + `other=${phases.otherGameMs}ms checks=${phases.fixtureChecksMs}ms obs=${phases.observerMs}ms `
        + `assert=${win.assertionMs}ms parity=${win.parity.matched ? 'MATCH' : `DIFF(${win.parity.mismatches.length})`} `
        + `units=${last?.unitCount ?? 0} cities=${last?.cityCount ?? 0}`;
    });
    console.log(
      `[PARTIAL EVIDENCE — DOES NOT SATISFY FULL CAMPAIGN GATE]\n`
      + `Campaign window replay (#2445): seed=${seed} mode=${mode} cacheHit=${report.cacheHit} `
      + `generationMs=${report.generationMs}ms restoreMs=${report.totalRestoreMs}ms `
      + `replayMs=${report.totalReplayWallMs}ms assertMs=${report.totalAssertionMs}ms\n`
      + `${windowLines.join('\n')}\n`
      + `Report: ${reportPath}`,
    );
  }, 600_000);
});
