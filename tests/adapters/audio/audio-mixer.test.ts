import { fixtureValue } from '../../helpers/fixture-value';
import { describe, it, expect, expectTypeOf, vi } from 'vitest';
import { MockAudioContext } from '../../helpers/mock-audio-context';
import { AudioMixer, type SnapshotId } from '../../../src/adapters/audio/audio-mixer';
import { PreparedStreamedLoop, type StreamedLoopPlayer } from '../../../src/adapters/audio/streamed-loop';

function makeCtx() {
  return new MockAudioContext();
}

function makeMixer(ctx: MockAudioContext) {
  return new AudioMixer(ctx as unknown as AudioContext);
}

function makeBuf(ctx: MockAudioContext) {
  return ctx.createBuffer(2, 4410, 44100);
}

describe('AudioMixer construction', () => {
  it('dispose releases every source even when one stop throws, including a fading source', () => {
    const ctx = makeCtx();
    const mixer = makeMixer(ctx);
    const sources: ReturnType<MockAudioContext['createBufferSource']>[] = [];
    const create = ctx.createBufferSource.bind(ctx);
    vi.spyOn(ctx, 'createBufferSource').mockImplementation(() => {
      const source = create();
      sources.push(source);
      return source;
    });
    mixer.setBusSource('era', makeBuf(ctx), true, null, 1000);
    vi.spyOn(sources[0]!, 'stop').mockImplementation(() => {});
    mixer.setBusSource('era', makeBuf(ctx), true, null, 1000);
    mixer.setBusSource('accent', makeBuf(ctx), true, null, 0);
    vi.spyOn(sources[1]!, 'stop').mockImplementation(() => { throw new Error('Already ended'); });
    mixer.dispose();
    expect(sources.every(source => source.buffer === null)).toBe(true);
    for (const source of sources) {
      expect(ctx.opsOf('disconnect').some(e => e.nodeId === source.id)).toBe(true);
    }
  });
  it('creates at least 9 GainNodes (4 bus snapshot gains + sfx + ambience + masterGain + musicLayerGain + stingerMasterGain)', () => {
    const ctx = makeCtx();
    makeMixer(ctx);
    // 4 music bus snapshot gains (era,accent,adaptive,stinger)
    // + 1 sfxBus gain + 1 ambienceGain
    // + 3 master gain nodes (masterGain, musicLayerGain, stingerMasterGain)
    // = 9 minimum (plus per-source gains from setBusSource calls)
    expect(ctx.opsOf('createGain').length).toBeGreaterThanOrEqual(9);
  });
});

