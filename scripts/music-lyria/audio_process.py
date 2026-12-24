"""Turn a generated take into a game-ready loop or stinger, and measure it."""

from __future__ import annotations

import re
import subprocess
from dataclasses import dataclass
from pathlib import Path

import numpy as np

RATE = 44100
CROSSFADE_S = 0.5
LONG_CROSSFADE_S = 3.5  # for music that never repeats closely enough; must stay below MATCH_WINDOW_S
WEAK_SEAM = 0.6
TRUE_PEAK_MAX_DB = -1.0
SAMPLE_PEAK_TARGET_DB = -1.5
MATCH_WINDOW_S = 4.0
FRAME = RATE // 50  # 20 ms analysis hop
BANDS = 40
LENGTH_BONUS = 0.15  # among similar matches prefer the longer loop, which repeats less often


class AudioError(RuntimeError):
    """The audio could not be decoded, looped or encoded."""


@dataclass(frozen=True)
class Loop:
    start: int  # first sample of the loop
    end: int  # one past its last sample
    similarity: float

    @property
    def crossfade_s(self) -> float:
        return LONG_CROSSFADE_S if self.similarity < WEAK_SEAM else CROSSFADE_S


def _ffmpeg(args: list[str], stdin: bytes | None = None) -> subprocess.CompletedProcess:
    proc = subprocess.run(['ffmpeg', '-hide_banner', '-nostats', *args], input=stdin, capture_output=True)
    if proc.returncode != 0:
        raise AudioError('ffmpeg failed: ' + proc.stderr.decode('utf-8', 'replace').strip()[-300:])
    return proc


def decode(path: Path) -> np.ndarray:
    raw = _ffmpeg(['-i', str(path), '-ac', '2', '-ar', str(RATE), '-f', 'f32le', '-']).stdout
    return np.frombuffer(raw, np.float32).reshape(-1, 2)


def measure(path: Path) -> dict[str, float]:
    log = _ffmpeg(['-i', str(path), '-af', 'ebur128=peak=true', '-f', 'null', '-']).stderr.decode('utf-8', 'replace')
    summary = log.rsplit('Summary:', 1)[-1]
    loudness = re.search(r'I:\s+(-?[\d.]+|-inf) LUFS', summary)
    peak = re.search(r'Peak:\s+(-?[\d.]+|-inf) dBFS', summary)
    if not loudness or not peak:
        raise AudioError(f'could not measure {path.name}')
    return {'lufs': float(loudness.group(1)), 'true_peak_db': float(peak.group(1))}


def encode(samples: np.ndarray, path: Path, target_lufs: float) -> dict[str, float]:
    """Write `samples` at the target loudness, quieter if needed to keep the true peak legal. No metadata tags."""
    peak = float(np.abs(samples).max()) if len(samples) else 0.0
    if peak < 1e-4:
        raise AudioError('the audio is silent')
    codec = {'.ogg': ['-c:a', 'libvorbis', '-q:a', '4'], '.mp3': ['-c:a', 'libmp3lame', '-q:a', '2']}[path.suffix]
    ceiling = 10 ** (SAMPLE_PEAK_TARGET_DB / 20) / peak

    def write(gain: float) -> dict[str, float]:
        _ffmpeg(['-y', '-f', 'f32le', '-ar', str(RATE), '-ac', '2', '-i', '-', '-map_metadata', '-1', '-fflags', '+bitexact',
                 *codec, str(path)], (samples * gain).astype('<f4').tobytes())
        return measure(path)

    gain = ceiling
    measured = write(gain)
    wanted = target_lufs - measured['lufs']
    if wanted < 0:
        gain *= 10 ** (wanted / 20)
        measured = write(gain)
    # Lossy encoding can overshoot the sample peak, so correct against the encoded file.
    if measured['true_peak_db'] > TRUE_PEAK_MAX_DB:
        measured = write(gain * 10 ** ((TRUE_PEAK_MAX_DB - 0.3 - measured['true_peak_db']) / 20))
    return measured


def _features(samples: np.ndarray) -> np.ndarray:
    """Log-spaced band energies per 20 ms frame, each band centred on its own mean."""
    mono = samples.mean(axis=1)
    size = 2048
    count = (len(mono) - size) // FRAME
    window = np.hanning(size)
    spectrum = np.stack([np.abs(np.fft.rfft(mono[i * FRAME:i * FRAME + size] * window)) for i in range(count)])
    edges = np.unique(np.geomspace(2, spectrum.shape[1], BANDS + 1).astype(int))
    bands = np.stack([spectrum[:, a:b].mean(axis=1) for a, b in zip(edges[:-1], edges[1:])], axis=1)
    logged = np.log1p(bands * 20)
    return logged - logged.mean(axis=0)


