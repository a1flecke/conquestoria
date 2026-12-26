// Shared by the Lyria music pipeline tests: a mock Google server on 127.0.0.1 and a synthetic song, so nothing external
// is called and audio is written only to a temp folder.
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export const REPO = resolve(__dirname, '../..');
const PIPELINE = join(REPO, 'scripts/music-lyria/pipeline.py');
/** False where ffmpeg or python3 with numpy and Pillow is unavailable; the suites skip there. */
export const haveDeps =
  spawnSync('python3', ['-I', '-c', 'import PIL, numpy'], { encoding: 'utf8' }).status === 0 &&
  spawnSync('ffmpeg', ['-version']).status === 0;

export interface Reply { status: number; body: unknown; headers?: Record<string, string> }
interface Call { backend: 'vertex' | 'aistudio'; payload: { model: string; input: string } }
interface Take {
  take: number; backend: string; seconds: number; lufs: number; true_peak_db: number;
  seam_similarity?: number; failover_reason?: string; files: string[]; error?: string;
}
export interface Output {
  ok: boolean; error?: string; takes?: Take[]; failures?: string[]; file?: string; loop_end?: number;
  prompt?: string; true_peak_db?: number;
}

const SERVERS: Server[] = [];
let songWav = '';

export const NOT_FOUND: Reply = { status: 404, body: { error: { code: 404, message: 'model not found' } } };
export const audioReply = (): Reply => ({
  status: 200,
  body: { steps: [{ type: 'model_output', content: [{ type: 'audio', mime_type: 'audio/wav', data: songWav }] }] },
});

/** Builds the song every `audioReply` serves and returns it as base64 WAV. Call from `beforeAll`. */
export function makeSong(): string {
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
  return songWav;
}

export function closeMockServers(): void {
  for (const server of SERVERS.splice(0)) server.close();
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

export async function setup(reply: (call: Call, index: number) => Reply) {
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