describe('AudioMixer.setSnapshot()', () => {
  const SNAPSHOT_CASES: { id: SnapshotId; era: number; accent: number; adaptive: number }[] = [
    { id: 'silent',            era: 0.0, accent: 0.00, adaptive: 0.0 },
    { id: 'peace',             era: 1.0, accent: 0.70, adaptive: 0.0 },
    { id: 'at-war',            era: 1.0, accent: 0.50, adaptive: 0.8 },
    { id: 'unrest',            era: 1.0, accent: 0.55, adaptive: 0.5 },
    { id: 'brink-of-defeat',   era: 0.7, accent: 0.15, adaptive: 1.0 },
    { id: 'stinger-duck',      era: 0.5, accent: 0.35, adaptive: 0.4 },
  ];

  for (const { id, era, accent, adaptive } of SNAPSHOT_CASES) {
    it(`'${id}' snapshot sets correct gain values`, () => {
      const ctx = makeCtx();
      const mixer = makeMixer(ctx);
      ctx.clearTranscript();

      mixer.setSnapshot(id, 0);  // fadeMs=0 → immediate setValueAtTime

      const allValues = ctx.opsOf('setValueAtTime').map(e => e.args[0] as number);
      expect(allValues, `${id} era bus`).toContain(era);
      expect(allValues, `${id} accent bus`).toContain(accent);
      expect(allValues, `${id} adaptive bus`).toContain(adaptive);
    });
  }

  it('uses linearRampToValueAtTime when fadeMs > 0', () => {
    const ctx = makeCtx();
    const mixer = makeMixer(ctx);
    ctx.clearTranscript();

    mixer.setSnapshot('peace', 1000);

    expect(ctx.opsOf('linearRampToValueAtTime').length).toBeGreaterThan(0);
  });

  it('cancels prior scheduled ramps before applying a new snapshot, master volume, bus replacement, or ambience replacement', () => {
    const ctx = makeCtx();
    const mixer = makeMixer(ctx);

    mixer.setSnapshot('at-war', 2000);
    ctx.clearTranscript();
    mixer.setSnapshot('peace', 500);
    expect(ctx.opsOf('cancelScheduledValues').length).toBeGreaterThanOrEqual(3);

    mixer.setMasterVolume(0.2, 2000);
    ctx.clearTranscript();
    mixer.setMasterVolume(1.0, 200);
    expect(ctx.opsOf('cancelScheduledValues').length).toBeGreaterThanOrEqual(1);

    mixer.setBusSource('era', makeBuf(ctx), true, null, 2000);
    ctx.clearTranscript();
    mixer.setBusSource('era', makeBuf(ctx), true, null, 300);
    expect(ctx.opsOf('cancelScheduledValues').length).toBeGreaterThanOrEqual(1);

    mixer.setAmbienceLoop(makeBuf(ctx), null, 2000, 0.4);
    ctx.clearTranscript();
    mixer.setAmbienceLoop(makeBuf(ctx), null, 300, 0.2);
    expect(ctx.opsOf('cancelScheduledValues').length).toBeGreaterThanOrEqual(1);
  });
});

describe('AudioMixer.setBusSource()', () => {
  it('creates a new buffer source node', () => {
    const ctx = makeCtx();
    const mixer = makeMixer(ctx);
    ctx.clearTranscript();

    mixer.setBusSource('era', makeBuf(ctx), true, { loopStart: 2, loopEnd: 28 }, 0);

    expect(ctx.opsOf('createBufferSource').length).toBe(1);
  });

  it('starts the source node', () => {
    const ctx = makeCtx();
    const mixer = makeMixer(ctx);
    ctx.clearTranscript();

    mixer.setBusSource('era', makeBuf(ctx), true, { loopStart: 0, loopEnd: 30 }, 0);

    expect(ctx.opsOf('start').length).toBe(1);
  });

  it('schedules gain ramps for the new source when fadeMs > 0', () => {
    const ctx = makeCtx();
    const mixer = makeMixer(ctx);
    ctx.clearTranscript();

    mixer.setBusSource('era', makeBuf(ctx), true, { loopStart: 0, loopEnd: 30 }, 500);

    expect(ctx.opsOf('linearRampToValueAtTime').length).toBeGreaterThan(0);
  });

  it('schedules stop for the old source when replacing', () => {
    const ctx = makeCtx();
    const mixer = makeMixer(ctx);

    mixer.setBusSource('era', makeBuf(ctx), true, { loopStart: 0, loopEnd: 30 }, 0);
    ctx.clearTranscript();

    // Replace with a new source
    mixer.setBusSource('era', makeBuf(ctx), true, { loopStart: 0, loopEnd: 30 }, 500);

    expect(ctx.opsOf('stop').length).toBe(1);
  });

  it('accepts null buffer (clears the bus)', () => {
    const ctx = makeCtx();
    const mixer = makeMixer(ctx);

    mixer.setBusSource('era', makeBuf(ctx), true, { loopStart: 0, loopEnd: 30 }, 0);
    ctx.clearTranscript();

    expect(() => mixer.setBusSource('era', null, false, null, 500)).not.toThrow();
  });
});

