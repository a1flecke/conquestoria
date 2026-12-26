import type { LoopPoints } from './audio-catalog';
import { PreparedStreamedLoop, StreamedLoopPlayer } from './streamed-loop';
import { clamp } from '@/kernel/compare';

export type BusId = 'era' | 'accent' | 'adaptive' | 'stinger' | 'sfx';
export type SnapshotId =
  | 'silent'
  | 'peace'
  | 'beast-territory'
  | 'at-war'
  | 'unrest'
  | 'brink-of-defeat'
  | 'stinger-duck';

type MusicBusId = 'era' | 'accent' | 'adaptive' | 'stinger';

// Re-export for consumers that need the type without importing audio-catalog
export type { LoopPoints };

// Gain values per snapshot per music bus.
// stinger bus routes through stingerMasterGain → masterGain — its values here
//   control ducking; absolute stinger volume is set via setStingerVolume().
const SNAPSHOTS: Record<SnapshotId, Record<MusicBusId, number>> = {
  silent:             { era: 0.0, accent: 0.00, adaptive: 0.0, stinger: 0.0 },
  peace:              { era: 1.0, accent: 0.70, adaptive: 0.0, stinger: 1.0 },
  'beast-territory':  { era: 1.0, accent: 0.60, adaptive: 0.3, stinger: 1.0 },
  'at-war':           { era: 1.0, accent: 0.50, adaptive: 0.8, stinger: 1.0 },
  unrest:             { era: 1.0, accent: 0.55, adaptive: 0.5, stinger: 1.0 },
  'brink-of-defeat':  { era: 0.7, accent: 0.15, adaptive: 1.0, stinger: 1.0 },
  'stinger-duck':     { era: 0.5, accent: 0.35, adaptive: 0.4, stinger: 1.0 },
};

/** Whatever is playing on a bus: a buffer source node, or a streamed loop (both stop at a context time). */
type BusSource = AudioBufferSourceNode | StreamedLoopPlayer;

type ActiveBusSource =
  | { readonly kind: 'loop'; readonly source: BusSource; readonly gain: GainNode }
  | { readonly kind: 'oneshot'; readonly source: AudioBufferSourceNode };

interface BusState {
  snapshotGain: GainNode;
  active: ActiveBusSource | null;
}

interface ActiveAmbience {
  readonly source: AudioBufferSourceNode;
  readonly gain: GainNode;
}

export class AudioMixer {
  private musicBuses: Record<MusicBusId, BusState>;
  private sfxBus: BusState;
  private sources = new Map<AudioBufferSourceNode, () => void>();
  // Streamed loops (#1466) are released by their own `onended`; the mixer only has to be able to stop them all.
  private streams = new Set<StreamedLoopPlayer>();

  // Ambience uses sfxBus routing (unchanged from Spec 1)
  private ambienceGain: GainNode;
  private ambience: ActiveAmbience | null = null;

  // Gain hierarchy — see spec §4.1
  private masterGain: GainNode;         // era + accent + adaptive + stinger → destination
  private musicLayerGain: GainNode;     // era + accent + adaptive → masterGain
  private stingerMasterGain: GainNode;  // stinger → masterGain

  private currentMasterVolume = 1.0;
  private currentMusicVolume = 1.0;
  private musicEnabled = true;
  private currentSfxVolume = 1.0;
  private sfxEnabled = true;
  private currentStingerVolume = 1.0;
  private stingerEnabled = true;

  constructor(private ctx: AudioContext) {
    // masterGain → destination (covers era + accent + adaptive + stinger)
    this.masterGain = ctx.createGain();
    this.masterGain.gain.setValueAtTime(1.0, ctx.currentTime);
    this.masterGain.connect(ctx.destination);

    // musicLayerGain → masterGain (covers era + accent + adaptive only)
    this.musicLayerGain = ctx.createGain();
    this.musicLayerGain.gain.setValueAtTime(1.0, ctx.currentTime);
    this.musicLayerGain.connect(this.masterGain);

    // stingerMasterGain → masterGain (stinger bus; independent volume control)
    this.stingerMasterGain = ctx.createGain();
    this.stingerMasterGain.gain.setValueAtTime(1.0, ctx.currentTime);
    this.stingerMasterGain.connect(this.masterGain);

    const makeMusicBus = (parent: AudioNode): BusState => {
      const g = ctx.createGain();
      g.gain.setValueAtTime(0, ctx.currentTime);
      g.connect(parent);
      return { snapshotGain: g, active: null };
    };

    this.musicBuses = {
      era:      makeMusicBus(this.musicLayerGain),
      accent:   makeMusicBus(this.musicLayerGain),
      adaptive: makeMusicBus(this.musicLayerGain),
      stinger:  makeMusicBus(this.stingerMasterGain),
    };

    // SFX bus → destination (unchanged — bypasses all music gain nodes)
    const sfxGain = ctx.createGain();
    sfxGain.gain.setValueAtTime(1.0, ctx.currentTime);
    sfxGain.connect(ctx.destination);
    this.sfxBus = { snapshotGain: sfxGain, active: null };

    // Ambience routes through sfxBus
    this.ambienceGain = ctx.createGain();
    this.ambienceGain.gain.setValueAtTime(1.0, ctx.currentTime);
    this.ambienceGain.connect(this.sfxBus.snapshotGain);
  }

