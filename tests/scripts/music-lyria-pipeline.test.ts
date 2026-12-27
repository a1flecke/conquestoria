import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { NOT_FOUND, REPO, audioReply, closeMockServers, haveDeps, makeSong, setup } from '../helpers/music-lyria-harness';
import { simTimeout } from '../helpers/sim-timeout';

// Music pipeline (scripts/music-lyria/): the cases that loop a full-length take. Each encodes 96 s of audio, which is
// why the short-cue cases are in their own file: together they outgrew the per-file ceiling of the push gate (#2110).

let songWav = '';
beforeAll(() => {
  if (haveDeps) songWav = makeSong();
});
afterEach(closeMockServers);

describe.skipIf(!haveDeps)('Lyria music pipeline', { timeout: simTimeout(8000) }, () => {
  // One full-length take takes most of this file's time, so the two tests that need it share it.
  const produceTake = async () => {
    const { calls, originals, run } = await setup((call) => (call.backend === 'vertex' ? NOT_FOUND : audioReply()));
    return { calls, originals, run, produced: await run('produce', 'era6_war', '--takes', '1') };
  };
  let shared: ReturnType<typeof produceTake> | undefined;
  const producedTake = () => (shared ??= produceTake());

  it('tries Vertex first, falls back for a song and loops it on the phrase', async () => {
    const { calls, produced: { code, out } } = await producedTake();
    expect(code).toBe(0);
    expect(calls.map((call) => `${call.backend} ${call.payload.model}`)).toEqual(['vertex lyria-4', 'aistudio lyria-4']);
    const take = out.takes?.[0];
    expect(take?.failover_reason).toContain('404');
    expect(take?.seconds).toBeCloseTo(96, 1); // the longest repeat that fits, not the first (64 s)
    expect(take?.seam_similarity).toBeGreaterThan(0.95);
    expect(take?.lufs).toBeLessThanOrEqual(-15.5);
    expect(take?.true_peak_db).toBeLessThanOrEqual(-1);
    expect(take?.files.map((file) => existsSync(file))).toEqual([true, true]);
  });

  it('approves the cut that was produced', async () => {
    const { originals, run, produced } = await producedTake();
    const approved = await run('approve', 'era6_war', '1');
    expect(approved.code).toBe(0);
    expect(approved.out.loop_end).toBe(produced.out.takes?.[0]?.seconds);
    expect(existsSync(join(originals, 'era6_war/approved/era6_war.ogg'))).toBe(true);
  });

  it('keeps a paid take it cannot loop, reports it, and refuses to approve it', async () => {
    const { originals, run } = await setup(() => audioReply());
    const { code, out } = await run('produce', 'era6_peace', '--takes', '1'); // needs at least 108 s
    expect(code).toBe(1);
    expect(out.takes?.[0]?.error).toContain('too short');
    expect(existsSync(join(originals, 'era6_peace/takes/era6_peace-v1.wav'))).toBe(true);
    expect((await run('approve', 'era6_peace', '1')).code).toBe(2);
  });

  it('cuts a loop on the repeat of the phrase', () => {
    const result = spawnSync('python3', ['-I', '-c', `
import base64, io, json, sys, tempfile
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(join(REPO, 'scripts/music-lyria'))})
import audio_process as audio
raw = Path(tempfile.mkdtemp()) / 'song.wav'
raw.write_bytes(base64.b64decode(sys.stdin.read()))
samples = audio.decode(raw)
loop = audio.find_loop(samples, 40)
weak = audio.Loop(0, 1, audio.WEAK_SEAM - 0.01)
assert loop.crossfade_s < weak.crossfade_s < audio.MATCH_WINDOW_S
print(json.dumps({'length': (loop.end - loop.start) / audio.RATE, 'similarity': loop.similarity}))
`], { input: songWav, encoding: 'utf8' });
    expect(result.stderr).toBe('');
    const loop = JSON.parse(result.stdout) as { length: number; similarity: number };
    expect(loop.length).toBeCloseTo(96, 2); // the longest repeat that fits, not the first (64 s)
    expect(loop.similarity).toBeGreaterThan(0.95);
  });
});
