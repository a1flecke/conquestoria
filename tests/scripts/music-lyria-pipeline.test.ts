import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { simTimeout } from '../helpers/sim-timeout';

// Music pipeline (scripts/music-lyria/) against a mock Google server on 127.0.0.1: no external calls, and audio only in
// a temp folder. Skipped where ffmpeg or python3 with numpy and Pillow is unavailable.

const REPO = resolve(__dirname, '../..');
const PIPELINE = join(REPO, 'scripts/music-lyria/pipeline.py');
const WRAPPER = join(REPO, 'scripts/music-lyria.sh');
const haveDeps =
  spawnSync('python3', ['-I', '-c', 'import PIL, numpy'], { encoding: 'utf8' }).status === 0 &&
  spawnSync('ffmpeg', ['-version']).status === 0;

interface Reply { status: number; body: unknown; headers?: Record<string, string> }
interface Call { backend: 'vertex' | 'aistudio'; payload: { model: string; input: string } }
interface Take {
  take: number; backend: string; seconds: number; lufs: number; true_peak_db: number;
  seam_similarity?: number; failover_reason?: string; files: string[]; error?: string;
}
interface Output {
  ok: boolean; error?: string; takes?: Take[]; failures?: string[]; file?: string; loop_end?: number;
  prompt?: string; true_peak_db?: number;
}

const SERVERS: Server[] = [];
let songWav = '';

const NOT_FOUND: Reply = { status: 404, body: { error: { code: 404, message: 'model not found' } } };
const audioReply = (): Reply => ({
  status: 200,
  body: { steps: [{ type: 'model_output', content: [{ type: 'audio', mime_type: 'audio/wav', data: songWav }] }] },
});

