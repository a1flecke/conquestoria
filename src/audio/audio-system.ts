import type { EventBus } from '@/kernel/event-bus';
import type { GameState } from '../core/types';
import { AudioLoader, discardLoopSource } from './audio-loader';
import { AudioMixer } from './audio-mixer';
import { MusicDirector, GAME_END_FADE_MS } from './music-director';
import { worldAgeFromNumber } from '@/systems/era-types';
import { shouldPresentSupplyWarning } from '@/systems/supply-warning-system';
import { NaturalWonderAudioDirector, type NaturalWonderAmbientStopReason } from './natural-wonder-audio-director';
import { getFamilyForCiv } from './civ-audio-family';
import { ERA_BASE, WAR_LAYER, ACCENT, resolveEra, type TrackEntry } from './audio-catalog';
import { allSfxEntries, CRISIS_SFX, isCrisisToastCue, LOSS_SFX } from './sfx-catalog';
import { SfxDirector } from './sfx-director';
import { routeSfxComponents, routeSfxThrough, SFX } from './sfx';
import { PirateAudioDirector, type PirateAmbientStopReason } from './pirate-audio-director';
import { ReligionAudioDirector } from './religion-audio-director';
import { NetworkAudioDirector } from './network-audio-director';
import type { GameEvents } from '@/core/types';
import type { GameAudio, SoundCue } from '@/app/ports';

interface ResumeListeners {
  readonly visHandler: () => void;
  gestureHandler: (() => void) | null;
}

export class AudioSystem implements GameAudio {
  private loader: AudioLoader;
  private mixer: AudioMixer;
  private director: MusicDirector;
  private naturalWonderDirector: NaturalWonderAudioDirector;
  private sfxDirector: SfxDirector;
  private pirateAudioDirector: PirateAudioDirector;
  private religionAudioDirector: ReligionAudioDirector;
  private networkAudioDirector: NetworkAudioDirector;
  private stateProvider: (() => GameState) | null = null;
  private unsubscribers: Array<() => void> = [];
  private warCount = 0;
  private currentPlayerId = '';
  private currentCivType = '';
  private civTypeById: Record<string, string> = {};
  private started = false;
  private resumeListeners: ResumeListeners | null = null;
  private isPresentationSuppressed: () => boolean = () => false;
  private loopLoadRequestId = 0;
  // Only the identity of what the bus is playing: the mixer owns the audio (a buffer, or a streamed loop).
  private baseTrack: { file: string } | null = null;
  private accentTrack: { file: string } | null = null;
  private strategicWarningAudioKeys = new Set<string>();
  private viewerStingerTurns = new Map<string, number>();
  private unrouteSfx: (() => void) | null = null;
  private ambienceOwner: 'natural-wonder' | 'pirate' | null = null;

  constructor(private readonly ctx: AudioContext) {
    this.loader = new AudioLoader(ctx);
    this.mixer = new AudioMixer(ctx);
    this.director = new MusicDirector(this.mixer, this.loader);
    this.naturalWonderDirector = new NaturalWonderAudioDirector(
      this.createAmbienceSink('natural-wonder'),
      this.loader,
      path => this.director.playStingerWithDuck(path),
      undefined,
      () => this.isPresentationSuppressed(),
    );
    this.sfxDirector = new SfxDirector(this.mixer, this.loader);
    this.pirateAudioDirector = new PirateAudioDirector(
      this.createAmbienceSink('pirate'),
      this.loader,
      path => this.director.playStingerWithDuck(path),
      () => this.requireState(),
      () => this.isPresentationSuppressed(),
    );
    this.religionAudioDirector = new ReligionAudioDirector(
      path => this.director.playStingerWithDuck(path),
      () => this.requireState(),
      () => this.isPresentationSuppressed(),
    );
    this.networkAudioDirector = new NetworkAudioDirector(
      path => this.director.playStingerWithDuck(path),
      () => this.requireState(),
      () => this.isPresentationSuppressed(),
    );
  }

