import type { PirateAmbientStopReason } from '@/application/ports';
import type { EventBus } from '@/kernel/event-bus';
import type { GameState } from '@/core/types';
import { isVisible } from '@/systems/fog-of-war';
import type { AudioLoader } from './audio-loader';
import type { AudioMixer } from './audio-mixer';
import { PIRATE_HEADQUARTERS_SFX, PIRATE_STRATEGIC_SFX } from './sfx-catalog';

export type { PirateAmbientStopReason } from '@/application/ports';

type PirateAmbienceState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'loading'; readonly factionId: string; readonly requestId: number }
  | { readonly kind: 'playing'; readonly factionId: string };

export class PirateAudioDirector {
  private unsubscribers: Array<() => void> = [];
  private nextRequestId = 0;
  private enabled = true;
  private ambience: PirateAmbienceState = { kind: 'idle' };

  constructor(
    private readonly mixer: Pick<AudioMixer, 'setAmbienceLoop' | 'stopAmbience'>,
    private readonly loader: Pick<AudioLoader, 'get'>,
    private readonly playStinger: (path: string) => Promise<void>,
    private readonly getState: () => GameState,
    private readonly isPresentationSuppressed: () => boolean = () => false,
  ) {}

  private currentAmbience(): PirateAmbienceState {
    return this.ambience;
  }

  private isEnabled(): boolean {
    return this.enabled;
  }

  start(bus: EventBus): void {
    if (this.unsubscribers.length > 0) return;
    this.unsubscribers.push(
      bus.on('pirate:audio-cue', event => {
        const state = this.getState();
        if (this.isPresentationSuppressed() || !this.enabled || !event.viewerIds.includes(state.currentPlayer)) return;
        void this.playStinger(PIRATE_STRATEGIC_SFX[event.cue].file).catch(() => {});
      }),
      bus.on('pirate:headquarters-destroyed', event => {
        const state = this.getState();
        if (this.isPresentationSuppressed() || !this.enabled || !event.viewerIds.includes(state.currentPlayer)) return;
        void this.playStinger(PIRATE_HEADQUARTERS_SFX.collapse.file).catch(() => {});
      }),
      bus.on('currentPlayer:changed-after-handoff', () => this.stopAmbience('player-changed')),
      bus.on('game:over', () => this.stopAmbience('game-ended')),
    );
  }

  private canPlayHeadquartersAmbience(state: GameState, factionId: string): boolean {
    if (this.isPresentationSuppressed() || !this.isEnabled()) return false;
    const faction = state.pirates?.factions[factionId];
    if (!faction || faction.headquarters.kind !== 'coastal-enclave') return false;
    const viewer = state.civilizations[state.currentPlayer];
    if (!viewer?.visibility || !isVisible(viewer.visibility, faction.headquarters.position)) return false;
    return Boolean(state.pirates.intelByCiv[state.currentPlayer]?.[factionId]);
  }

  async startHeadquartersAmbience(factionId: string): Promise<boolean> {
    const openingState = this.getState();
    if (!this.canPlayHeadquartersAmbience(openingState, factionId)) return this.rejectAmbience();
    if (this.ambience.kind === 'playing' && this.ambience.factionId === factionId) return true;
    const openingViewerId = openingState.currentPlayer;
    const openingPlaythroughId = openingState.playthroughId;
    const requestId = ++this.nextRequestId;
    this.ambience = { kind: 'loading', factionId, requestId };
    let buffer: AudioBuffer;
    try {
      buffer = await this.loader.get(PIRATE_HEADQUARTERS_SFX.ambience.file);
    } catch {
      const current = this.currentAmbience();
      if (current.kind === 'loading' && current.requestId === requestId) {
        return this.rejectAmbience();
      }
      return false;
    }
    const current = this.currentAmbience();
    if (current.kind !== 'loading' || current.requestId !== requestId) {
      return false;
    }
    const liveState = this.getState();
    if (
      liveState.currentPlayer !== openingViewerId
      || liveState.playthroughId !== openingPlaythroughId
      || !this.canPlayHeadquartersAmbience(liveState, factionId)
    ) {
      return this.rejectAmbience();
    }
    this.mixer.setAmbienceLoop(buffer, PIRATE_HEADQUARTERS_SFX.ambience.loop, 350, 0.28);
    this.ambience = { kind: 'playing', factionId };
    return true;
  }

  private rejectAmbience(): false {
    if (this.ambience.kind !== 'idle') this.stopAmbience('focus-changed');
    return false;
  }

  stopAmbience(_reason: PirateAmbientStopReason): void {
    this.ambience = { kind: 'idle' };
    this.mixer.stopAmbience(350);
  }

  relinquishAmbience(): void {
    this.ambience = { kind: 'idle' };
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) this.stopAmbience('muted');
  }

  dispose(): void {
    for (const unsubscribe of this.unsubscribers) unsubscribe();
    this.unsubscribers = [];
    this.stopAmbience('system-disposed');
  }
}
