import type { NaturalWonderAmbientStopReason } from '@/application/ports';
import type { AudioLoader } from './audio-loader';
import type { AudioMixer } from './audio-mixer';
import { getCompleteNaturalWonderAudioEntry } from './natural-wonder-audio-catalog';

type TimerId = number | ReturnType<typeof setTimeout>;

export interface NaturalWonderAudioTimerFns {
  setTimeout: (callback: () => void, ms: number) => TimerId;
  clearTimeout: (id: TimerId) => void;
}

const DEFAULT_TIMERS: NaturalWonderAudioTimerFns = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: id => clearTimeout(id as ReturnType<typeof setTimeout>),
};

export type { NaturalWonderAmbientStopReason } from '@/application/ports';

type NaturalWonderAmbientState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'loading'; readonly requestId: number; readonly hadMixerAmbience: boolean }
  | { readonly kind: 'playing'; readonly requestId: number; readonly timer: TimerId | null };

export class NaturalWonderAudioDirector {
  private ambient: NaturalWonderAmbientState = { kind: 'idle' };
  private nextRequestId = 0;

  constructor(
    private readonly mixer: Pick<AudioMixer, 'setAmbienceLoop' | 'stopAmbience'>,
    private readonly loader: Pick<AudioLoader, 'get'>,
    private readonly playStingerWithDuck: (path: string) => Promise<void>,
    private readonly timers: NaturalWonderAudioTimerFns = DEFAULT_TIMERS,
    private readonly isPresentationSuppressed: () => boolean = () => false,
  ) {}

  private currentAmbient(): NaturalWonderAmbientState {
    return this.ambient;
  }

  private transition(next: NaturalWonderAmbientState): void {
    if (this.ambient.kind === 'playing' && this.ambient.timer !== null) {
      this.timers.clearTimeout(this.ambient.timer);
    }
    this.ambient = next;
  }

  async playDiscoveryStinger(wonderId: string): Promise<boolean> {
    if (this.isPresentationSuppressed()) return false;
    const entry = getCompleteNaturalWonderAudioEntry(wonderId);
    if (!entry) return false;
    void this.playStingerWithDuck(entry.stinger.file).catch(() => {});
    return true;
  }

  async playCodexReplay(wonderId: string): Promise<boolean> {
    const stingerPlayed = await this.playDiscoveryStinger(wonderId);
    const ambientStarted = await this.startCodexAmbient(wonderId);
    return stingerPlayed || ambientStarted;
  }

  async startCodexAmbient(wonderId: string): Promise<boolean> {
    const requestId = this.beginAmbientRequest();
    return this.startAmbient(wonderId, requestId);
  }

  async startMapFocusAmbient(wonderId: string): Promise<boolean> {
    const requestId = this.beginAmbientRequest();
    if (this.isPresentationSuppressed()) {
      this.abortPendingAmbient(requestId);
      return false;
    }
    const entry = getCompleteNaturalWonderAudioEntry(wonderId);
    if (!entry) {
      this.abortPendingAmbient(requestId);
      return false;
    }
    const started = await this.startAmbient(wonderId, requestId);
    const current = this.currentAmbient();
    if (!started || current.kind !== 'playing' || current.requestId !== requestId) return false;
    const timer = this.timers.setTimeout(() => {
      const latest = this.currentAmbient();
      if (latest.kind === 'playing' && latest.requestId === requestId) {
        this.stopAmbient('map-focus-timeout');
      }
    }, entry.ambientLoop.mapFocusTimeoutMs);
    this.transition({ kind: 'playing', requestId, timer });
    return true;
  }

  stopAmbient(_reason: NaturalWonderAmbientStopReason): void {
    this.transition({ kind: 'idle' });
    this.mixer.stopAmbience(550);
  }

  relinquishAmbience(): void {
    this.transition({ kind: 'idle' });
  }

  private beginAmbientRequest(): number {
    const requestId = ++this.nextRequestId;
    const hadMixerAmbience = this.ambient.kind === 'playing'
      || (this.ambient.kind === 'loading' && this.ambient.hadMixerAmbience);
    this.transition({ kind: 'loading', requestId, hadMixerAmbience });
    return requestId;
  }

  private abortPendingAmbient(requestId: number): void {
    const current = this.currentAmbient();
    if (current.kind !== 'loading' || current.requestId !== requestId) return;
    this.transition({ kind: 'idle' });
    if (current.hadMixerAmbience) {
      this.mixer.stopAmbience(550);
    }
  }

  private async startAmbient(wonderId: string, requestId: number): Promise<boolean> {
    if (this.isPresentationSuppressed()) {
      this.abortPendingAmbient(requestId);
      return false;
    }
    const entry = getCompleteNaturalWonderAudioEntry(wonderId);
    if (!entry) {
      this.abortPendingAmbient(requestId);
      return false;
    }
    let buffer: AudioBuffer;
    try {
      buffer = await this.loader.get(entry.ambientLoop.file);
    } catch {
      this.abortPendingAmbient(requestId);
      return false;
    }
    const current = this.currentAmbient();
    if (current.kind !== 'loading' || current.requestId !== requestId) return false;
    if (this.isPresentationSuppressed()) {
      this.abortPendingAmbient(requestId);
      return false;
    }
    this.mixer.setAmbienceLoop(
      buffer,
      entry.ambientLoop.loop,
      entry.ambientLoop.fadeInMs,
      entry.ambientLoop.gain,
    );
    this.transition({ kind: 'playing', requestId, timer: null });
    return true;
  }
}