  private createAmbienceSink(
    owner: 'natural-wonder' | 'pirate',
  ): Pick<AudioMixer, 'setAmbienceLoop' | 'stopAmbience'> {
    return {
      setAmbienceLoop: (buffer, loop, fadeMs, volume) => {
        if (owner === 'natural-wonder') this.pirateAudioDirector.relinquishAmbience();
        else this.naturalWonderDirector.relinquishAmbience();
        this.ambienceOwner = owner;
        this.mixer.setAmbienceLoop(buffer, loop, fadeMs, volume);
      },
      stopAmbience: fadeMs => {
        if (this.ambienceOwner !== owner) return;
        this.ambienceOwner = null;
        this.mixer.stopAmbience(fadeMs);
      },
    };
  }

  private requireState(): GameState {
    if (!this.stateProvider) {
      throw new Error('AudioSystem state accessed before start()');
    }
    return this.stateProvider();
  }

  start(
    state: GameState,
    bus: EventBus,
    getState: () => GameState = () => state,
    isPresentationSuppressed: () => boolean = () => false,
  ): void {
    if (this.started) {
      this.rebindCampaign(state, getState, isPresentationSuppressed);
      return;
    }
    this.started = true;
    this.bindCampaignState(state, getState, isPresentationSuppressed);
    this.applySettings(state);

    this.wireEvents(bus);
    this.sfxDirector.start(
      state.units,
      bus,
      getState,
      () => this.isPresentationSuppressed(),
    );
    this.pirateAudioDirector.start(bus);
    this.religionAudioDirector.start(bus);
    this.networkAudioDirector.start(bus);
    this.installSfxComponentRouting();
    this.armIosResume();
    this.resumeAndDisarmGestureOnSuccess();

    void this.preloadForEra(state.era, this.currentCivType);
    void this.preloadSfx();
    this.initializeDirector(state, 0);

    // Restore correct snapshot state machine when resuming a saved game mid-era.
    // Guard on era only, not musicEnabled — director state must be correct even when muted.
    if (state.era > 1) {
      this.director.handleEraAdvanced({ era: worldAgeFromNumber(state.era), civType: this.currentCivType });
    }
  }

  setMusicEnabled(enabled: boolean): void {
    this.mixer.setMusicEnabled(enabled);
  }

  setSfxEnabled(enabled: boolean): void {
    this.mixer.setSfxEnabled(enabled);
    this.pirateAudioDirector.setEnabled(enabled);
  }

  async playNotificationStinger(cue: string): Promise<void> {
    const entry = isCrisisToastCue(cue) ? CRISIS_SFX[cue]
      : cue === 'wonder-lost' ? LOSS_SFX[cue] : undefined;
    if (entry) {
      await this.playViewerStingerOncePerTurn(entry, this.currentPlayerId);
      return;
    }
    await this.religionAudioDirector.playCue(cue);
  }

  private async playViewerStingerOncePerTurn(entry: TrackEntry, viewerId: string): Promise<void> {
    const state = this.stateProvider?.();
    if (!state) return;
    const openingPlaythroughId = state.playthroughId;
    const canPlay = () => this.canPlayViewerStinger(viewerId, openingPlaythroughId);
    const key = `${viewerId}:${entry.id}`;
    if (!canPlay() || this.viewerStingerTurns.get(key) === state.turn) return;
    this.viewerStingerTurns.set(key, state.turn);
    await this.director.playStingerWithDuck(entry.file, canPlay).catch(() => {});
  }

  setMusicVolume(volume: number): void {
    this.mixer.setMusicVolume(volume);
  }

  setSfxVolume(volume: number): void {
    this.mixer.setSfxVolume(volume);
  }

  setMasterVolume(volume: number): void {
    this.mixer.setMasterVolume(volume);
  }

  setStingerVolume(volume: number): void {
    this.mixer.setStingerVolume(volume);
  }

  setStingerEnabled(enabled: boolean): void {
    this.mixer.setStingerEnabled(enabled);
  }

  getSfxRoutingNode(): AudioNode {
    return this.mixer.getSfxRoutingNode();
  }

  /** #2056 B4: sends the synthesized sound effects through this system's mixer, so its volume and mute apply. */
  routeSoundEffects(): void {
    routeSfxThrough(this.getSfxRoutingNode());
  }

  /** #2056 B4: plays a named sound effect; the application names the cue and never imports `sfx.ts`. */
  playCue(cue: SoundCue): void {
    SFX[cue]();
  }