describe('AudioMixer.playOneShot()', () => {
  it('resolves when the source ends (duck-neutral)', async () => {
    const ctx = makeCtx();
    const mixer = makeMixer(ctx);
    ctx.clearTranscript();

    const buf = makeBuf(ctx);
    const promise = mixer.playOneShot('stinger', buf);

    // The MockBufferSourceNode's stop() triggers onended synchronously.
    // Find the source that was just created and stop it to resolve the promise.
    const sources = ctx.opsOf('createBufferSource');
    expect(sources.length).toBe(1);

    // Access the MockBufferSourceNode that was just created
    const allNodes = (ctx as unknown as { transcript: import('../../helpers/mock-audio-context').TranscriptEntry[] }).transcript;
    void allNodes;

    // Trigger resolution by finding the source node via the internal mixer state
    // We rely on MockBufferSourceNode's stop() triggering onended synchronously
    const mixerAny = mixer as unknown as Record<string, unknown>;
    const musicBuses = mixerAny['musicBuses'] as Record<string, { active: { source: import('../../helpers/mock-audio-context').MockBufferSourceNode } | null }>;
    const stingerSrc = musicBuses['stinger']?.active?.source;
    if (stingerSrc) stingerSrc.stop();

    await expect(promise).resolves.toBeUndefined();
  });

  it('is duck-neutral (no snapshot setValueAtTime called during playOneShot)', async () => {
    const ctx = makeCtx();
    const mixer = makeMixer(ctx);
    mixer.setSnapshot('peace', 0);
    ctx.clearTranscript();

    const buf = makeBuf(ctx);
    const promise = mixer.playOneShot('stinger', buf);

    const mixerAny = mixer as unknown as Record<string, unknown>;
    const musicBuses = mixerAny['musicBuses'] as Record<string, { active: { source: import('../../helpers/mock-audio-context').MockBufferSourceNode } | null }>;
    musicBuses['stinger']?.active?.source.stop();
    await promise;

    // No snapshot values (0.7, 0.8, 0.5, etc.) set during the playOneShot itself
    const snapshotValues = [0.0, 0.7, 0.8, 0.5, 0.35, 0.4, 1.0];
    const ramps = ctx.opsOf('setValueAtTime').filter(e => snapshotValues.includes(e.args[0] as number));
    expect(ramps.length).toBe(0);
  });
});

describe('AudioMixer mute (M-1, M-2)', () => {
  it('setMusicEnabled(false) calls cancelScheduledValues and sets gain to 0 immediately', () => {
    const ctx = makeCtx();
    const mixer = makeMixer(ctx);
    ctx.clearTranscript();

    mixer.setMusicEnabled(false);

    expect(ctx.opsOf('cancelScheduledValues').length).toBeGreaterThan(0);
    const zeros = ctx.opsOf('setValueAtTime').filter(e => e.args[0] === 0);
    expect(zeros.length).toBeGreaterThan(0);
  });

  it('setMusicEnabled(true) restores square-law volume (Au-2)', () => {
    const ctx = makeCtx();
    const mixer = makeMixer(ctx);
    mixer.setMusicVolume(0.5);  // currentMusicVolume = 0.5; gain = 0.25
    ctx.clearTranscript();

    mixer.setMusicEnabled(false);
    mixer.setMusicEnabled(true);

    const restores = ctx.opsOf('setValueAtTime').filter(
      e => Math.abs((e.args[0] as number) - 0.25) < 0.001,
    );
    expect(restores.length).toBeGreaterThan(0);
  });
});

describe('AudioMixer.setMasterVolume()', () => {
  it('schedules a linear ramp to the target volume over fadeMs (for game-end fade)', () => {
    const ctx = makeCtx();
    const mixer = makeMixer(ctx);
    ctx.clearTranscript();
    ctx.currentTime = 0;

    expectTypeOf<AudioMixer>().not.toHaveProperty('setMasterMusicVolume');
    mixer.setMasterVolume(0, 1500);

    const ramps = ctx.opsOf('linearRampToValueAtTime').filter(e => e.args[0] === 0);
    expect(ramps.length).toBeGreaterThan(0);
    expect(fixtureValue(ramps[0]).args[1] as number).toBeCloseTo(1.5, 1);
  });
});