  private getBus(id: BusId): BusState {
    return id === 'sfx' ? this.sfxBus : this.musicBuses[id];
  }

  private trackSource(source: AudioBufferSourceNode, gain: GainNode | null, ended: () => void): void {
    const release = (): void => {
      if (!this.sources.delete(source)) return;
      source.onended = null;
      source.disconnect();
      source.buffer = null;
      gain?.disconnect();
      ended();
    };
    this.sources.set(source, release);
    source.onended = release;
  }

  private safeStopSource(source: Pick<AudioBufferSourceNode, 'stop'>, when: number): void {
    try {
      source.stop(when);
    } catch {
      // Source may have already ended before its onended callback ran.
    }
  }

  /**
   * Starts a looping source on a bus, crossfading from whatever it replaces; `null` fades the bus out.
   * A `PreparedStreamedLoop` (#1466) plays through small decoded windows and loops at its own `loopEnd`; a buffer
   * loops with `loopPoints`. Both go through the same gain ramps, so crossfades are identical.
   */
  setBusSource(
    bus: BusId,
    source: AudioBuffer | PreparedStreamedLoop | null,
    loop: boolean,
    loopPoints: LoopPoints | null,
    fadeMs: number,
  ): void {
    const b = this.getBus(bus);
    const fadeS = fadeMs / 1000;
    const now = this.ctx.currentTime;

    // Fade out and stop the existing source if any
    if (b.active) {
      const old = b.active;
      b.active = null;
      const stopAt = now + Math.max(fadeS, 0.001);
      if (old.kind === 'loop') {
        old.gain.gain.cancelScheduledValues(now);
        old.gain.gain.setValueAtTime(old.gain.gain.value, now);
        old.gain.gain.linearRampToValueAtTime(0, stopAt);
      }
      this.safeStopSource(old.source, stopAt);
    }

    if (!source) return;

    const srcGain = this.ctx.createGain();
    srcGain.gain.setValueAtTime(0, now);
    srcGain.gain.linearRampToValueAtTime(1, now + Math.max(fadeS, 0.001));
    srcGain.connect(b.snapshotGain);

    if (source instanceof PreparedStreamedLoop) {
      const player = source.createPlayer(srcGain);
      b.active = { kind: 'loop', source: player, gain: srcGain };
      this.streams.add(player);
      player.onended = () => {
        this.streams.delete(player);
        srcGain.disconnect();
        if (b.active?.source === player) b.active = null;
      };
      try {
        player.start();
      } catch {
        player.dispose();
      }
      return;
    }

    const src = this.ctx.createBufferSource();
    src.buffer = source;
    src.loop = loop;
    if (loop && loopPoints) {
      src.loopStart = loopPoints.loopStart;
      src.loopEnd = loopPoints.loopEnd;
    }
    src.connect(srcGain);
    b.active = { kind: 'loop', source: src, gain: srcGain };
    this.trackSource(src, srcGain, () => {
      if (b.active?.source === src) b.active = null;
    });
    try {
      src.start();
    } catch {
      this.sources.get(src)?.();
    }
  }

  playOneShot(bus: BusId, buffer: AudioBuffer): Promise<void> {
    return new Promise<void>(resolve => {
      const b = this.getBus(bus);

      // Cross-cut an existing source if one is playing (D-A9: 200ms cross-cut)
      if (b.active) {
        const old = b.active;
        b.active = null;
        this.safeStopSource(old.source, this.ctx.currentTime + 0.2);
      }

      const src = this.ctx.createBufferSource();
      src.buffer = buffer;
      src.loop = false;
      src.connect(b.snapshotGain);
      b.active = { kind: 'oneshot', source: src };
      this.trackSource(src, null, () => {
        if (b.active?.source === src) b.active = null;
        resolve();
      });
      try {
        src.start();
      } catch {
        this.sources.get(src)?.();
      }
    });
  }

  stopStinger(): void {
    const b = this.getBus('stinger');
    if (!b.active) return;
    const old = b.active;
    b.active = null;
    this.safeStopSource(old.source, this.ctx.currentTime);
  }

  setAmbienceLoop(
    buffer: AudioBuffer | null,
    loopPoints: LoopPoints | null,
    fadeMs: number,
    gain = 0.35,
  ): void {
    const fadeS = Math.max(fadeMs / 1000, 0.001);
    const now = this.ctx.currentTime;

    if (this.ambience) {
      const old = this.ambience;
      this.ambience = null;
      old.gain.gain.cancelScheduledValues(now);
      old.gain.gain.setValueAtTime(old.gain.gain.value, now);
      old.gain.gain.linearRampToValueAtTime(0, now + fadeS);
      this.safeStopSource(old.source, now + fadeS);
    }

    if (!buffer) return;

    const targetGain = clamp(gain, 0, 1);
    const sourceGain = this.ctx.createGain();
    sourceGain.gain.setValueAtTime(0, now);
    sourceGain.gain.linearRampToValueAtTime(targetGain, now + fadeS);
    sourceGain.connect(this.ambienceGain);

    const source = this.ctx.createBufferSource();
    source.buffer = buffer;
    source.loop = true;
    if (loopPoints) {
      source.loopStart = loopPoints.loopStart;
      source.loopEnd = loopPoints.loopEnd;
    }
    source.connect(sourceGain);
    this.ambience = { source, gain: sourceGain };
    this.trackSource(source, sourceGain, () => {
      if (this.ambience?.source === source) {
        this.ambience = null;
      }
    });
    try {
      source.start();
    } catch {
      this.sources.get(source)?.();
    }
  }

