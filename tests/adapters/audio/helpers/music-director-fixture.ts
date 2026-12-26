import { vi } from 'vitest';
import type { MusicDirector } from '@/adapters/audio/music-director';

type Dependencies = ConstructorParameters<typeof MusicDirector>;
export const fakeBuffer = {} as AudioBuffer;

export function makeMixer(): Dependencies[0] {
  return {
    setSnapshot: vi.fn(),
    playOneShot: vi.fn().mockResolvedValue(undefined),
    setBusSource: vi.fn(),
  };
}

export function makeLoader(): Dependencies[1] {
  return {
    get: vi.fn().mockResolvedValue(fakeBuffer),
    getLoop: vi.fn().mockResolvedValue(fakeBuffer),
  };
}
