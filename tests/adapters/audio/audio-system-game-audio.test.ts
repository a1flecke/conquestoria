import { afterEach, describe, expect, it, vi } from 'vitest';
import { MockAudioContext } from '../../helpers/mock-audio-context';

// #2056 B4: the application plays sound effects through `GameAudio`, never by importing src/adapters/audio/sfx.ts. AudioSystem
// must send a named cue to the same synthesized SFX the application used to call, and route them through its own mixer.
const sfx = vi.hoisted(() => ({ routeSfxThrough: vi.fn(), tap: vi.fn(), strategicStrike: vi.fn() }));
vi.mock('@/adapters/audio/sfx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/adapters/audio/sfx')>();
  return {
    ...actual,
    routeSfxThrough: sfx.routeSfxThrough,
    SFX: { ...actual.SFX, tap: sfx.tap, strategicStrike: sfx.strategicStrike },
  };
});

const { AudioSystem } = await import('@/adapters/audio/audio-system');

describe('AudioSystem as GameAudio', () => {
  afterEach(() => vi.unstubAllGlobals());

  function makeSystem() {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('audio-load-mock')));
    return new AudioSystem(new MockAudioContext() as unknown as AudioContext);
  }

  it('plays exactly the named cue', () => {
    const system = makeSystem();
    system.playCue('strategicStrike');
    expect(sfx.strategicStrike).toHaveBeenCalledTimes(1);
    expect(sfx.tap).not.toHaveBeenCalled();
    system.dispose();
  });

  it("routes the sound effects through this system's own mixer node", () => {
    const system = makeSystem();
    system.routeSoundEffects();
    expect(sfx.routeSfxThrough).toHaveBeenCalledTimes(1);
    expect(sfx.routeSfxThrough).toHaveBeenCalledWith(system.getSfxRoutingNode());
    system.dispose();
  });
});
