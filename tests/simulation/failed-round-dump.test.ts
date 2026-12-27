import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { because } from '@/engine/ai/ai-decision-why';
import { createNewGame } from '@/engine/setup/game-state';
import { keepFailedRound, type RoundInPlay } from './failed-round-dump';
import { runAICampaign } from './ai-playability-fixture';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'failed-round-')); });
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const inPlay = (): RoundInPlay => {
  const before = createNewGame({ civType: 'rome', mapSize: 'small', opponentCount: 1, gameTitle: 'dump', seed: 'dump-2310' });
  return {
    round: 7, before, after: { ...before, turn: before.turn + 1 },
    traces: [{ actorId: 'ai-1', turn: 7, decision: 'plan', selectedId: 'a', candidates: [], why: because({ 'the site': 3 }) }],
  };
};

describe('the round a campaign fails in (#2310)', () => {
  it('is kept with both states and the reasons when asked for, and the error names the file', () => {
    const round = inPlay();
    const cause = new Error('lh/one: a unit without an owner');

    const error = keepFailedRound('lh/one', cause, round, { wanted: true, dir }) as Error;

    const file = join(dir, 'lh_one-round-7.json');
    expect(error.message).toBe(`lh/one: a unit without an owner\nThe round is kept in ${file}`);
    expect(error.cause).toBe(cause);
    const kept = JSON.parse(readFileSync(file, 'utf8')) as RoundInPlay & { error: string };
    expect(kept).toEqual(JSON.parse(JSON.stringify({ seed: 'lh/one', error: cause.message, ...round })));
  });

  it('writes nothing unless asked, and nothing for a failure before the first round', () => {
    const cause = new Error('broken');
    expect(keepFailedRound('one', cause, inPlay(), { wanted: false, dir })).toBe(cause);
    expect(keepFailedRound('one', cause, null, { wanted: true, dir })).toBe(cause);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('is what a campaign hands over when its round breaks', () => {
    vi.stubEnv('CONQUESTORIA_DUMP_FAILED_ROUND', '1');
    let rounds = 0;
    const campaign = () => runAICampaign({
      seed: 'dump-campaign', turns: 3, challenge: 'standard', humanCount: 1, aiCount: 1, mapSize: 'small', failedRoundsDir: dir,
      personalitySet: ['aggressive'],
      observe: () => { rounds += 1; if (rounds === 2) throw new Error('the observer saw enough'); },
    });
    expect(campaign).toThrow(/the observer saw enough\nThe round is kept in .*dump-campaign-round-2\.json/);
    const kept = JSON.parse(readFileSync(join(dir, 'dump-campaign-round-2.json'), 'utf8')) as RoundInPlay;
    expect(kept.after?.turn).toBe(kept.before.turn + 1);
    expect(kept.traces.length).toBeGreaterThan(0);
  });
});
