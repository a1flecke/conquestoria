import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { REPO, audioReply, closeMockServers, haveDeps, makeSong, setup } from '../helpers/music-lyria-harness';
import { simTimeout } from '../helpers/sim-timeout';

// Music pipeline (scripts/music-lyria/): stingers, failover, the dry run and the wrapper script.

const WRAPPER = join(REPO, 'scripts/music-lyria.sh');
beforeAll(() => {
  if (haveDeps) makeSong();
});
afterEach(closeMockServers);

describe.skipIf(!haveDeps)('Lyria music pipeline: short cues, failover and the wrapper', { timeout: simTimeout(8000) }, () => {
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