def audible_end_s(samples: np.ndarray) -> float:
    """Where the ending starts dying away: the last half second within 15 dB of the typical level."""
    half = RATE // 2
    level = np.array([np.sqrt((samples[i:i + half] ** 2).mean()) for i in range(0, len(samples) - half + 1, half)])
    loud = np.nonzero(level > np.median(level) * 10 ** (-15 / 20))[0]
    return (loud[-1] + 1) * 0.5 if len(loud) else 0.0


def find_loop(samples: np.ndarray, minimum_s: float) -> Loop:
    """Choose the loop points: the music just after the loop's end must resemble the music at its start.

    No tempo is assumed. For each start in the first 12 seconds, the following 4 seconds are compared with every
    possible end, then the winner is refined on the waveform so that the downbeats coincide.
    """
    features = _features(samples)
    width = int(MATCH_WINDOW_S * 50)
    last_end = min(int((audible_end_s(samples) - MATCH_WINDOW_S) * 50), len(features) - width)
    minimum = int(minimum_s * 50)
    if last_end <= minimum:
        raise AudioError(f'the take is too short for a {minimum_s:.0f}s loop')
    power = np.concatenate([[0.0], np.cumsum((features ** 2).sum(axis=1))])
    energy = np.sqrt(power[width:] - power[:-width])
    size = len(features) + width
    spectrum = np.fft.rfft(features, size, axis=0)
    bonus = LENGTH_BONUS * np.arange(len(energy)) / len(energy)
    best = (-2.0, 0, 0, 0.0)
    for start in range(0, min(600, last_end - minimum), 10):
        template = features[start:start + width]
        product = (spectrum * np.conj(np.fft.rfft(template, size, axis=0))).sum(axis=1)
        match = np.fft.irfft(product, size)[:len(energy)] / (energy * energy[start] + 1e-9)
        first = start + minimum
        score = match[first:last_end + 1] + bonus[first - start:last_end + 1 - start]
        pick = int(np.argmax(score))
        if score[pick] > best[0]:
            best = (float(score[pick]), start, first + pick, float(match[first + pick]))
    _, start, end, similarity = best
    a, b = start * FRAME, end * FRAME
    span, reach = RATE * 2, RATE // 40  # refine by up to 25 ms on two seconds of audio
    if b - reach >= 0 and b + reach + span <= len(samples):
        head = samples[a:a + span].mean(axis=1)
        tail = samples[b - reach:b + reach + span].mean(axis=1)
        b += int(np.argmax(np.correlate(tail, head, 'valid'))) - reach
    return Loop(a, b, similarity)


def render_loop(samples: np.ndarray, a: int, b: int, crossfade_s: float) -> np.ndarray:
    """The loop from sample `a` to `b`, its opening crossfaded from the music that followed `b`."""
    fade = int(crossfade_s * RATE)
    ramp = np.linspace(0, np.pi / 2, fade, dtype=np.float32)[:, None]
    loop = samples[a:b].copy()
    loop[:fade] = samples[a:a + fade] * np.sin(ramp) + samples[b:b + fade] * np.cos(ramp)
    return loop


def seam_preview(loop: np.ndarray, side_s: float = 12.0) -> np.ndarray:
    """The end of the loop followed by its start; the seam is `side_s` seconds in."""
    side = int(side_s * RATE)
    return np.concatenate([loop[-side:], loop[:side]])


def trim_stinger(samples: np.ndarray, seconds: float) -> np.ndarray:
    """Drop leading silence, keep `seconds`, and fade out the last 40 percent."""
    level = np.abs(samples).max(axis=1)
    loud = np.nonzero(level > level.max() * 0.02)[0]
    if not len(loud) or level.max() < 1e-4:
        raise AudioError('the audio is silent')
    cut = samples[loud[0]:loud[0] + int(seconds * RATE)].copy()
    fade = int(len(cut) * 0.4)
    cut[-fade:] *= (np.cos(np.linspace(0, np.pi / 2, fade, dtype=np.float32)) ** 2)[:, None]
    return cut
