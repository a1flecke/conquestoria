import { owned } from '../../helpers/owned-state';
import { fixtureValue } from '../../helpers/fixture-value';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PirateAudioDirector } from '@/adapters/audio/pirate-audio-director';
import { PIRATE_HEADQUARTERS_SFX, PIRATE_STRATEGIC_SFX } from '@/adapters/audio/sfx-catalog';
import type { AudioLoader } from '@/adapters/audio/audio-loader';
import type { AudioMixer } from '@/adapters/audio/audio-mixer';
import type { EventBus } from '@/kernel/event-bus';
import type { GameState } from '@/core/types';
import { PIRATE_AUDIO_FILES, PIRATE_AUDIO_SOURCES } from '@/adapters/audio/pirate-audio-sources';

const tick = async () => { await Promise.resolve(); await Promise.resolve(); };

function makeBus() {
  const listeners: Record<string, Array<(payload: any) => void>> = {};
  return {
    bus: { on: (event: string, fn: (payload: any) => void) => {
      (listeners[event] ??= []).push(fn);
      return () => { listeners[event] = fixtureValue(listeners[event]).filter(listener => listener !== fn); };
    } } as unknown as EventBus,
    emit: (event: string, payload: any) => listeners[event]?.forEach(listener => listener(payload)),
  };
}

function makeState(): GameState {
  return {
    currentPlayer: 'player',
    civilizations: { player: { visibility: { tiles: { '2,2': 'visible' }, lastSeen: {} } } },
    units: {},
    pirates: {
      factions: {
        'pirate-1': {
          id: 'pirate-1', name: 'Red Wake', behavior: 'raiding', maritimeStage: 3,
          headquarters: { kind: 'coastal-enclave', position: { q: 2, r: 2 }, integrity: 100, maxIntegrity: 100 },
        },
      },
      intelByCiv: { player: { 'pirate-1': { factionId: 'pirate-1', level: 'sighted' } } },
    },
  } as unknown as GameState;
}