  playNaturalWonderDiscovery(wonderId: string): Promise<boolean> {
    return this.naturalWonderDirector.playDiscoveryStinger(wonderId);
  }

  playNaturalWonderReplay(wonderId: string): Promise<boolean> {
    return this.naturalWonderDirector.playCodexReplay(wonderId);
  }

  startNaturalWonderCodexAmbient(wonderId: string): Promise<boolean> {
    return this.naturalWonderDirector.startCodexAmbient(wonderId);
  }

  startNaturalWonderMapFocusAmbient(wonderId: string): Promise<boolean> {
    return this.naturalWonderDirector.startMapFocusAmbient(wonderId);
  }

  stopNaturalWonderAmbient(reason: NaturalWonderAmbientStopReason): void {
    this.naturalWonderDirector.stopAmbient(reason);
  }

  startPirateHeadquartersAmbience(factionId: string): Promise<boolean> {
    return this.pirateAudioDirector.startHeadquartersAmbience(factionId);
  }

  stopPirateAmbience(reason: PirateAmbientStopReason): void {
    this.pirateAudioDirector.stopAmbience(reason);
  }

  dispose(): void {
    this.unsubscribers.forEach(fn => fn());
    this.unsubscribers = [];
    this.disarmIosResume();
    this.naturalWonderDirector.stopAmbient('system-disposed');
    this.sfxDirector.dispose();
    this.pirateAudioDirector.dispose();
    this.religionAudioDirector.dispose();
    this.networkAudioDirector.dispose();
    this.director.dispose();
    this.unrouteSfx?.();
    this.unrouteSfx = null;
    this.mixer.dispose();
    this.loader.clear();
    this.baseTrack = null;
    this.accentTrack = null;
    this.warCount = 0;
    this.currentPlayerId = '';
    this.currentCivType = '';
    this.civTypeById = {};
    this.stateProvider = null;
    this.isPresentationSuppressed = () => false;
    this.loopLoadRequestId += 1;
    this.strategicWarningAudioKeys.clear();
    this.viewerStingerTurns.clear();
    this.ambienceOwner = null;
    this.started = false;
  }

  private bindCampaignState(
    state: GameState,
    getState: () => GameState,
    isPresentationSuppressed: () => boolean,
  ): void {
    this.currentPlayerId = state.currentPlayer;
    this.stateProvider = getState;
    this.isPresentationSuppressed = isPresentationSuppressed;
    this.civTypeById = {};
    for (const [id, civ] of Object.entries(state.civilizations)) {
      this.civTypeById[id] = civ.civType;
    }
    this.currentCivType = this.civTypeById[this.currentPlayerId] ?? this.currentPlayerId;
  }

  private hasActiveCrisisFor(civId: string, state: GameState): boolean {
    return Object.values(state.activeCrises ?? {}).some(c => c.targetCivId === civId);
  }

  private applySettings(state: GameState): void {
    const settings = state.settings;
    this.mixer.setMusicEnabled(settings.musicEnabled);
    this.mixer.setSfxEnabled(settings.soundEnabled);
    this.pirateAudioDirector.setEnabled(settings.soundEnabled);
    this.mixer.setMusicVolume(settings.musicVolume);
    this.mixer.setSfxVolume(settings.sfxVolume);
    this.mixer.setStingerEnabled(settings.stingerEnabled ?? true);
    this.mixer.setStingerVolume(settings.stingerVolume ?? 1.0);
  }

  private installSfxComponentRouting(): void {
    this.unrouteSfx?.();
    this.unrouteSfx = routeSfxComponents(this.mixer, this.loader, () => this.isPresentationSuppressed());
  }

  private rebindCampaign(
    state: GameState,
    getState: () => GameState,
    isPresentationSuppressed: () => boolean,
  ): void {
    this.strategicWarningAudioKeys.clear();
    this.viewerStingerTurns.clear();
    this.networkAudioDirector.resetForCampaign();
    this.mixer.stopStinger();
    this.bindCampaignState(state, getState, isPresentationSuppressed);
    this.applySettings(state);
    this.sfxDirector.replaceUnits(
      state.units,
      getState,
      () => this.isPresentationSuppressed(),
    );
    this.naturalWonderDirector.stopAmbient('player-changed');
    this.pirateAudioDirector.stopAmbience('player-changed');
    this.installSfxComponentRouting();
    this.initializeDirector(state);
    void this.preloadForEra(state.era, this.currentCivType);
  }

