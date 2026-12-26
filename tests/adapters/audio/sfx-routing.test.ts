import { describe, expect, it, vi } from 'vitest';
import type { AudioLoader } from '@/adapters/audio/audio-loader';
import type { AudioMixer } from '@/adapters/audio/audio-mixer';
import { routeSfxComponents, SFX } from '@/adapters/audio/sfx';

describe('legacy SFX presentation routing', () => {
  it('does not play an old transport decode through a newly routed mixer', async () => {
    let finish!: (buffer: AudioBuffer) => void;
    const loader = { get: vi.fn(() => new Promise<AudioBuffer>(resolve => { finish = resolve; })) } as unknown as AudioLoader;
    const oldMixer = { playOneShot: vi.fn() } as unknown as AudioMixer;
    const newMixer = { playOneShot: vi.fn() } as unknown as AudioMixer;
    routeSfxComponents(oldMixer, loader);
    SFX.transportLoad();
    routeSfxComponents(newMixer, loader);
    finish({} as AudioBuffer);
    await Promise.resolve();
    expect(oldMixer.playOneShot).not.toHaveBeenCalled();
    expect(newMixer.playOneShot).not.toHaveBeenCalled();
  });
  it('exposes dedicated cues for air operations', () => {
    expect(SFX.airRebase).toBeTypeOf('function');
    expect(SFX.airScramble).toBeTypeOf('function');
    expect(SFX.airRecon).toBeTypeOf('function');
    expect(SFX.airBaseLoss).toBeTypeOf('function');
  });

  it('blocks OGG-backed cues before load and rechecks suppression after decode', async () => {
    let suppressed = true;
    let resolveBuffer!: (buffer: AudioBuffer) => void;
    const loader = {
      get: vi.fn(() => new Promise<AudioBuffer>(resolve => {
        resolveBuffer = resolve;
      })),
    } as unknown as AudioLoader;
    const mixer = {
      playOneShot: vi.fn(),
    } as unknown as AudioMixer;
    routeSfxComponents(mixer, loader, () => suppressed);

    SFX.transportLoad();
    expect(loader.get).not.toHaveBeenCalled();

    suppressed = false;
    SFX.transportLoad();
    expect(loader.get).toHaveBeenCalledOnce();
    suppressed = true;
    resolveBuffer({} as AudioBuffer);
    await Promise.resolve();
    await Promise.resolve();

    expect(mixer.playOneShot).not.toHaveBeenCalled();
  });

  it('ignores a stale disposer after a newer routeSfxComponents registration takes over', async () => {
    const loader = { get: vi.fn().mockResolvedValue({} as AudioBuffer) } as unknown as AudioLoader;
    const oldMixer = { playOneShot: vi.fn() } as unknown as AudioMixer;
    const newMixer = { playOneShot: vi.fn() } as unknown as AudioMixer;

    const disposeOld = routeSfxComponents(oldMixer, loader);
    const disposeNew = routeSfxComponents(newMixer, loader);
    disposeOld();

    SFX.transportLoad();
    await Promise.resolve();
    await Promise.resolve();

    expect(newMixer.playOneShot).toHaveBeenCalledOnce();
    disposeNew();
  });

  it('cancels pending delayed arpeggio tone timers when routeSfxComponents is torn down', () => {
    vi.useFakeTimers();
    const createOscillator = vi.fn(() => ({
      type: 'sine',
      frequency: { setValueAtTime: vi.fn() },
      connect: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
    }));
    const createGain = vi.fn(() => ({
      gain: { setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() },
      connect: vi.fn(),
    }));
    const fakeContext = {
      currentTime: 0,
      destination: {},
      createOscillator,
      createGain,
    };
    const originalAudioContext = globalThis.AudioContext;
    (globalThis as Record<string, unknown>).AudioContext = function FakeAudioContext() {
      return fakeContext;
    };
    try {
      const routingNode = { context: fakeContext } as unknown as AudioNode;
      const mixer = {
        playOneShot: vi.fn(),
        getSfxRoutingNode: () => routingNode,
      } as unknown as AudioMixer;
      const loader = { get: vi.fn() } as unknown as AudioLoader;
      const dispose = routeSfxComponents(mixer, loader);

      SFX.foundCity();
      expect(createOscillator).toHaveBeenCalledTimes(1);

      dispose();
      vi.advanceTimersByTime(1000);

      expect(createOscillator).toHaveBeenCalledTimes(1);
    } finally {
      (globalThis as Record<string, unknown>).AudioContext = originalAudioContext;
      vi.useRealTimers();
    }
  });

  it('swallows rejected OGG transport decode promises without unhandled rejections', async () => {
    const loader = { get: vi.fn().mockRejectedValueOnce(new Error('decode failed')) } as unknown as AudioLoader;
    const mixer = { playOneShot: vi.fn() } as unknown as AudioMixer;
    const dispose = routeSfxComponents(mixer, loader);
    try {
      SFX.transportLoad();
      await Promise.resolve();
      await Promise.resolve();
      expect(mixer.playOneShot).not.toHaveBeenCalled();
    } finally {
      dispose();
    }
  });
});
