import type { AudioMixer, SnapshotId } from './audio-mixer';
import { discardLoopSource, type AudioLoader } from './audio-loader';
import type { WorldAge } from '@/systems/era-types';
import { STINGER, UNREST_LAYER, DEFEAT_LAYER, WAR_LAYER, BEAST_TERRITORY_LAYER, resolveEra, type TrackEntry } from './audio-catalog';

export interface WarDeclaredPayload {
  aggressor: string;
  defender: string;
  opponentKind: 'major' | 'minor' | 'barbarian';
}

export interface PeaceSignedPayload {
  remainingWars: number;
}

export interface EraAdvancedPayload {
  /** World Age by construction (turn-manager's world-age check or the stored state.era). */
  era: WorldAge;
  civType: string;
}

export interface CityFoundedPayload {
  civType: string;
}

// Extended for Spec 3 — includes authoritative hot-seat audio state
export interface PlayerChangedPayload {
  civId: string;   // civ ID (e.g. 'player', 'cpu-1') — used to filter mid-game events
  civType: string; // civ type (e.g. 'rome') — used for accent/era track selection
  /** World Age by construction (the handoff snapshot reads state.era). */
  era: WorldAge;
  atWar: boolean;
  unrestCityCount: number;
  nearDefeat: boolean;
  inBeastTerritory: boolean;
}

export interface GameEndedPayload {
  outcome: 'victory' | 'defeat' | 'tie';
}

// Used by unrest + revolt handlers — same counter, same logic
export interface UnrestChangedPayload {
  owner: string; // civ ID — handler no-ops if this doesn't match currentCivId
}

export interface CivNearDefeatPayload {
  civId: string;
}

const CROSSFADE_MS = 2000;
const STINGER_DUCK_FADE_MS = 100;
const STINGER_RESTORE_MS = 1000;
export const GAME_END_FADE_MS = 1500;
const ADAPTIVE_CROSSFADE_MS = 2000;

type AdaptiveTrackState =
  | { readonly kind: 'idle' }
  | {
      readonly kind: 'loading';
      readonly requestedFile: string;
      readonly installedFile: string | null;
      readonly requestId: number;
    }
  | { readonly kind: 'playing'; readonly file: string };

export class MusicDirector {
  // Adaptive state flags — authoritative source of current music state
  private atWar = false;
  private nearDefeat = false;
  private beastTerritory = false;
  private crisisActiveForCurrentPlayer = false;
  private unrestCityCount = 0;
  private currentCivId = '';
  private currentEra = 1;
  private generation = 0;
  private nextAdaptiveRequestId = 0;
  private nextStingerId = 0;
  private activeStingerId: number | null = null;
  private adaptive: AdaptiveTrackState = { kind: 'idle' };

  /**
   * Resolves when the current stinger (if any) completes.
   * Public: exposed for stinger-sequencing tests.
   * Starts as Promise.resolve() — always safe to await.
   */
  public currentStingerPromise: Promise<void> = Promise.resolve();

  constructor(
    private readonly mixer: Pick<AudioMixer, 'setSnapshot' | 'playOneShot' | 'setBusSource'>,
    private readonly loader: Pick<AudioLoader, 'get' | 'getLoop'>,
  ) {}

  /**
   * Priority: brink-of-defeat > at-war > unrest > beast-territory > peace
   * Public: exposed for snapshot-priority tests.
   */
  public resolveSnapshot(): SnapshotId {
    if (this.nearDefeat)      return 'brink-of-defeat';
    if (this.atWar)           return 'at-war';
    if (this.unrestCityCount > 0 || this.crisisActiveForCurrentPlayer) return 'unrest';
    if (this.beastTerritory)  return 'beast-territory';
    return 'peace';
  }

  private currentAdaptiveFile(): string | null {
    switch (this.adaptive.kind) {
      case 'idle': return null;
      case 'loading': return this.adaptive.requestedFile;
      case 'playing': return this.adaptive.file;
    }
  }

  private installedAdaptiveFile(): string | null {
    switch (this.adaptive.kind) {
      case 'idle': return null;
      case 'loading': return this.adaptive.installedFile;
      case 'playing': return this.adaptive.file;
    }
  }

  private cancelInFlightAdaptiveLoad(): void {
    const installed = this.installedAdaptiveFile();
    this.adaptive = installed !== null ? { kind: 'playing', file: installed } : { kind: 'idle' };
  }

  private applySnapshot(fadeMs = CROSSFADE_MS): void {
    this.mixer.setSnapshot(this.resolveSnapshot(), fadeMs);
    this.updateAdaptiveBusSource();
  }