  private initializeDirector(state: GameState, fadeMs = 2000): void {
    const civ = state.civilizations[this.currentPlayerId];
    this.warCount = civ?.diplomacy.atWarWith.length ?? 0;
    const unrestCityCount = Object.values(state.cities)
      .filter(city => city.owner === this.currentPlayerId && city.unrestLevel > 0)
      .length;
    this.director.handlePlayerChanged({
      civId: this.currentPlayerId,
      civType: this.currentCivType,
      era: worldAgeFromNumber(state.era),
      atWar: this.warCount > 0,
      unrestCityCount,
      nearDefeat: civ?.nearDefeat ?? false,
      inBeastTerritory: false,
    }, fadeMs);
    this.director.setCrisisActiveForCurrentPlayer(this.hasActiveCrisisFor(this.currentPlayerId, state), fadeMs);
  }

  private wireEvents(sourceBus: EventBus): void {
    const isSuppressed = (): boolean => this.isPresentationSuppressed();
    const bus = {
      on<K extends keyof GameEvents>(
        event: K,
        listener: (payload: GameEvents[K]) => void,
      ): () => void {
        return sourceBus.on(event, payload => {
          if (!isSuppressed()) listener(payload);
        });
      },
    } as EventBus;
    this.unsubscribers.push(
      bus.on('ai:strategic-warning', warning => {
        if (!warning.playAudio) return;
        const turn = this.stateProvider?.().turn;
        if (turn === undefined || !Number.isFinite(turn)) return;
        this.playStrategicWarning(warning.viewerId, turn);
      }),

      bus.on('ai:strategic-warning-audio', event => {
        this.playStrategicWarning(event.viewerId, event.turn);
      }),

      // #544 MR2: reuses the strategic-warning stinger/dedup path rather than
      // commissioning a new audio asset. Unlike strategic warnings, supply
      // warnings share their text filter with audio, including "Critical only".
      bus.on('supply:warning', warning => {
        if (!warning.playAudio) return;
        const state = this.stateProvider?.();
        if (!state) return;
        if (!shouldPresentSupplyWarning(warning.kind, state.settings.supplyWarningPreference)) return;
        const turn = state.turn;
        if (!Number.isFinite(turn)) return;
        this.playStrategicWarning(warning.viewerId, turn);
      }),

      bus.on('era:advanced', p => {
        void this.preloadForEra(p.era, this.currentCivType);
        this.director.handleEraAdvanced({ era: p.era, civType: this.currentCivType });
      }),

      bus.on('diplomacy:war-declared', p => {
        const involved = p.attackerId === this.currentPlayerId || p.defenderId === this.currentPlayerId;
        if (!involved) return;
        this.warCount++;
        this.director.handleWarDeclared({
          aggressor: p.attackerId,
          defender: p.defenderId,
          opponentKind: p.opponentKind,
        });
      }),

      bus.on('diplomacy:peace-made', p => {
        const involved = p.civA === this.currentPlayerId || p.civB === this.currentPlayerId;
        if (!involved) return;
        this.warCount = Math.max(0, this.warCount - 1);
        this.director.handlePeaceSigned({ remainingWars: this.warCount });
      }),

      bus.on('city:founded', p => {
        if (p.founderId !== this.currentPlayerId) return;
        this.director.handleCityFounded({ civType: this.currentCivType });
      }),

      bus.on('currentPlayer:changed-after-handoff', p => {
        const currentState = this.stateProvider?.();
        const era = p.era ?? worldAgeFromNumber(currentState?.era ?? 1);
        this.currentPlayerId = p.civId;
        this.currentCivType = p.civType
          ?? this.civTypeById[p.civId]
          ?? currentState?.civilizations[p.civId]?.civType
          ?? p.civId;
        // Reset warCount to exact count from payload so remainingWars stays precise
        this.warCount = p.atWarCount;
        this.naturalWonderDirector.stopAmbient('player-changed');
        this.director.handlePlayerChanged({
          civId: this.currentPlayerId,
          civType: this.currentCivType,
          era,
          atWar: p.atWarCount > 0,
          unrestCityCount: p.unrestCityCount,
          nearDefeat: p.nearDefeat,
          inBeastTerritory: p.inBeastTerritory,
        });
        this.mixer.stopStinger();
        this.director.setCrisisActiveForCurrentPlayer(
          currentState ? this.hasActiveCrisisFor(this.currentPlayerId, currentState) : false,
        );
        // Hidden round processing may have advanced the era. Rewire all loop buses
        // from the authoritative handoff snapshot without replaying the era stinger.
        void this.preloadForEra(era, this.currentCivType);
      }),

      bus.on('crisis:started', p => {
        if (p.civId !== this.currentPlayerId) return;
        this.director.setCrisisActiveForCurrentPlayer(true);
      }),

      bus.on('crisis:resolved', p => {
        if (p.civId !== this.currentPlayerId) return;
        const currentState = this.stateProvider?.();
        this.director.setCrisisActiveForCurrentPlayer(
          currentState ? this.hasActiveCrisisFor(this.currentPlayerId, currentState) : false,
        );
      }),

      bus.on('game:over', p => {
        const outcome = p.outcome;
        this.naturalWonderDirector.stopAmbient('game-ended');
        const requestId = ++this.loopLoadRequestId;
        void this.director.handleGameEnded({ outcome })
          .catch(() => {})
          .then(() => {
            if (requestId !== this.loopLoadRequestId) return;
            this.baseTrack = null;
            this.accentTrack = null;
            this.mixer.setBusSource('era', null, false, null, GAME_END_FADE_MS);
            this.mixer.setBusSource('accent', null, false, null, GAME_END_FADE_MS);
          });
      }),

      bus.on('tech:completed', p => {
        if (p.civId !== this.currentPlayerId) return;
        this.director.handleTechResearched();
      }),

      bus.on('wonder:legendary-completed', p => {
        if (p.civId !== this.currentPlayerId) return;
        this.director.handleWonderBuilt();
      }),

      bus.on('city:captured', p => {
        void this.playViewerStingerOncePerTurn(LOSS_SFX['city-lost'], p.previousOwner);
      }),

      // Spec 3: new stinger events
      bus.on('civ:eliminated', p => {
        if (p.eliminatedBy !== this.currentPlayerId) return;
        this.director.handleCivDefeated();
      }),

      // Spec 3: adaptive state events
      bus.on('faction:unrest-started', p => {
        this.director.handleUnrestStarted({ owner: p.owner });
      }),

      bus.on('faction:revolt-started', p => {
        this.director.handleRevoltStarted({ owner: p.owner });
      }),

      bus.on('faction:unrest-resolved', p => {
        this.director.handleUnrestResolved({ owner: p.owner });
      }),

      bus.on('civ:near-defeat', p => {
        this.director.handleNearDefeat({ civId: p.civId });
        void this.playViewerStingerOncePerTurn(LOSS_SFX['near-defeat'], p.civId);
      }),

      bus.on('civ:recovered-from-near-defeat', p => {
        this.director.handleRecoveredFromNearDefeat({ civId: p.civId });
      }),
    );
  }