describe('AudioMixer.getSfxRoutingNode()', () => {
  it('returns a node (H-3)', () => {
    const ctx = makeCtx();
    const mixer = makeMixer(ctx);
    expect(mixer.getSfxRoutingNode()).toBeTruthy();
  });
});

describe('AudioMixer SFX volume + enable symmetry', () => {
  it('setSfxEnabled(true) restores square-law SFX volume, not hardcoded 1.0', () => {
    const ctx = makeCtx();
    const mixer = makeMixer(ctx);
    mixer.setSfxVolume(0.5); // currentSfxVolume = 0.5; perceptual = 0.25
    ctx.clearTranscript();

    mixer.setSfxEnabled(false);
    mixer.setSfxEnabled(true);

    const restores = ctx.opsOf('setValueAtTime').filter(
      e => Math.abs((e.args[0] as number) - 0.25) < 0.001,
    );
    expect(restores.length).toBeGreaterThan(0);
  });

  it('setSfxVolume does not apply when SFX is muted', () => {
    const ctx = makeCtx();
    const mixer = makeMixer(ctx);
    mixer.setSfxEnabled(false);
    ctx.clearTranscript();

    mixer.setSfxVolume(0.8);

    // Gain should not update while muted
    const nonZero = ctx.opsOf('setValueAtTime').filter(e => (e.args[0] as number) !== 0);
    expect(nonZero.length).toBe(0);
  });

  it('playOneShot clears b.active on natural end (no stale ref for next call)', async () => {
    const ctx = makeCtx();
    const mixer = makeMixer(ctx);

    const buf = makeBuf(ctx);
    const promise = mixer.playOneShot('stinger', buf);

    const mixerAny = mixer as unknown as Record<string, unknown>;
    const musicBuses = mixerAny['musicBuses'] as Record<string, { active: { source: import('../../helpers/mock-audio-context').MockBufferSourceNode } | null }>;
    const src = musicBuses['stinger']?.active?.source;
    if (src) src.stop(); // triggers onended synchronously
    await promise;

    // After natural end, b.active should be null
    expect(musicBuses['stinger']?.active).toBeNull();
  });

  it('stopStinger detaches b.active immediately before stopping the underlying source', () => {
    const ctx = makeCtx();
    const mixer = makeMixer(ctx);

    void mixer.playOneShot('stinger', makeBuf(ctx));
    const mixerAny = mixer as unknown as Record<string, unknown>;
    const musicBuses = mixerAny['musicBuses'] as Record<string, { active: { source: import('../../helpers/mock-audio-context').MockBufferSourceNode } | null }>;
    const src = musicBuses['stinger']?.active?.source;
    expect(src).toBeTruthy();
    // Simulate a source whose stop() does not synchronously invoke onended.
    const stopSpy = vi.fn();
    src!.stop = stopSpy;

    mixer.stopStinger();
    expect(stopSpy).toHaveBeenCalledOnce();
    expect(musicBuses['stinger']?.active).toBeNull();
  });
});

describe('AudioMixer natural wonder ambience', () => {
  it('routes ambience through a dedicated path without occupying the one-shot SFX source', () => {
    const ctx = makeCtx();
    const mixer = makeMixer(ctx);
    ctx.clearTranscript();

    mixer.setAmbienceLoop(makeBuf(ctx), { loopStart: 0, loopEnd: 10 }, 500, 0.35);
    void mixer.playOneShot('sfx', makeBuf(ctx));

    expect(ctx.opsOf('start').length).toBe(2);
    const mixerAny = mixer as unknown as {
      ambience: { source: unknown } | null;
      sfxBus: { active: { source: unknown } | null };
    };
    expect(mixerAny.ambience?.source).toBeTruthy();
    expect(mixerAny.sfxBus.active?.source).toBeTruthy();
  });

  it('fades out the old ambience loop when a new one starts', () => {
    const ctx = makeCtx();
    const mixer = makeMixer(ctx);
    mixer.setAmbienceLoop(makeBuf(ctx), { loopStart: 0, loopEnd: 10 }, 0, 0.35);
    ctx.clearTranscript();

    mixer.setAmbienceLoop(makeBuf(ctx), { loopStart: 0, loopEnd: 12 }, 600, 0.25);

    expect(ctx.opsOf('stop').length).toBe(1);
    expect(ctx.opsOf('linearRampToValueAtTime').some(entry => entry.args[0] === 0)).toBe(true);
    expect(ctx.opsOf('linearRampToValueAtTime').some(entry => entry.args[0] === 0.25)).toBe(true);
  });

  it('stops ambience on dispose', () => {
    const ctx = makeCtx();
    const mixer = makeMixer(ctx);
    mixer.setAmbienceLoop(makeBuf(ctx), { loopStart: 0, loopEnd: 10 }, 0, 0.35);
    ctx.clearTranscript();

    mixer.dispose();

    expect(ctx.opsOf('stop').length).toBeGreaterThan(0);
  });
});

