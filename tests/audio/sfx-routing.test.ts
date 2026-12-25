import { describe, expect, it, vi } from 'vitest';
import type { AudioLoader } from '@/audio/audio-loader';
import type { AudioMixer } from '@/audio/audio-mixer';
import { routeSfxComponents, SFX } from '@/audio/sfx';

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
});