  private resolveAdaptiveEntry(): TrackEntry | null {
    const era = resolveEra(this.currentEra);
    const snapshot = this.resolveSnapshot();
    if (snapshot === 'unrest') return UNREST_LAYER[era];
    if (snapshot === 'at-war') return WAR_LAYER[era];
    if (snapshot === 'brink-of-defeat') return DEFEAT_LAYER[era];
    if (snapshot === 'beast-territory') return BEAST_TERRITORY_LAYER;
    return null;
  }

  /** Switch the Adaptive bus source to match the resolved snapshot. */
  private updateAdaptiveBusSource(): void {
    const entry = this.resolveAdaptiveEntry();
    const file = entry?.file ?? null;
    if (file === this.currentAdaptiveFile()) return;
    if (entry) {
      const captured = entry;
      const requestId = ++this.nextAdaptiveRequestId;
      this.adaptive = {
        kind: 'loading',
        requestedFile: captured.file,
        installedFile: this.installedAdaptiveFile(),
        requestId,
      };
      void this.loader.getLoop(captured).then(source => {
        // Stale-check: if the desired adaptive file changed while the load was in flight, skip the swap.
        // Comparing the desired entry file (rather than era alone) preserves era-invariant tracks such as
        // beast-territory when an era advances mid-load.
        if (
          this.adaptive.kind !== 'loading'
          || this.adaptive.requestId !== requestId
          || this.resolveAdaptiveEntry()?.file !== captured.file
        ) {
          if (this.adaptive.kind === 'loading' && this.adaptive.requestId === requestId) {
            this.cancelInFlightAdaptiveLoad();
          }
          discardLoopSource(source);
          return;
        }
        this.mixer.setBusSource('adaptive', source, true, captured.loop, ADAPTIVE_CROSSFADE_MS);
        this.adaptive = { kind: 'playing', file: captured.file };
      }).catch(() => {
        if (this.adaptive.kind === 'loading' && this.adaptive.requestId === requestId) {
          this.cancelInFlightAdaptiveLoad();
        }
      });
    } else {
      // peace/silent — silence adaptive bus (snapshot gain is 0 anyway, but
      // clearing the source prevents an inaudible buffer playing in the background)
      this.adaptive = { kind: 'idle' };
      this.mixer.setBusSource('adaptive', null, false, null, ADAPTIVE_CROSSFADE_MS);
    }
  }

  initPeaceSnapshot(): void {
    this.mixer.setSnapshot('peace', 0);
  }

  handleEraAdvanced(p: EraAdvancedPayload): void {
    this.generation += 1;
    this.currentEra = p.era;
    this.applySnapshot(CROSSFADE_MS);
    // Chain transition-cue → era-advance stingers sequentially
    const generation = this.generation;
    this.currentStingerPromise = this.playStingerWithDuck(STINGER.eraTransitionCue[resolveEra(p.era)].file)
      .catch(() => {})
      .then(() => {
        if (generation === this.generation) {
          return this.playStingerWithDuck(STINGER.eraAdvance[resolveEra(p.era)].file).catch(() => {});
        }
      });
  }

  handleStrategicWarning(
    era: number,
    canPlay: () => boolean = () => true,
  ): void {
    if (!canPlay()) return;
    this.currentEra = era;
    this.currentStingerPromise = this.playStingerWithDuck(
      STINGER.eraTransitionCue[resolveEra(era)].file,
      canPlay,
    );
  }

  handleWarDeclared(_p: WarDeclaredPayload): void {
    this.atWar = true;
    this.applySnapshot(CROSSFADE_MS);
    this.currentStingerPromise = this.playStingerWithDuck(STINGER.warDeclared.file);
  }

  handlePeaceSigned(p: PeaceSignedPayload): void {
    if (p.remainingWars > 0) return;
    this.atWar = false;
    // Do NOT call applySnapshot() here — playStingerWithDuck() calls setSnapshot('stinger-duck')
    // immediately, then restores to resolveSnapshot() (now 'peace') after the stinger.
    // Calling applySnapshot() before the stinger would start a peace crossfade that immediately
    // conflicts with the stinger-duck, causing an audible glitch.
    this.currentStingerPromise = this.playStingerWithDuck(STINGER.peaceSigned.file);
  }

  handleCityFounded(_p: CityFoundedPayload): void {
    this.currentStingerPromise = this.playStingerWithDuck(STINGER.cityFounded.file);
  }

  handleWonderBuilt(): void {
    this.currentStingerPromise = this.playStingerWithDuck(STINGER.wonderBuilt.file);
  }