describe('PirateAudioDirector', () => {
  let mixer: Pick<AudioMixer, 'setAmbienceLoop' | 'stopAmbience'>;
  let loader: Pick<AudioLoader, 'get'>;
  let playStinger: ReturnType<typeof vi.fn<(path: string) => Promise<void>>>;
  let state: GameState;
  let bus: ReturnType<typeof makeBus>;

  beforeEach(() => {
    mixer = { setAmbienceLoop: vi.fn(), stopAmbience: vi.fn() };
    loader = { get: vi.fn().mockResolvedValue({} as AudioBuffer) };
    playStinger = vi.fn<(path: string) => Promise<void>>().mockResolvedValue(undefined);
    state = makeState();
    bus = makeBus();
  });

  it('routes strategic cues only to the current intended viewer', async () => {
    const director = new PirateAudioDirector(mixer, loader, playStinger, () => state);
    director.start(bus.bus);

    bus.emit('pirate:audio-cue', { cue: 'raid', factionId: 'pirate-1', viewerIds: ['ai-1'] });
    bus.emit('pirate:audio-cue', { cue: 'blockade', factionId: 'pirate-1', viewerIds: ['player'] });
    await tick();

    expect(playStinger).toHaveBeenCalledTimes(1);
    expect(playStinger).toHaveBeenCalledWith(PIRATE_STRATEGIC_SFX.blockade.file);
  });

  it('suppresses strategic cues and async ambience completion during handoff', async () => {
    let suppressed = true;
    let resolveBuffer!: (buffer: AudioBuffer) => void;
    loader.get = vi.fn(() => new Promise<AudioBuffer>(resolve => {
      resolveBuffer = resolve;
    }));
    const director = new PirateAudioDirector(
      mixer,
      loader,
      playStinger,
      () => state,
      () => suppressed,
    );
    director.start(bus.bus);

    bus.emit('pirate:audio-cue', {
      cue: 'raid',
      factionId: 'pirate-1',
      viewerIds: ['player'],
    });
    expect(playStinger).not.toHaveBeenCalled();
    expect(await director.startHeadquartersAmbience('pirate-1')).toBe(false);

    suppressed = false;
    const pending = director.startHeadquartersAmbience('pirate-1');
    suppressed = true;
    resolveBuffer({} as AudioBuffer);
    await expect(pending).resolves.toBe(false);
    expect(mixer.setAmbienceLoop).not.toHaveBeenCalled();
  });

  it('starts enclave ambience only for a currently visible focused headquarters', async () => {
    const director = new PirateAudioDirector(mixer, loader, playStinger, () => state);

    expect(await director.startHeadquartersAmbience('pirate-1')).toBe(true);
    expect(loader.get).toHaveBeenCalledWith(PIRATE_HEADQUARTERS_SFX.ambience.file);
    expect(mixer.setAmbienceLoop).toHaveBeenCalledOnce();

    owned(owned(state.civilizations, 'player'), 'visibility').tiles['2,2'] = 'fog';
    expect(await director.startHeadquartersAmbience('pirate-1')).toBe(false);
    expect(mixer.stopAmbience).toHaveBeenCalledOnce();
  });

  it('stops ambience on panel close, handoff, game end, mute, and disposal', async () => {
    const director = new PirateAudioDirector(mixer, loader, playStinger, () => state);
    director.start(bus.bus);
    await director.startHeadquartersAmbience('pirate-1');

    director.stopAmbience('panel-closed');
    bus.emit('currentPlayer:changed-after-handoff', { civId: 'ai-1' });
    bus.emit('game:over', { outcome: 'victory' });
    director.setEnabled(false);
    director.dispose();

    expect(mixer.stopAmbience).toHaveBeenCalledTimes(5);
  });

  it('cancels an in-flight headquarters ambience load when focusing an invalid or hidden tile', async () => {
    let resolveBuffer!: (buffer: AudioBuffer) => void;
    loader.get = vi.fn(() => new Promise<AudioBuffer>(resolve => {
      resolveBuffer = resolve;
    }));
    const director = new PirateAudioDirector(mixer, loader, playStinger, () => state);

    const pending = director.startHeadquartersAmbience('pirate-1');
    // Before the buffer finishes loading, focus a non-existent / hidden faction.
    expect(await director.startHeadquartersAmbience('unknown-faction')).toBe(false);

    resolveBuffer({} as AudioBuffer);
    await expect(pending).resolves.toBe(false);
    expect(mixer.setAmbienceLoop).not.toHaveBeenCalled();
  });

  it('resets loading state and stops stale mixer ambience if presentation becomes suppressed mid-load', async () => {
    let suppressed = false;
    let resolveSecond!: (buffer: AudioBuffer) => void;
    loader.get = vi.fn()
      .mockResolvedValueOnce({} as AudioBuffer)
      .mockImplementationOnce(() => new Promise<AudioBuffer>(resolve => {
        resolveSecond = resolve;
      }));
    const director = new PirateAudioDirector(mixer, loader, playStinger, () => state, () => suppressed);

    await expect(director.startHeadquartersAmbience('pirate-1')).resolves.toBe(true);
    vi.mocked(mixer.stopAmbience).mockClear();

    // Start a second load while pirate-1 ambience is active, then suppress presentation before it resolves.
    const basePirates = state.pirates!;
    state = {
      ...state,
      pirates: {
        ...basePirates,
        factions: {
          ...basePirates.factions,
          'pirate-2': structuredClone(basePirates.factions['pirate-1']!),
        },
        intelByCiv: {
          ...basePirates.intelByCiv,
          player: {
            ...basePirates.intelByCiv.player!,
            'pirate-2': structuredClone(basePirates.intelByCiv.player!['pirate-1']!),
          },
        },
      },
    };

    const pending = director.startHeadquartersAmbience('pirate-2');
    suppressed = true;
    resolveSecond({} as AudioBuffer);
    await expect(pending).resolves.toBe(false);
    expect(mixer.stopAmbience).toHaveBeenCalledTimes(1);
    expect(mixer.setAmbienceLoop).toHaveBeenCalledTimes(1);
  });

  it('aborts ambience startup if the playthrough or headquarters visibility changes while decoding', async () => {
    let resolveBuffer!: (buffer: AudioBuffer) => void;
    loader.get = vi.fn(() => new Promise<AudioBuffer>(resolve => {
      resolveBuffer = resolve;
    }));
    state = { ...state, playthroughId: 'campaign-1' };
    const director = new PirateAudioDirector(mixer, loader, playStinger, () => state);

    const pending = director.startHeadquartersAmbience('pirate-1');
    state = { ...state, playthroughId: 'campaign-2' };
    resolveBuffer({} as AudioBuffer);

    await expect(pending).resolves.toBe(false);
    expect(mixer.setAmbienceLoop).not.toHaveBeenCalled();
  });
});

describe('pirate audio source manifest', () => {
  it('covers every output exactly once with an approved license', () => {
    const files = PIRATE_AUDIO_SOURCES.flatMap(source => {
      expect(['CC0', 'CC-BY', 'in-project']).toContain(source.license);
      expect(source.creditText).not.toBe('');
      expect(source.derivativeNotes).not.toBe('');
      return source.localFiles;
    });
    expect(files.sort()).toEqual([...PIRATE_AUDIO_FILES].sort());
    expect(new Set(files).size).toBe(files.length);
  });
});