  private canPlayViewerStinger(viewerId: string, expectedPlaythroughId?: string): boolean {
    const state = this.stateProvider?.();
    if (!state || viewerId !== this.currentPlayerId || state.currentPlayer !== viewerId) {
      return false;
    }
    if (expectedPlaythroughId !== undefined && state.playthroughId !== expectedPlaythroughId) {
      return false;
    }
    if (this.isPresentationSuppressed()) return false;
    if (
      !state.settings.soundEnabled
      || state.settings.stingerEnabled === false
      || (state.settings.stingerVolume ?? 1) <= 0
    ) {
      return false;
    }
    if (this.ctx.state !== 'running') return false;
    if (typeof document !== 'undefined') {
      if (document.hidden || document.visibilityState === 'hidden') return false;
    }
    return true;
  }

  private playStrategicWarning(viewerId: string, turn: number): void {
    const key = `${viewerId}:${turn}`;
    if (this.strategicWarningAudioKeys.has(key)) return;
    const state = this.stateProvider?.();
    const openingPlaythroughId = state?.playthroughId;
    if (!this.canPlayViewerStinger(viewerId, openingPlaythroughId)) return;
    this.strategicWarningAudioKeys.add(key);
    const era = state?.era ?? 1;
    this.director.handleStrategicWarning(
      era,
      () => this.canPlayViewerStinger(viewerId, openingPlaythroughId),
    );
  }