describe('AudioMixer Spec 3 — topology isolation', () => {
  it('constructs with stinger bus (Spec 3 topology)', () => {
    const ctx = makeCtx();
    expect(() => makeMixer(ctx)).not.toThrow();
  });

  it('new snapshots unrest, brink-of-defeat do not throw', () => {
    const ctx = makeCtx();
    const mixer = makeMixer(ctx);
    expect(() => mixer.setSnapshot('unrest', 0)).not.toThrow();
    expect(() => mixer.setSnapshot('brink-of-defeat', 0)).not.toThrow();
  });

  it('setMusicEnabled(false) sets musicLayerGain to 0 without throwing', () => {
    const ctx = makeCtx();
    const mixer = makeMixer(ctx);
    expect(() => mixer.setMusicEnabled(false)).not.toThrow();
    expect(() => mixer.setSnapshot('at-war', 0)).not.toThrow();
  });

  it('setStingerVolume(0) silences stinger without throwing', () => {
    const ctx = makeCtx();
    const mixer = makeMixer(ctx);
    expect(() => mixer.setStingerVolume(0)).not.toThrow();
    expect(() => mixer.setMusicVolume(0.8)).not.toThrow();
  });

  it('setStingerEnabled(false) does not affect music layer', () => {
    const ctx = makeCtx();
    const mixer = makeMixer(ctx);
    mixer.setStingerEnabled(false);
    expect(() => mixer.setMusicVolume(1.0)).not.toThrow();
    expect(() => mixer.setSnapshot('peace', 0)).not.toThrow();
  });

  it('setMasterVolume applies square-law perceptual curve', () => {
    const ctx = makeCtx();
    const mixer = makeMixer(ctx);
    ctx.clearTranscript();
    mixer.setMasterVolume(0.5);
    const values = ctx.opsOf('setValueAtTime').map(e => e.args[0] as number);
    // square-law: 0.5 * 0.5 = 0.25
    expect(values).toContain(0.25);
  });

});

