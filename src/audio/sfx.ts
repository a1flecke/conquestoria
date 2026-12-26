import type { AudioMixer } from './audio-mixer';
import type { AudioLoader } from './audio-loader';
import { TRANSPORT_SFX } from './sfx-catalog';

type SfxOutputTarget =
  | { readonly kind: 'uninitialized' }
  | { readonly kind: 'default-context'; readonly context: AudioContext }
  | { readonly kind: 'routed'; readonly context: AudioContext; readonly destination: AudioNode };

interface ActiveSfxComponents {
  readonly generation: number;
  readonly mixer: AudioMixer;
  readonly loader: AudioLoader;
  readonly isPresentationSuppressed: () => boolean;
}

let outputTarget: SfxOutputTarget = { kind: 'uninitialized' };
let activeComponents: ActiveSfxComponents | null = null;
let nextRoutingGeneration = 0;
const pendingToneTimers = new Set<ReturnType<typeof setTimeout>>();

function clearPendingToneTimers(): void {
  for (const timer of pendingToneTimers) {
    clearTimeout(timer);
  }
  pendingToneTimers.clear();
}

function isPresentationSuppressed(): boolean {
  return activeComponents?.isPresentationSuppressed() ?? false;
}

export function routeSfxThrough(node: AudioNode): void {
  outputTarget = {
    kind: 'routed',
    context: node.context as AudioContext,
    destination: node,
  };
}

/**
 * Wire OGG-backed load/unload sounds. Call from AudioSystem.start() after
 * the mixer and loader are initialised so real files play instead of oscillator fallbacks.
 */
export function routeSfxComponents(
  mixer: AudioMixer,
  loader: AudioLoader,
  isSuppressed: () => boolean = () => false,
): () => void {
  clearPendingToneTimers();
  const generation = ++nextRoutingGeneration;
  activeComponents = {
    generation,
    mixer,
    loader,
    isPresentationSuppressed: isSuppressed,
  };
  return () => {
    if (activeComponents?.generation !== generation) return;
    clearPendingToneTimers();
    activeComponents = null;
    if (outputTarget.kind === 'routed' && outputTarget.destination === mixer.getSfxRoutingNode()) {
      outputTarget = { kind: 'uninitialized' };
    }
  };
}

function playTransportFile(path: string): void {
  const routed = activeComponents;
  if (!routed) return;
  void routed.loader.get(path)
    .then(buffer => {
      if (activeComponents?.generation === routed.generation && !routed.isPresentationSuppressed()) {
        return routed.mixer.playOneShot('sfx', buffer);
      }
    })
    .catch(() => {});
}

function getOutput(): { context: AudioContext; destination: AudioNode } {
  if (outputTarget.kind === 'uninitialized') {
    const context = new AudioContext();
    outputTarget = { kind: 'default-context', context };
    return { context, destination: context.destination };
  }
  if (outputTarget.kind === 'routed') {
    return { context: outputTarget.context, destination: outputTarget.destination };
  }
  return { context: outputTarget.context, destination: outputTarget.context.destination };
}

function playTone(frequency: number, duration: number, volume: number, type: OscillatorType = 'sine'): void {
  if (isPresentationSuppressed()) return;
  try {
    const { context: ctx, destination } = getOutput();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.type = type;
    osc.frequency.setValueAtTime(frequency, ctx.currentTime);
    gain.gain.setValueAtTime(volume, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + duration);

    osc.connect(gain);
    gain.connect(destination);
    osc.start();
    osc.stop(ctx.currentTime + duration);
  } catch {
    // Audio context may not be available
  }
}

function scheduleTone(delayMs: number, play: () => void): void {
  if (isPresentationSuppressed()) return;
  const generation = activeComponents?.generation ?? null;
  const timer = setTimeout(() => {
    pendingToneTimers.delete(timer);
    if (generation !== null && activeComponents?.generation !== generation) return;
    play();
  }, delayMs);
  pendingToneTimers.add(timer);
}

