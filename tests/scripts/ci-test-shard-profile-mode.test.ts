import { spawnSync } from 'node:child_process';
import { globSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { deserialize, serialize } from 'node:v8';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GameState } from '@/core/types';
import { corpusCases, corpusSnapshots } from '../helpers/state-corpus';
import { simTimeout } from '../helpers/sim-timeout';

const REPO_ROOT = resolve(process.cwd());
const temporaryDirectories: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  while (temporaryDirectories.length > 0) {
    rmSync(temporaryDirectories.pop()!, { recursive: true, force: true });
  }
});

describe('#1075 CI shard profile mode', () => {
  it('skips the shard contract while collecting a timing profile', () => {
    const directory = mkdtempSync(join(tmpdir(), 'conquestoria-ci-shard-profile-'));
    temporaryDirectories.push(directory);
    const reporter = join(directory, 'vitest.json');
    const result = spawnSync('yarn', [
      'vitest', 'run', 'tests/scripts/ci-test-shard-selection.test.ts', '--reporter=json', `--outputFile.json=${reporter}`,
    ], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: { ...process.env, CI_SHARD_PROFILE: '1', VITEST_MAX_WORKERS: '1' },
    });

    expect(result.status, result.stderr).toBe(0);
    const profileResult = JSON.parse(readFileSync(reporter, 'utf8')).testResults[0];
    expect(profileResult.status).toBe('passed');
    expect(profileResult.assertionResults.every((result: { status: string }) => result.status === 'skipped')).toBe(true);
  }, 60_000);

  // Two played rounds take 0.2 s. CI has no saved rounds, so a profile that loaded them would record campaign times CI never sees.
  it('#1976: plays the corpus campaigns although their rounds are saved on disk', () => {
    const cacheRoot = mkdtempSync(join(tmpdir(), 'conquestoria-corpus-cache-'));
    temporaryDirectories.push(cacheRoot);
    const firstRound = () => {
      for (const { state } of corpusSnapshots(corpusCases[0], cacheRoot, [1])) return state;
      throw new Error('the campaign has no rounds');
    };

    vi.stubEnv('CI_SHARD_PROFILE', '');
    const played = firstRound();
    const saved = globSync(join(cacheRoot, '*', '*'));
    expect(saved).toHaveLength(1);
    for (const file of saved) {
      const state = deserialize(readFileSync(file)) as GameState;
      writeFileSync(file, serialize({ ...state, turn: 999 }));
    }
    expect(firstRound().turn, 'an ordinary run loads the saved round').toBe(999);

    vi.stubEnv('CI_SHARD_PROFILE', '1');
    expect(firstRound().turn, 'a profile plays the round').toBe(played.turn);
  }, simTimeout(189));
});