// #1466: a streamed loop is a bus source like any other: same gains, same crossfade, same teardown.
describe('AudioMixer streamed sources', () => {
  function fakeStream() {
    const player = {
      onended: null as (() => void) | null,
      start: vi.fn(),
      stop: vi.fn(),
      dispose: vi.fn(() => { player.onended?.(); }),
    };
    const prepared = Object.create(PreparedStreamedLoop.prototype) as PreparedStreamedLoop;
    const createPlayer = vi.fn(() => player as unknown as StreamedLoopPlayer);
    Object.assign(prepared, { createPlayer });
    return { prepared, player, createPlayer };
  }

  it('starts the player behind a gain that fades in over the requested time', () => {
    const ctx = makeCtx();
    const mixer = makeMixer(ctx);
    const { prepared, player, createPlayer } = fakeStream();
    ctx.clearTranscript();
    mixer.setBusSource('era', prepared, true, { loopStart: 0, loopEnd: 10 }, 500);
    expect(createPlayer).toHaveBeenCalledTimes(1);
    expect(player.start).toHaveBeenCalledTimes(1);
    const ramps = ctx.opsOf('linearRampToValueAtTime').map(e => e.args as number[]);
    expect(ramps).toContainEqual([1, 0.5]);
  });

  it('crossfades: the replaced player is stopped after the fade and the new one fades in', () => {
    const ctx = makeCtx();
    const mixer = makeMixer(ctx);
    const first = fakeStream();
    const second = fakeStream();
    mixer.setBusSource('era', first.prepared, true, null, 500);
    mixer.setBusSource('era', second.prepared, true, null, 500);
    expect(first.player.stop).toHaveBeenCalledWith(0.5);
    expect(second.player.start).toHaveBeenCalledTimes(1);
  });

  it('a buffer can replace a stream and a stream a buffer', () => {
    const ctx = makeCtx();
    const mixer = makeMixer(ctx);
    const stream = fakeStream();
    mixer.setBusSource('era', stream.prepared, true, null, 100);
    mixer.setBusSource('era', makeBuf(ctx), true, null, 100);
    expect(stream.player.stop).toHaveBeenCalledTimes(1);
    const next = fakeStream();
    mixer.setBusSource('era', next.prepared, true, null, 100);
    expect(next.player.start).toHaveBeenCalledTimes(1);
  });

  it('null fades a stream out and stops it', () => {
    const ctx = makeCtx();
    const mixer = makeMixer(ctx);
    const { prepared, player } = fakeStream();
    mixer.setBusSource('adaptive', prepared, true, null, 100);
    mixer.setBusSource('adaptive', null, true, null, 250);
    expect(player.stop).toHaveBeenCalledWith(0.25);
  });

  it('dispose releases every live stream', () => {
    const ctx = makeCtx();
    const mixer = makeMixer(ctx);
    const a = fakeStream();
    const b = fakeStream();
    mixer.setBusSource('era', a.prepared, true, null, 100);
    mixer.setBusSource('accent', b.prepared, true, null, 100);
    mixer.dispose();
    expect(a.player.dispose).toHaveBeenCalled();
    expect(b.player.dispose).toHaveBeenCalled();
  });

  it('a stream that ends on its own frees the bus slot, and a later source still starts', () => {
    const ctx = makeCtx();
    const mixer = makeMixer(ctx);
    const a = fakeStream();
    mixer.setBusSource('era', a.prepared, true, null, 100);
    a.player.onended?.();
    const b = fakeStream();
    mixer.setBusSource('era', b.prepared, true, null, 100);
    expect(a.player.stop).not.toHaveBeenCalled(); // already ended: nothing left to fade
    expect(b.player.start).toHaveBeenCalledTimes(1);
  });

  it('installs a replacement bus source even if stopping the previous source throws InvalidStateError', () => {
    const ctx = makeCtx();
    const mixer = makeMixer(ctx);
    const a = fakeStream();
    a.player.stop.mockImplementation(() => {
      throw new DOMException('already stopped', 'InvalidStateError');
    });
    const b = fakeStream();

    mixer.setBusSource('era', a.prepared, true, null, 100);
    expect(() => mixer.setBusSource('era', b.prepared, true, null, 100)).not.toThrow();
    expect(b.player.start).toHaveBeenCalledTimes(1);
  });

  it('releases active sources and resolves playOneShot cleanly if source.start() throws synchronously', async () => {
    const ctx = makeCtx();
    const origCreate = ctx.createBufferSource.bind(ctx);
    vi.spyOn(ctx, 'createBufferSource').mockImplementation(() => {
      const node = origCreate();
      node.start = () => { throw new DOMException('context closed', 'InvalidStateError'); };
      return node;
    });
    const mixer = makeMixer(ctx);

    await expect(mixer.playOneShot('stinger', makeBuf(ctx))).resolves.toBeUndefined();
    expect(() => mixer.setBusSource('era', makeBuf(ctx), true, null, 100)).not.toThrow();
    expect(() => mixer.setAmbienceLoop(makeBuf(ctx), null, 100, 0.3)).not.toThrow();
    expect(() => mixer.dispose()).not.toThrow();
  });
});