export const SFX = {
  tap: () => playTone(800, 0.05, 0.15),
  select: () => playTone(600, 0.08, 0.2, 'triangle'),
  endTurn: () => {
    playTone(523, 0.1, 0.15);
    scheduleTone(100, () => playTone(659, 0.1, 0.15));
    scheduleTone(200, () => playTone(784, 0.15, 0.15));
  },
  foundCity: () => {
    playTone(523, 0.15, 0.2);
    scheduleTone(150, () => playTone(659, 0.15, 0.2));
    scheduleTone(300, () => playTone(784, 0.2, 0.25));
    scheduleTone(450, () => playTone(1047, 0.3, 0.2));
  },
  combat: () => {
    playTone(200, 0.1, 0.3, 'sawtooth');
    scheduleTone(100, () => playTone(150, 0.15, 0.25, 'sawtooth'));
  },
  // #545 MR4: a strategic strike is the most consequential single action in
  // the game -- deliberately deeper, longer, and more layered than `combat`
  // above (three descending, overlapping low tones rather than two quick
  // ones) so it reads as a distinct, weightier event. Pure oscillator
  // synthesis, same as every other entry here -- no asset file, no
  // licensing surface.
  strategicStrike: () => {
    playTone(90, 0.6, 0.35, 'square');
    scheduleTone(90, () => playTone(65, 0.8, 0.3, 'sawtooth'));
    scheduleTone(220, () => playTone(45, 1.1, 0.28, 'square'));
  },
  // #974: bombardment is a stand-off action repeated across a multi-turn siege, so it reads
  // as a duller, more distant thud than `combat`'s sharp exchange -- distinguishable at a
  // glance by ear when a Hold Siege order fires on its own during turn processing. Pure
  // oscillator synthesis like every other entry, no asset file.
  bombard: () => {
    playTone(110, 0.25, 0.25, 'square');
    scheduleTone(120, () => playTone(80, 0.35, 0.2, 'sawtooth'));
  },
  research: () => {
    playTone(880, 0.1, 0.15);
    scheduleTone(80, () => playTone(1100, 0.1, 0.15));
    scheduleTone(160, () => playTone(1320, 0.2, 0.2));
  },
  notification: () => playTone(700, 0.1, 0.1, 'triangle'),
  error: () => playTone(200, 0.2, 0.15, 'square'),
  airRebase: () => {
    playTone(420, 0.08, 0.12, 'triangle');
    scheduleTone(70, () => playTone(620, 0.12, 0.12, 'triangle'));
  },
  airScramble: () => {
    playTone(280, 0.08, 0.14, 'sawtooth');
    scheduleTone(60, () => playTone(460, 0.14, 0.14, 'sawtooth'));
  },
  airRecon: () => {
    playTone(740, 0.08, 0.1, 'sine');
    scheduleTone(90, () => playTone(960, 0.14, 0.1, 'sine'));
  },
  airBaseLoss: () => {
    playTone(320, 0.12, 0.15, 'square');
    scheduleTone(100, () => playTone(180, 0.18, 0.13, 'square'));
  },
  nationalProjectBuilt: () => {
    playTone(523, 0.12, 0.2);
    scheduleTone(120, () => playTone(659, 0.12, 0.2));
    scheduleTone(240, () => playTone(784, 0.2, 0.25));
    scheduleTone(360, () => playTone(1047, 0.25, 0.2));
  },
  nationalProjectExpired: () => {
    playTone(523, 0.15, 0.2);
    scheduleTone(150, () => playTone(415, 0.15, 0.2));
    scheduleTone(300, () => playTone(349, 0.25, 0.15));
  },
  transportLoad: () => {
    if (isPresentationSuppressed()) return;
    if (activeComponents) {
      playTransportFile(TRANSPORT_SFX.load.file);
    } else {
      playTone(330, 0.08, 0.12, 'triangle');
      scheduleTone(80, () => playTone(440, 0.1, 0.12, 'triangle'));
    }
  },
  transportUnload: () => {
    if (isPresentationSuppressed()) return;
    if (activeComponents) {
      playTransportFile(TRANSPORT_SFX.unload.file);
    } else {
      playTone(440, 0.08, 0.12, 'triangle');
      scheduleTone(80, () => playTone(330, 0.1, 0.12, 'triangle'));
    }
  },

  seaHorn: () => {
    if (isPresentationSuppressed()) return;
    try {
      const { context: ctx, destination } = getOutput();
      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(55, now);
      osc.frequency.linearRampToValueAtTime(45, now + 1.2);
      gain.gain.setValueAtTime(0, now);
      gain.gain.linearRampToValueAtTime(0.5, now + 0.2);
      gain.gain.setValueAtTime(0.5, now + 0.8);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 1.5);
      osc.connect(gain);
      gain.connect(destination);
      osc.start(now);
      osc.stop(now + 1.5);
    } catch { /* audio unavailable */ }
  },

  piratePlunder: () => {
    if (isPresentationSuppressed()) return;
    try {
      const { context: ctx, destination } = getOutput();
      const now = ctx.currentTime;
      // White noise burst (impact)
      const bufferSize = Math.floor(ctx.sampleRate * 0.08);
      const buffer = ctx.createBuffer(1, bufferSize, ctx.sampleRate);
      const data = buffer.getChannelData(0);
      let noiseSeed = 42;
      for (let i = 0; i < bufferSize; i++) {
        noiseSeed = (noiseSeed * 1664525 + 1013904223) & 0xffffffff;
        data[i] = (noiseSeed / 0x80000000) - 1;
      }
      const noise = ctx.createBufferSource();
      noise.buffer = buffer;
      const noiseGain = ctx.createGain();
      noiseGain.gain.setValueAtTime(0.7, now);
      noiseGain.gain.exponentialRampToValueAtTime(0.001, now + 0.08);
      noise.connect(noiseGain);
      noiseGain.connect(destination);
      noise.start(now);

      // Rising sine sweep
      const sweep = ctx.createOscillator();
      const sweepGain = ctx.createGain();
      sweep.type = 'sine';
      sweep.frequency.setValueAtTime(200, now + 0.08);
      sweep.frequency.linearRampToValueAtTime(800, now + 0.4);
      sweepGain.gain.setValueAtTime(0.3, now + 0.08);
      sweepGain.gain.exponentialRampToValueAtTime(0.001, now + 0.5);
      sweep.connect(sweepGain);
      sweepGain.connect(destination);
      sweep.start(now + 0.08);
      sweep.stop(now + 0.5);
    } catch { /* audio unavailable */ }
  },

  pirateDestroyed: () => {
    if (isPresentationSuppressed()) return;
    try {
      const { context: ctx, destination } = getOutput();
      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'square';
      osc.frequency.setValueAtTime(220, now);
      osc.frequency.exponentialRampToValueAtTime(55, now + 0.5);
      gain.gain.setValueAtTime(0.4, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.6);
      osc.connect(gain);
      gain.connect(destination);
      osc.start(now);
      osc.stop(now + 0.6);
    } catch { /* audio unavailable */ }
  },

  barbarianResurgence: () => {
    if (isPresentationSuppressed()) return;
    try {
      const { context: ctx, destination } = getOutput();
      const now = ctx.currentTime;
      const filter = ctx.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.setValueAtTime(300, now);
      filter.connect(destination);

      for (const [freq, detune] of [[80, 0], [120, 3]] as const) {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(freq, now);
        osc.detune.setValueAtTime(detune, now);
        gain.gain.setValueAtTime(0, now);
        gain.gain.linearRampToValueAtTime(0.6, now + 0.3);
        gain.gain.setValueAtTime(0.6, now + 0.5);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 1.3);
        osc.connect(gain);
        gain.connect(filter);
        osc.start(now);
        osc.stop(now + 1.3);
      }
    } catch { /* audio unavailable */ }
  },
};