beforeAll(() => {
  if (!haveDeps) return;
  // 104 s with a 32 s phrase: 64 different half-second chords that repeat. The right loop length is a multiple of 32 s.
  const made = spawnSync('python3', ['-I', '-c', `
import base64, io, wave, numpy as np
rate, rng = 44100, np.random.default_rng(7)
t = np.arange(rate // 2) / rate
notes = [sum(np.sin(2 * np.pi * f * t) for f in rng.uniform(80, 2500, 4)) * np.exp(-4 * t) for _ in range(64)]
song = np.concatenate([notes[i % 64] for i in range(208)]) * 0.2
out = io.BytesIO()
with wave.open(out, 'wb') as w:
    w.setnchannels(1); w.setsampwidth(2); w.setframerate(rate)
    w.writeframes((np.clip(song, -1, 1) * 32767).astype('<i2').tobytes())
print(base64.b64encode(out.getvalue()).decode())
`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  songWav = made.stdout.trim();
});

afterEach(() => {
  for (const server of SERVERS.splice(0)) server.close();
});

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

async function setup(reply: (call: Call, index: number) => Reply) {
  const calls: Call[] = [];
  const server = createServer((request, response) => {
    void readBody(request).then((text) => {
      const call: Call = { backend: request.url?.startsWith('/vertex') ? 'vertex' : 'aistudio', payload: JSON.parse(text) as Call['payload'] };
      calls.push(call);
      const { status, body, headers } = reply(call, calls.length - 1);
      response.writeHead(status, { 'Content-Type': 'application/json', ...headers });
      response.end(JSON.stringify(body));
    });
  });
  SERVERS.push(server);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const originals = mkdtempSync(join(tmpdir(), 'music-lyria-'));
  const env = {
    ...process.env, VERTEX_API_BASE_URL: `${base}/vertex`, GEMINI_API_BASE_URL: `${base}/studio`,
    VERTEX_ACCESS_TOKEN: 'test-token', GEMINI_API_KEY: 'test-key', MUSIC_BACKEND: '', MUSIC_ORIGINALS_DIR: originals,
  };
  const run = (...args: string[]) => new Promise<{ code: number | null; out: Output }>((done, fail) => {
    const child = spawn('python3', ['-I', PIPELINE, ...args, '--json'], { env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on('error', fail);
    child.on('close', (code) => {
      try { done({ code, out: JSON.parse(stdout) as Output }); } catch { fail(new Error(`no JSON output: ${stderr}`)); }
    });
  });
  return { calls, originals, run };
}

describe.skipIf(!haveDeps)('Lyria music pipeline', { timeout: simTimeout(8000) }, () => {
  it('tries Vertex first, falls back for a song, loops it on the phrase and approves that same cut', async () => {
    const { calls, originals, run } = await setup((call) => (call.backend === 'vertex' ? NOT_FOUND : audioReply()));
    const { code, out } = await run('produce', 'era6_war', '--takes', '1');
    expect(code).toBe(0);
    expect(calls.map((call) => `${call.backend} ${call.payload.model}`)).toEqual(['vertex lyria-4', 'aistudio lyria-4']);
    const take = out.takes?.[0];
    expect(take?.failover_reason).toContain('404');
    expect(take?.seconds).toBeCloseTo(96, 1);
    expect(take?.files.map((file) => existsSync(file))).toEqual([true, true]);
    const approved = await run('approve', 'era6_war', '1');
    expect(approved.code).toBe(0);
    expect(approved.out.loop_end).toBe(take?.seconds);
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
ogg = raw.with_suffix('.ogg')
measured = audio.encode(audio.render_loop(samples, loop.start, loop.end, loop.crossfade_s), ogg, -15)
weak = audio.Loop(0, 1, audio.WEAK_SEAM - 0.01)
assert loop.crossfade_s < weak.crossfade_s < audio.MATCH_WINDOW_S
print(json.dumps({'length': (loop.end - loop.start) / audio.RATE, 'similarity': loop.similarity, **measured}))
`], { input: songWav, encoding: 'utf8' });
    expect(result.stderr).toBe('');
    const loop = JSON.parse(result.stdout) as { length: number; similarity: number; lufs: number; true_peak_db: number };
    expect(loop.length).toBeCloseTo(96, 2); // the longest repeat that fits, not the first (64 s)
    expect(loop.similarity).toBeGreaterThan(0.95);
    expect(loop.lufs).toBeLessThanOrEqual(-14.5);
    expect(loop.true_peak_db).toBeLessThanOrEqual(-1);
  });

  it('serves a stinger from Vertex alone, numbers takes without replacing any, and approves the reviewed one', async () => {
    const { calls, originals, run } = await setup(() => audioReply());
    const first = await run('produce', 'era6_advance', '--takes', '2');
    expect(first.code).toBe(0);
    expect(first.out.takes?.map((take) => take.take).sort()).toEqual([1, 2]);
    expect(first.out.takes?.[0]).toMatchObject({ backend: 'vertex', seconds: 5 });
    const again = await run('regenerate', 'era6_advance', '--note', 'brighter brass');
    expect(again.out.takes?.[0]?.take).toBe(3);
    expect(calls.at(-1)?.payload.input).toContain('brighter brass');
    expect(calls.every((call) => call.backend === 'vertex' && call.payload.model === 'lyria-3-clip-preview')).toBe(true);

    const approved = await run('approve', 'era6_advance', '2');
    expect(approved.code).toBe(0);
    expect(approved.out.loop_end).toBe(5);
    expect(approved.out.true_peak_db).toBeLessThanOrEqual(-1);
    const folder = join(originals, 'era6_advance/approved');
    expect(readdirSync(folder).sort()).toEqual(['era6_advance.ogg', 'provenance.json']);
    expect(JSON.parse(readFileSync(join(folder, 'provenance.json'), 'utf8'))).toMatchObject({
      take: 2, ai_generated: true, backend: 'vertex', model: 'lyria-3-clip-preview',
    });
    expect((await run('approve', 'era6_advance', '9')).code).toBe(2);
  });

  it('fails over on exhausted Vertex quota, but not when Google blocks the prompt', async () => {
    const quota = await setup((call) => (call.backend === 'vertex'
      ? { status: 429, body: { error: { status: 'RESOURCE_EXHAUSTED', message: 'quota' } } } : audioReply()));
    const recovered = await quota.run('produce', 'era6_advance', '--takes', '1');
    expect(recovered.out.takes?.[0]).toMatchObject({ backend: 'aistudio' });
    expect(recovered.out.takes?.[0]?.failover_reason).toContain('429');

    const blocked = await setup(() => ({ status: 400, body: { error: { code: 'prohibited_content', message: 'blocked' } } }));
    const refused = await blocked.run('produce', 'era6_advance', '--takes', '1');
    expect(refused.code).toBe(1);
    expect(refused.out.error).toContain('prohibited_content');
    expect(blocked.calls).toHaveLength(1);
  });

  it('waits out a rate limit on the last backend and reports missing credentials as exit 3', async () => {
    const limited = await setup((_call, index) => (index === 0
      ? { status: 429, body: {}, headers: { 'Retry-After': '0' } } : audioReply()));
    const waited = await limited.run('produce', 'era6_advance', '--takes', '1', '--backend', 'vertex');
    expect(waited.code).toBe(0);
    expect(limited.calls).toHaveLength(2);

    const denied = await setup(() => ({ status: 403, body: { error: { message: 'denied' } } }));
    expect((await denied.run('produce', 'era6_advance', '--takes', '1')).code).toBe(3);
  });

  it('sends nothing on a dry run and refuses to keep audio inside a checkout', async () => {
    const { calls, run } = await setup(() => audioReply());
    const dry = await run('produce', 'era6_war', '--dry-run');
    expect(dry.code).toBe(0);
    expect(dry.out.prompt).toMatch(/worst hour of a battle[\s\S]*never a groove[\s\S]*96 BPM/);
    const inside = await run('produce', 'era6_war', '--originals', join(REPO, 'public/audio'));
    expect(inside.code).toBe(2);
    expect(inside.out.error).toContain('outside the repository');
    expect((await run('produce', 'no_such_cue')).code).toBe(2);
    expect((await run('produce', 'era6_war', '--takes', '9')).code).toBe(2);
    expect(calls).toHaveLength(0);
  });

  it('accepts only known subcommands and has only valid cue files', async () => {
    expect(spawnSync(WRAPPER, ['rm']).status).toBe(2);
    expect(spawnSync(WRAPPER, []).status).toBe(2);
    const { run } = await setup(() => audioReply());
    expect((await run('status')).code).toBe(0); // loads and validates every cue
  });
});