  handleTechResearched(): void {
    this.currentStingerPromise = this.playStingerWithDuck(STINGER.techResearched.file);
  }

  handleCivDefeated(): void {
    this.currentStingerPromise = this.playStingerWithDuck(STINGER.civDefeated.file);
  }

  handleUnrestStarted(p: UnrestChangedPayload): void {
    if (p.owner !== this.currentCivId) return;
    this.unrestCityCount++;
    this.applySnapshot(CROSSFADE_MS);
  }

  // faction:revolt-started increments the same counter —
  // revolt is a more severe form of unrest, treated identically for music purposes.
  handleRevoltStarted(p: UnrestChangedPayload): void {
    this.handleUnrestStarted(p);
  }

  handleUnrestResolved(p: UnrestChangedPayload): void {
    if (p.owner !== this.currentCivId) return;
    this.unrestCityCount = Math.max(0, this.unrestCityCount - 1);
    this.applySnapshot(CROSSFADE_MS);
  }

  /** Keyed to the current player only — never reveals another player's hidden crisis. */
  setCrisisActiveForCurrentPlayer(active: boolean, fadeMs = CROSSFADE_MS): void {
    this.crisisActiveForCurrentPlayer = active;
    this.applySnapshot(fadeMs);
  }

  handleNearDefeat(p: CivNearDefeatPayload): void {
    if (p.civId !== this.currentCivId) return;
    this.nearDefeat = true;
    this.applySnapshot(CROSSFADE_MS);
  }

  handleRecoveredFromNearDefeat(p: CivNearDefeatPayload): void {
    if (p.civId !== this.currentCivId) return;
    this.nearDefeat = false;
    this.applySnapshot(CROSSFADE_MS);
  }

  handlePlayerChanged(p: PlayerChangedPayload, fadeMs = CROSSFADE_MS): void {
    this.generation += 1;
    this.activeStingerId = null;
    this.cancelInFlightAdaptiveLoad();
    this.currentCivId = p.civId;
    this.currentEra = p.era;
    // Reset all flags from the authoritative payload — prevents hot-seat drift
    this.atWar = p.atWar;
    this.unrestCityCount = p.unrestCityCount;
    this.nearDefeat = p.nearDefeat;
    this.beastTerritory = p.inBeastTerritory;
    this.crisisActiveForCurrentPlayer = false; // main.ts recomputes and re-sets per the new currentPlayer
    this.applySnapshot(fadeMs);
  }

  /**
   * Returns a Promise that resolves after the stinger + post-stinger silence fade.
   * IMPORTANT: deliberately calls setSnapshot('silent') after stinger, NOT resolveSnapshot()
   * — the game is over; the music loop must not resume.
   */
  handleGameEnded(p: GameEndedPayload): Promise<void> {
    const generation = ++this.generation;
    this.activeStingerId = null;
    this.cancelInFlightAdaptiveLoad();
    const stingerFile = p.outcome === 'victory' ? STINGER.victory.file : STINGER.defeat.file;
    this.mixer.setSnapshot('stinger-duck', STINGER_DUCK_FADE_MS);
    this.currentStingerPromise = this.loader.get(stingerFile)
      .then(buffer => {
        if (generation === this.generation) return this.mixer.playOneShot('stinger', buffer);
      })
      .catch(() => {})
      .then(() => {
        if (generation !== this.generation) return;
        this.mixer.setSnapshot('silent', GAME_END_FADE_MS);
        this.mixer.setBusSource('adaptive', null, false, null, GAME_END_FADE_MS);
        this.adaptive = { kind: 'idle' };
      });
    return this.currentStingerPromise;
  }

  async playStingerWithDuck(
    path: string,
    canPlay: () => boolean = () => true,
  ): Promise<void> {
    if (!canPlay()) return;
    const generation = this.generation;
    const stingerId = ++this.nextStingerId;
    this.activeStingerId = stingerId;
    this.mixer.setSnapshot('stinger-duck', STINGER_DUCK_FADE_MS);
    try {
      const buffer = await this.loader.get(path);
      if (generation !== this.generation || this.activeStingerId !== stingerId) return;
      if (!canPlay()) return;
      await this.mixer.playOneShot('stinger', buffer);
    } finally {
      if (generation === this.generation && this.activeStingerId === stingerId) {
        this.activeStingerId = null;
        this.applySnapshot(STINGER_RESTORE_MS);
      }
    }
  }

  dispose(): void {
    this.generation += 1;
    this.activeStingerId = null;
    this.adaptive = { kind: 'idle' };
  }
}