  stopAmbience(fadeMs = 500): void {
    this.setAmbienceLoop(null, null, fadeMs);
  }

  setSnapshot(id: SnapshotId, fadeMs: number): void {
    const now = this.ctx.currentTime;
    const preset = SNAPSHOTS[id];
    for (const [busId, target] of Object.entries(preset) as [MusicBusId, number][]) {
      const gain = this.musicBuses[busId].snapshotGain.gain;
      gain.cancelScheduledValues(now);
      if (fadeMs === 0) {
        gain.setValueAtTime(target, now);
      } else {
        gain.setValueAtTime(gain.value, now);
        gain.linearRampToValueAtTime(target, now + fadeMs / 1000);
      }
    }
  }

  // --- Master volume (covers era + accent + adaptive + stinger; NOT SFX) ---
  setMasterVolume(v: number, fadeMs = 0): void {
    this.currentMasterVolume = clamp(v, 0, 1);
    const now = this.ctx.currentTime;
    const perceptual = this.currentMasterVolume * this.currentMasterVolume;
    const gain = this.masterGain.gain;
    gain.cancelScheduledValues(now);
    if (fadeMs === 0) {
      gain.setValueAtTime(perceptual, now);
    } else {
      gain.setValueAtTime(gain.value, now);
      gain.linearRampToValueAtTime(perceptual, now + fadeMs / 1000);
    }
  }

  // --- Music layer (era + accent + adaptive only) ---
  setMusicVolume(v: number): void {
    this.currentMusicVolume = clamp(v, 0, 1);
    if (this.musicEnabled) {
      const perceptual = this.currentMusicVolume * this.currentMusicVolume;
      this.musicLayerGain.gain.setValueAtTime(perceptual, this.ctx.currentTime);
    }
  }

  setMusicEnabled(enabled: boolean): void {
    this.musicEnabled = enabled;
    const now = this.ctx.currentTime;
    // M-2: cancel any in-flight ramp before overriding
    this.musicLayerGain.gain.cancelScheduledValues(now);
    if (enabled) {
      const perceptual = this.currentMusicVolume * this.currentMusicVolume;
      this.musicLayerGain.gain.setValueAtTime(perceptual, now);
    } else {
      this.musicLayerGain.gain.setValueAtTime(0, now);
    }
  }

  // --- Stinger volume (independent of music layer) ---
  setStingerVolume(v: number): void {
    this.currentStingerVolume = clamp(v, 0, 1);
    if (this.stingerEnabled) {
      const perceptual = this.currentStingerVolume * this.currentStingerVolume;
      this.stingerMasterGain.gain.setValueAtTime(perceptual, this.ctx.currentTime);
    }
  }

  setStingerEnabled(enabled: boolean): void {
    this.stingerEnabled = enabled;
    const now = this.ctx.currentTime;
    // Cancel any in-flight ramp before overriding (mirrors setMusicEnabled M-2 contract)
    this.stingerMasterGain.gain.cancelScheduledValues(now);
    if (enabled) {
      const perceptual = this.currentStingerVolume * this.currentStingerVolume;
      this.stingerMasterGain.gain.setValueAtTime(perceptual, now);
    } else {
      this.stingerMasterGain.gain.setValueAtTime(0, now);
    }
  }

  // --- SFX (unchanged routing from Spec 1) ---
  setSfxEnabled(enabled: boolean): void {
    this.sfxEnabled = enabled;
    const now = this.ctx.currentTime;
    if (enabled) {
      const perceptual = this.currentSfxVolume * this.currentSfxVolume;
      this.sfxBus.snapshotGain.gain.setValueAtTime(perceptual, now);
    } else {
      this.sfxBus.snapshotGain.gain.setValueAtTime(0, now);
    }
  }

  setSfxVolume(v: number): void {
    this.currentSfxVolume = clamp(v, 0, 1);
    if (this.sfxEnabled) {
      const perceptual = this.currentSfxVolume * this.currentSfxVolume;
      this.sfxBus.snapshotGain.gain.setValueAtTime(perceptual, this.ctx.currentTime);
    }
  }

  getSfxRoutingNode(): AudioNode {
    return this.sfxBus.snapshotGain;
  }

  dispose(): void {
    for (const player of [...this.streams]) player.dispose();
    this.streams.clear();
    for (const [source, release] of [...this.sources]) {
      try { source.stop(); } catch { /* Already ended; still release its graph. */ }
      finally { release(); }
    }
  }
}