  private async tryResume(): Promise<boolean> {
    if (this.ctx.state === 'running') return true;
    if (this.ctx.state !== 'suspended') return false;
    try {
      await this.ctx.resume();
    } catch {
      return false;
    }
    return (this.ctx.state as AudioContextState) === 'running';
  }

  private resumeAndDisarmGestureOnSuccess(): void {
    const active = this.resumeListeners;
    void this.tryResume().then(resumed => {
      if (resumed && active !== null && this.resumeListeners === active) {
        this.disarmGestureResume();
      }
    });
  }

  private static readonly GESTURE_RESUME_EVENTS = ['pointerdown', 'keydown'] as const;

  private disarmGestureResume(): void {
    const active = this.resumeListeners;
    if (!active?.gestureHandler || typeof document === 'undefined') return;
    for (const eventName of AudioSystem.GESTURE_RESUME_EVENTS) {
      document.removeEventListener(eventName, active.gestureHandler);
    }
    active.gestureHandler = null;
  }

  private armIosResume(): void {
    if (typeof document === 'undefined' || this.resumeListeners !== null) return;

    // Existing visibilitychange handler covers iOS background/foreground resume.
    const visHandler = () => this.resumeAndDisarmGestureOnSuccess();
    document.addEventListener('visibilitychange', visHandler);

    // Gesture resume: AudioContext created before the first user interaction is
    // suspended by the browser. Keep retrying on pointerdown and keydown until
    // an awaited resume attempt confirms that the context is running (so
    // keyboard-only players also unlock audio, #1830).
    const gestureHandler = () => this.resumeAndDisarmGestureOnSuccess();
    for (const eventName of AudioSystem.GESTURE_RESUME_EVENTS) {
      document.addEventListener(eventName, gestureHandler);
    }
    this.resumeListeners = { visHandler, gestureHandler };
  }

  private disarmIosResume(): void {
    const active = this.resumeListeners;
    if (!active || typeof document === 'undefined') {
      this.resumeListeners = null;
      return;
    }
    document.removeEventListener('visibilitychange', active.visHandler);
    this.disarmGestureResume();
    this.resumeListeners = null;
  }

  private preloadSfx(): Promise<void> {
    return this.loader.prefetch(allSfxEntries().map(e => e.file));
  }

  private async preloadForEra(era: number, civType: string): Promise<void> {
    const requestId = ++this.loopLoadRequestId;
    const eraId = resolveEra(era);
    const family = getFamilyForCiv(civType);

    const baseEntry   = ERA_BASE[eraId];
    const accentEntry = ACCENT[family];
    // Preserve offline availability of war music without decoding an inaudible loop.
    void this.loader.prefetch([WAR_LAYER[eraId].file]);

    const [baseResult, accentResult] = await Promise.allSettled([
      this.baseTrack?.file === baseEntry.file ? Promise.resolve(null) : this.loader.getLoop(baseEntry),
      this.accentTrack?.file === accentEntry.file ? Promise.resolve(null) : this.loader.getLoop(accentEntry),
    ]);
    const base = baseResult.status === 'fulfilled' ? baseResult.value : null;
    const accent = accentResult.status === 'fulfilled' ? accentResult.value : null;
    if (requestId !== this.loopLoadRequestId) {
      // Superseded while loading: nothing was installed, so release what was prepared.
      if (base) discardLoopSource(base);
      if (accent) discardLoopSource(accent);
      return;
    }

    // Own only the active long tracks. The director alone owns adaptive layers.
    if (base) {
      this.baseTrack = { file: baseEntry.file };
      this.mixer.setBusSource('era', base, true, baseEntry.loop, 500);
    }
    if (accent) {
      this.accentTrack = { file: accentEntry.file };
      this.mixer.setBusSource('accent', accent, true, accentEntry.loop, 500);
    }
  }
}
