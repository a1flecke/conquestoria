#!/usr/bin/env python3
"""strips: PROTOTYPE intake for AI-generated animation strips (not wired into the game).

    python3 -I scripts/sprite-puppet/strips.py build scripts/sprite-puppet/strip-rigs/spearman.json --sources <dir>
    python3 -I scripts/sprite-puppet/strips.py export scripts/sprite-puppet/strip-rigs/spearman.json

puppet.py animates ONE painted still with a rig. This is the other way round: the art already contains the frames (an
image generator drew a walk cycle, an attack, damage tiers ...), so the tool only has to *cut, normalise and pack* them:

  1. find the figures: from the alpha channel when the image has real transparency, otherwise by keying out a flat magenta
     field. One connected component is one frame, so strips and grids (rows of frames) both work and cell borders are
     never trusted,
  2. give every frame of a strip one scale (from its upright rest frames, or, for a strip with none, from the area of the
     steel shield and spear head matched to another strip), anchored to the master idle,
  3. put every frame's boots on one baseline and its anchor on one vertical line,
  4. split the red cloth into a civ-tint mask with the same keying puppet.py uses,
  5. pack frames into a sheet + mask sheet and write a manifest the preview page (or a future player) reads.

Cells are W x H (not square): a spear thrust is wider than a standing figure is tall. The game's player takes such cells
(PngUnitSprite, #1627); `export` (scripts/sprite-puppet/strips_export.py) repacks an approved preview into the files it plays.

Dependencies: Python 3.11+, Pillow, numpy, scipy (dev-time only).
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import math
import re
import sys
from dataclasses import dataclass
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter
from scipy import ndimage as ndi

REPO = Path(__file__).resolve().parents[2]


def _load_puppet():
    spec = importlib.util.spec_from_file_location('puppet', REPO / 'scripts' / 'sprite-puppet' / 'puppet.py')
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


puppet = _load_puppet()


def _load_export():
    spec = importlib.util.spec_from_file_location('strips_export', Path(__file__).resolve().with_name('strips_export.py'))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def field_mask(rgb: np.ndarray) -> np.ndarray:
    """True where a pixel is the flat magenta field. The generator's magenta is close to, not exactly, #FF00FF."""
    a = rgb.astype(np.int32)
    r, g, b = a[..., 0], a[..., 1], a[..., 2]
    return (r > 150) & (b > 150) & (g < 130) & (np.abs(r - b) < 70)


def find_source(sources: Path, name: str) -> Path:
    for suffix in ('', '.png', '.bin'):
        p = sources / (name + suffix)
        if p.is_file():
            return p
    raise SystemExit(f'source image "{name}" not found in {sources} (tried {name}, {name}.png, {name}.bin)')


@dataclass
class Finding:
    """One thing `probe` noticed about an image or a rig. `level` is 'error' (the build cannot proceed), 'warn' or 'info'."""
    level: str
    image: str
    code: str
    message: str

    def line(self) -> str:
        return f'{self.level:5s} {self.code:10s} {self.image}: {self.message}'


class FigureError(Exception):
    """An image that cannot be cut into the expected figures; `code` is the Finding code `probe` reports it under."""

    def __init__(self, code: str, image: str, message: str):
        super().__init__(f'{image}: {message}')
        self.code, self.image, self.message = code, image, message


SMALL_FIGURE_PX = 300  # a figure shorter than this has too little detail to rig or to scale down cleanly


def background_kind(rgba: np.ndarray) -> str:
    """'transparent' (a real cut-out), 'magenta' (a flat #FF00FF-ish field) or 'unknown' (white, grey, a scene ...)."""
    if (rgba[..., 3] < 250).mean() > 0.2:
        return 'transparent'
    border = np.concatenate([rgba[0], rgba[-1], rgba[:, 0], rgba[:, -1]])[:, :3]
    return 'magenta' if field_mask(border).mean() > 0.9 else 'unknown'


def load_figures(path: Path, expected: int, grid: list[int] | None = None, findings: list[Finding] | None = None):
    """Return [(rgb, mask, (x0, y0, x1, y1))] for the `expected` figures in the image, in reading order.

    `grid` lists how many figures sit in each row, top to bottom (e.g. [4, 4]); without it the figures are ordered left to
    right. Real transparency is used when the image has it (the generator's own cut-out, where a faint glow can sit at
    alpha <= 20, so only strongly opaque pixels count); a flat magenta field is keyed out otherwise. Raises FigureError when
    the image cannot be cut; a figure touching the image edge is appended to `findings` (or printed when none is given).
    """
    rgba = np.array(Image.open(path).convert('RGBA'))
    rgb, alpha = rgba[..., :3], rgba[..., 3]
    kind = background_kind(rgba)
    if kind == 'unknown':
        raise FigureError('background', path.name, 'background is neither transparent nor flat magenta (a white, grey or '
                          'scenic background cannot be keyed out): ask for a transparent background')
    if kind == 'transparent':
        fig = ndi.binary_opening(alpha >= 200, iterations=1)
    else:
        fig = ndi.binary_opening(~field_mask(rgb), iterations=2)
    # Pieces within a few pixels of each other are one figure: a muzzle flash drawn one pixel off the bayonet tip, or a thin
    # tip lost by the opening above, still belongs to its figure. Labelling uses the closed mask; the figure keeps its pixels.
    near = ndi.binary_dilation(fig, iterations=3)
    group, n = ndi.label(near)
    labels = np.where(fig, group, 0)
    if n == 0:
        raise FigureError('count', path.name, f'expected {expected} figures, found 0')
    areas = ndi.sum(fig, labels, range(1, n + 1))
    order = np.argsort(areas)[::-1]
    if len(order) < expected:
        raise FigureError('count', path.name, f'expected {expected}, found {len(order)}')
    if len(order) > expected and areas[order[expected]] > 0.02 * areas[order[expected - 1]]:
        raise FigureError('leftover', path.name, f'expected {expected} figures but a {areas[order[expected]]:.0f}px piece is '
                          'left over (figures touching, or a detached part)')
    figures = []
    for i in order[:expected]:
        m = labels == int(i) + 1
        ys, xs = np.where(m)
        figures.append((xs.min(), ys.min(), xs.max() + 1, ys.max() + 1, m))
    if grid:
        if sum(grid) != expected:
            raise FigureError('count', path.name, f'grid {grid} does not add up to {expected} figures')
        figures.sort(key=lambda f: (f[1] + f[3]) / 2)
        ordered, at = [], 0
        for count in grid:
            row = sorted(figures[at:at + count], key=lambda f: (f[0] + f[2]) / 2)
            ordered.extend(row)
            at += count
        figures = ordered
    else:
        figures.sort(key=lambda f: (f[0] + f[2]) / 2)
    h, w = alpha.shape
    for x0, y0, x1, y1, _ in figures:
        if x0 <= 0 or y0 <= 0 or x1 >= w or y1 >= h:
            msg = f'a figure touches the image edge (it may be cut off): box {x0},{y0},{x1},{y1}'
            if findings is None:
                print(f'  note: {path.name} {msg}')
            else:
                findings.append(Finding('warn', path.name, 'edge', msg))
    return [(rgb, m, (x0, y0, x1, y1)) for x0, y0, x1, y1, m in figures]


def clean_rgba(rgb: np.ndarray, m: np.ndarray, box) -> tuple[np.ndarray, np.ndarray]:
    """RGBA float crop with the background spill removed: edge colours are replaced by the nearest interior colour."""
    x0, y0, x1, y1 = box
    inner = ndi.binary_erosion(m, iterations=2)
    idx = ndi.distance_transform_edt(~inner, return_indices=True)[1]
    filled = rgb[idx[0], idx[1]]
    alpha = ndi.gaussian_filter(m.astype(np.float32), 0.8)
    alpha = np.where(m, np.maximum(alpha, 0.0), alpha)
    rgba = np.dstack([filled.astype(np.float32) / 255.0, alpha])[y0:y1, x0:x1]
    return rgba, m[y0:y1, x0:x1]


def drop_magenta(rgba: np.ndarray) -> np.ndarray:
    """Replace pixels whose hue is magenta/purple (the generator's key colour bleeding into smoke) by grey of the same value."""
    rgb = rgba[..., :3]
    mx, mn = rgb.max(-1), rgb.min(-1)
    sat = (mx - mn) / (mx + 1e-6)
    r, g, b = rgb[..., 0], rgb[..., 1], rgb[..., 2]
    # magenta/purple: green is the lowest channel and both red and blue sit well above it
    bad = (sat > 0.2) & (g <= mn + 1e-6) & (r - g > 0.1) & (b - g > 0.1)
    # the same bleed thinned into dull smoke: a weak mauve. Low saturation only, so a crimson team band is never caught
    bad |= (sat > 0.1) & (sat < 0.4) & (g <= mn + 1e-6) & (r - g > 0.03) & (b - g > 0.03)
    out = rgba.copy()
    grey = mx * 0.55
    for c in range(3):
        out[..., c] = np.where(bad, grey, rgb[..., c])
    return out


def steel_area(rgba: np.ndarray, m: np.ndarray) -> int:
    """Pixels of grey metal (shield rim and boss, spear head): a size reference that is the same in every pose."""
    rgb = rgba[..., :3]
    mx, mn = rgb.max(-1), rgb.min(-1)
    sat = (mx - mn) / (mx + 1e-6)
    return int((m & (sat < 0.22) & (mx > 0.22) & (mx < 0.9)).sum())


def ground_span(mask: np.ndarray, frac: float = 0.25) -> float:
    """Width of the lowest `frac` of a figure's rows: the carriage and wheels of a wheeled unit, whose span never changes."""
    ys = np.where(mask.any(1))[0]
    low = mask[max(int(ys.max() - frac * (ys.max() - ys.min() + 1)), 0):ys.max() + 1]
    xs = np.where(low.any(0))[0]
    return float(xs.max() - xs.min() + 1)


def hit_flash(img: Image.Image, amount: float) -> Image.Image:
    """Blend a rendered frame toward red-white by `amount` (0-1), keeping its alpha: the flash of a unit that has been struck."""
    a = np.array(img).astype(np.float32)
    k = float(np.clip(amount, 0.0, 1.0))
    a[..., :3] = a[..., :3] * (1 - k) + np.array([255, 255, 255], np.float32) * k
    return Image.fromarray(a.astype(np.uint8), 'RGBA')


def draw_stone(cell: np.ndarray, stone: dict) -> None:
    """Draw a thrown stone into a base-sheet cell (float RGBA): a shaded grey ball with a dark outline and, if `trail` is given,
    a short fading streak behind it. The generator will not draw a detached stone, so a drawn throw puts it in with code. `x`, `y`
    and `r` are cell pixels; `trail` is the [dx, dy] of the streak's far end."""
    ss = 4
    H, W = cell.shape[:2]
    layer = Image.new('RGBA', (W * ss, H * ss), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    x, y, r = stone['x'] * ss, stone['y'] * ss, stone['r'] * ss
    if stone.get('kind') == 'bolt':
        # a bolt flying right: `x`,`y` is the tip, `len` the shaft length, `r` the head size, `angle` degrees above horizontal;
        # the streak trails behind it
        ang = math.radians(stone.get('angle', 0))
        ca, sa = math.cos(ang), -math.sin(ang)
        rot = lambda px, py: (x + (px - x) * ca - (py - y) * sa, y + (px - x) * sa + (py - y) * ca)
        n = stone['len'] * ss
        for k in range(3):
            d.line([rot(x - n - (k + 1) * r * 2.6, y), rot(x - n - k * r * 2.6, y)], fill=(240, 235, 225, int(200 - 55 * k)), width=max(1, int(r * 0.6)))
        d.line([rot(x - n, y), rot(x - r, y)], fill=(52, 44, 40, 255), width=int(r * 1.0))
        d.line([rot(x - n + r * 0.2, y), rot(x - r, y)], fill=(150, 108, 66, 255), width=max(1, int(r * 0.55)))
        d.polygon([rot(x, y), rot(x - r * 2.4, y - r * 1.05), rot(x - r * 2.4, y + r * 1.05)], fill=(52, 44, 40, 255))
        d.polygon([rot(x - r * 0.4, y), rot(x - r * 2.0, y - r * 0.65), rot(x - r * 2.0, y + r * 0.65)], fill=(165, 170, 178, 255))
        for dy in (-1, 1):
            d.polygon([rot(x - n, y), rot(x - n - r * 1.3, y + dy * r * 1.4), rot(x - n + r * 0.7, y)], fill=(236, 230, 214, 255), outline=(52, 44, 40, 255))
        small = np.array(layer.resize((W, H), Image.LANCZOS)).astype(np.float32) / 255.0
        a = small[..., 3:4]
        cell[..., :3] = cell[..., :3] * (1 - a) + small[..., :3] * a
        cell[..., 3:4] = np.maximum(cell[..., 3:4], a)
        return
    if stone.get('trail'):
        tx, ty = stone['trail']
        for k in range(4):
            t = (k + 1) / 5
            rr = r * (0.7 - 0.12 * k)
            cx, cy = x + tx * ss * t, y + ty * ss * t
            d.ellipse([cx - rr, cy - rr, cx + rr, cy + rr], fill=(150, 145, 138, int(150 * (1 - t))))
    d.ellipse([x - r, y - r, x + r, y + r], fill=(52, 44, 40, 255))
    ri = r * 0.78
    d.ellipse([x - ri, y - ri, x + ri, y + ri], fill=(128, 123, 116, 255))
    rs = ri * 0.7
    d.ellipse([x - rs - ri * 0.1, y - rs - ri * 0.1, x + rs * 0.2, y + rs * 0.2], fill=(160, 155, 148, 255))
    small = np.array(layer.resize((W, H), Image.LANCZOS)).astype(np.float32) / 255.0
    a = small[..., 3:4]
    cell[..., :3] = cell[..., :3] * (1 - a) + small[..., :3] * a
    cell[..., 3:4] = np.maximum(cell[..., 3:4], a)


def anchor_x(mask: np.ndarray, how: str) -> float:
    """Horizontal anchor of a frame: the boots ('feet'), the whole body ('mass'), the torso ('torso') or the middle of the
    drawing's box ('center').

    'center' is what the flight and naval rigs hand over for the rows they build, and so the default for the drawn rows of those
    units: the lowest pixels of an aircraft are wheels hanging under one end, and of a ship a keel, so 'feet' would put the
    standing pose off-centre against its own move row.

    'torso' (the band between 30% and 60% of the figure's height) keeps the body still while the legs swing, which is what a
    walk in place needs; 'feet' lets the body lunge or stagger while the boots stay planted, which suits an attack."""
    if how == 'mass':
        xs = np.where(mask)[1]
        return float(xs.mean())
    if how == 'center':
        xs = np.where(mask.any(0))[0]
        return float((xs.min() + xs.max()) / 2) if xs.size else mask.shape[1] / 2
    if how == 'torso':
        h = mask.shape[0]
        band = mask[int(h * 0.30):int(h * 0.60)]
        xs = np.where(band)[1]
        return float(xs.mean()) if xs.size else mask.shape[1] / 2
    h = mask.shape[0]
    band = mask[int(h * 0.90):]
    xs = np.where(band)[1]
    return float(xs.mean()) if xs.size else mask.shape[1] / 2


def scale_premult(img: np.ndarray, scale: float) -> np.ndarray:
    a = img.copy()
    a[..., :3] *= a[..., 3:4]
    h, w = a.shape[:2]
    nw, nh = max(1, round(w * scale)), max(1, round(h * scale))
    chans = [np.array(Image.fromarray(a[..., c]).resize((nw, nh), Image.LANCZOS)) for c in range(4)]
    small = np.dstack(chans)
    al = np.clip(small[..., 3:4], 1e-6, 1)
    small[..., :3] = np.clip(small[..., :3] / al, 0, 1)
    return small


def paste(cell: np.ndarray, small: np.ndarray, ox: int, oy: int) -> None:
    h, w = small.shape[:2]
    H, W = cell.shape[:2]
    x0, y0 = max(0, ox), max(0, oy)
    x1, y1 = min(W, ox + w), min(H, oy + h)
    if x1 > x0 and y1 > y0:
        cell[y0:y1, x0:x1] = small[y0 - oy:y1 - oy, x0 - ox:x1 - ox]


class RigCutError(Exception):
    """The drawing cannot be cut into body and legs where the rig needs it (legs touching, a limb over a leg ...)."""


REF_FIGURE_PX = 1216  # the Spearman master's height; LegRig's pixel constants were tuned on it


def figure_scale(alpha: np.ndarray) -> float:
    """How big this drawing is against the figure the rig constants were tuned on (1.0 = the Spearman master)."""
    rows = np.where(alpha.any(1))[0]
    return float(rows.max() - rows.min() + 1) / REF_FIGURE_PX


def min_piece(u: float) -> int:
    """Smallest area (px) that counts as a piece of the figure rather than a speck."""
    return max(30, round(300 * u * u))


def calibrate(rgba: np.ndarray, rig: dict) -> dict:
    """Find where to cut a drawing into body and legs: absolute `cut_y`, `overlap_top`, `hip_y` and `knee_y` (source px).

    Keys already in `rig` win unchanged. Otherwise the cut is the highest row, inside the band `rig['hem']` (fractions of the
    figure's height up from its lowest opaque row; default [0.22, 0.40]), from which the number of pieces below stays exactly
    `legs + shafts` (defaults 2 and 1) all the way down to the feet. Requiring it all the way down is what rejects a cloak or
    a hem that briefly splits into the right number of pieces, and what lets the cut sit below a bow tip. The others follow
    from it: `overlap_top` 2% of the height above the cut, `hip_y` 1% below it, `knee_y` a quarter (`rig['knee']`) of the way
    from the cut to the feet. Raises RigCutError when no row qualifies.
    """
    alpha = rgba[..., 3] > 40
    if rig.get('kind') in GIVEN_KINDS:  # no cut to find: only where the gun fires from, drawn on the review image
        mx, my = (flight_muzzle if rig.get('kind') == 'flight' else vehicle_muzzle)(alpha, rig)
        return {'muzzle_x': round(mx), 'muzzle_y': round(my)}
    rows = np.where(alpha.any(1))[0]
    top, bottom = int(rows.min()), int(rows.max())
    h = bottom - top + 1
    u = h / REF_FIGURE_PX
    # a four-legged animal: its legs merge into the body high up (a horse's separate above the knee at best), so the cut sits
    # low; only pieces that reach the ground count as legs (a tail hangs clear of it), and it carries no shaft
    mounted = rig.get('kind') == 'mounted'
    legs, shafts = rig.get('legs', 4 if mounted else 2), rig.get('shafts', 0 if mounted else 1)
    want = legs + shafts
    if 'cut_y' in rig:
        cut = int(rig['cut_y'])
    else:
        lo, hi = rig.get('hem', [0.08, 0.30] if mounted else [0.22, 0.40])
        step = max(1, h // 200)
        seen: dict[int, int] = {}

        def count(y: int) -> int:
            if y not in seen:
                lab, n = ndi.label(alpha[y:])
                seen[y] = len(real_pieces(lab, n, y, bottom, h, u, mounted)) if n else 0
            return seen[y]

        floor = bottom - max(1, round(0.05 * h))  # the soles themselves can merge; the last 5% is not judged
        cut = None
        for y in range(bottom - int(hi * h), bottom - int(lo * h) + 1, step):
            if all(count(yy) == want for yy in range(y, floor + 1, step)):
                cut = y
                break
        if cut is None:
            raise RigCutError(f'expected {legs} legs below the hem (plus {shafts} shaft) at some row between '
                              f'{bottom - int(hi * h)} and {bottom - int(lo * h)}, found '
                              f'{sorted(set(seen.values()))} pieces there: the legs touch, merge with a cloak, shield or '
                              'weapon, or the hem is outside the search band; redraw the master with the legs apart '
                              'and nothing hanging in front of them')
    out = {'cut_y': cut}
    out['overlap_top'] = int(rig['overlap_top']) if 'overlap_top' in rig else cut - round(0.02 * h)
    out['hip_y'] = int(rig['hip_y']) if 'hip_y' in rig else cut + round(0.01 * h)
    out['knee_y'] = int(rig['knee_y']) if 'knee_y' in rig else cut + round(rig.get('knee', 0.5 if mounted else 0.25) * (bottom - cut))
    return out


def real_pieces(lab: np.ndarray, n: int, y0: int, bottom: int, h: int, u: float, grounded: bool) -> list[int]:
    """Labels (1..n) of the pieces below a cut that count: big enough, and with `grounded` also standing on the ground line.
    A horse's tail hangs well clear of the ground, so only the legs reach it; the tail stays with the body."""
    out = []
    for i, box in enumerate(ndi.find_objects(lab), start=1):
        if box is None or (lab[box] == i).sum() <= min_piece(u):
            continue
        if grounded and y0 + box[0].stop - 1 < bottom - max(1, round(0.05 * h)):
            continue
        out.append(i)
    return out


def leg_pieces(alpha: np.ndarray, cut_y: int, u: float, legs: int, shafts: int, grounded: bool = False) -> tuple[list[dict], np.ndarray]:
    """The pieces of the figure below `cut_y`, left to right, as {'mask', 'x0', 'x1'}: `shafts` straight pieces that stay with
    the body first, then the `legs` legs; and the mask of every other piece below the cut (specks, and with `grounded` a tail),
    which also stays with the body. Raises RigCutError when the count is wrong."""
    low = alpha.copy()
    low[:cut_y, :] = False
    rows = np.where(alpha.any(1))[0]
    lab, n = ndi.label(low)
    keep = real_pieces(lab[cut_y:], n, cut_y, int(rows.max()), int(rows.max() - rows.min() + 1), u, grounded)
    comps = []
    rest = low.copy()
    for i in keep:
        m = lab == i
        rest &= ~m
        xs = np.where(m.any(0))[0]
        comps.append({'mask': m, 'x0': int(xs.min()), 'x1': int(xs.max())})
    comps.sort(key=lambda d: d['x0'])
    if len(comps) != legs + shafts:
        raise RigCutError(f'expected {legs} legs below the hem (plus {shafts} shaft) at cut_y={cut_y}, found '
                          f'{len(comps)} pieces {[(d["x0"], d["x1"]) for d in comps]}: the legs touch or merge; '
                          'redraw the master with the legs apart')
    return comps, rest


def leg_band(d: dict, alpha: np.ndarray, rig: dict, cut_y: int, u: float) -> tuple[np.ndarray, float]:
    """The band of body pixels a leg carries so its join to the body stays closed, and the x of the leg's hip. The band spans
    the leg's thigh, not its toe: a bow tip or a shield edge beside the foot would otherwise ride along with the leg
    (`band_full` keeps the older whole-leg span)."""
    H, W = alpha.shape
    m6, f60 = max(1, round(6 * u)), round(60 * u)
    top = d['mask'].copy()
    top[cut_y + f60:, :] = False
    tx = np.where(top.any(0))[0]
    bx0, bx1 = (d['x0'], d['x1']) if rig.get('band_full') else (int(tx.min()), int(tx.max()))
    band = np.zeros((H, W), bool)
    band[rig['overlap_top']:cut_y, max(0, bx0 - m6):bx1 + m6 + 1] = True
    return band, float(np.where(top)[1].mean())


def leg_bones(mask: np.ndarray, band: np.ndarray, alpha: np.ndarray, knee_y: int, overlap: int) -> tuple[np.ndarray, np.ndarray]:
    """Split a leg into the thigh (hip to knee, plus the body band) and the shin with boot (below the knee, keeping a short
    band of leg above it so the joint stays closed while it bends)."""
    rows = np.arange(mask.shape[0])[:, None]
    return (mask & (rows < knee_y)) | (band & alpha), mask & (rows >= knee_y - overlap)


def knee_x(mask: np.ndarray, knee_y: int, u: float) -> float:
    rows = np.arange(mask.shape[0])[:, None]
    return float(np.where(mask & (np.abs(rows - knee_y) < round(20 * u)))[1].mean())


class LegRig:
    """A walk built in code from the idle drawing, for when drawn frames do not alternate their legs.

    A generated walk cycle often draws the second step as a copy of the first, so the same leg leads every time (a "gallop
    shuffle"). This rig cannot: it cuts the idle figure into body and two legs below `cut_y` (plus the spear shaft, which
    stays with the body) and swings the two legs in opposite directions about one shared hip line, lifting each foot as it
    swings forward. Each leg is two bones (thigh, and shin with boot) joined at the knee, so it is still plainer than a
    drawn walk but not stiff. Keys (source pixels): cut_y (just below
    the hem, where there are exactly three pieces: shaft, back leg, front leg), overlap_top (top of the band of body pixels
    each leg carries so the join stays closed), hip_y, stride_deg, lift (px a swinging foot rises), bob (px the body drops
    at each contact). Optional knee: knee_y (the boot top, where the shin starts), knee_bend (degrees the shin swings back at
    the passing pose) and knee_overlap (px of leg the shin keeps above the knee); without knee_y the legs are rigid.
    """

    def __init__(self, rgba: np.ndarray, rig: dict):
        H, W = rgba.shape[:2]
        alpha = rgba[..., 3] > 40
        u = figure_scale(alpha)  # the pixel constants below were tuned on a 1216 px tall figure
        self.cut_y, self.hip_y = rig['cut_y'], rig['hip_y']
        self.stride, self.lift, self.bob = rig.get('stride_deg', 20.0), rig.get('lift', 36.0) * u, rig.get('bob', 14.0) * u
        self.cv = puppet.Canvas((W, H), int(max(W, H) * 0.14))
        shafts = rig.get('shafts', 1)  # straight pieces that stay with the body (a spear shaft); the leftmost piece
        comps, _ = leg_pieces(alpha, self.cut_y, u, 2, shafts)
        shaft = comps[0] if shafts else None
        back, front = comps[-2:]
        self.legs, self.shins, self.feet, self.rest = [], [], [], []
        self.foot_level = rig.get('foot_level', 0.0)  # share of the leg's turn the boot undoes about the ankle (0 = rigid)
        f60 = round(60 * u)
        self.knee_y = rig.get('knee_y')  # absent: rigid legs
        self.knee_bend = rig.get('knee_bend', 0.0)
        rows = np.arange(H)[:, None]
        for d in (back, front):
            band, px = leg_band(d, alpha, rig, self.cut_y, u)
            ys, xs = np.where(d['mask'])
            foot = ys > ys.max() - f60
            self.rest.append(float(np.degrees(np.arctan2(xs[foot].mean() - px, ys[foot].mean() - self.hip_y))))
            if self.knee_y is None:
                self.legs.append(puppet.Layer(puppet.layer_from(rgba, d['mask'] | (band & alpha)), pivot=(px, self.hip_y)))
                continue
            # two bones: the thigh (hip to knee) and the shin and boot (below knee_y)
            thigh, shin = leg_bones(d['mask'], band, alpha, self.knee_y, rig.get('knee_overlap', round(30 * u)))
            kx = knee_x(d['mask'], self.knee_y, u)
            self.legs.append(puppet.Layer(puppet.layer_from(rgba, thigh), pivot=(px, self.hip_y)))
            if self.foot_level > 0:
                # the foot is its own bone: it keeps part of its drawn angle however the leg swings, so a boot drawn three
                # quarters on does not turn toe-down with the back leg
                ankle_y = round(self.knee_y + rig.get('ankle_frac', 0.8) * (ys.max() - self.knee_y))
                seam = round(10 * u)
                foot = d['mask'] & (rows >= ankle_y - seam)
                shin = shin & (rows < ankle_y + seam)
                ax = float(np.where(d['mask'] & (np.abs(rows - ankle_y) < round(20 * u)))[1].mean())
                self.feet.append(puppet.Layer(puppet.layer_from(rgba, foot), pivot=(ax, ankle_y)))
            self.shins.append(puppet.Layer(puppet.layer_from(rgba, shin), pivot=(kx, self.knee_y)))
        mid = sum(leg.pivot[0] for leg in self.legs) / 2
        self.shift = [mid - leg.pivot[0] for leg in self.legs]  # one hip line, as in a side view
        body = alpha.copy()
        body[self.cut_y:, :] = False
        if shaft is not None:
            body |= shaft['mask']
        self.body = puppet.Layer(puppet.layer_from(rgba, body), pivot=(W * 0.5, H * 0.97))

    def frame(self, i: int, n: int) -> Image.Image:
        t = i / n
        s, c = np.sin(2 * np.pi * t), np.cos(2 * np.pi * t)
        lean = (-self.stride * s, self.stride * s)  # the legs always swing in opposite directions
        swing = (max(0.0, -c), max(0.0, c))  # how far through its forward swing each leg is (peaks at the passing pose)
        dy = -self.bob * (1 - np.cos(4 * np.pi * t)) / 2
        parts = []
        for k in (0, 1):
            hip_angle = self.rest[k] - lean[k]
            thigh = self.cv.place(self.legs[k], self.shift[k], dy - self.lift * swing[k], hip_angle)
            if self.knee_y is None:
                parts.append(thigh)
                continue
            # bend the knee (the shin swings back about the knee), then carry the shin with the thigh about the hip
            bent = self.cv.place(self.shins[k], 0, 0, self.knee_bend * swing[k])
            hip = (self.legs[k].pivot[0] + self.cv.pad, self.hip_y + self.cv.pad)
            shin = bent.rotate(-hip_angle, resample=Image.BICUBIC, center=hip, translate=(self.shift[k], dy - self.lift * swing[k]))
            carried = [shin]
            if self.foot_level > 0:
                bend = self.knee_bend * swing[k]
                boot = self.cv.place(self.feet[k], 0, 0, -self.foot_level * (hip_angle + bend))  # undo part of the leg's turn
                knee = (self.shins[k].pivot[0] + self.cv.pad, self.knee_y + self.cv.pad)
                boot = boot.rotate(-bend, resample=Image.BICUBIC, center=knee)
                carried.append(boot.rotate(-hip_angle, resample=Image.BICUBIC, center=hip,
                                           translate=(self.shift[k], dy - self.lift * swing[k])))
            parts.extend([*carried, thigh])  # shin behind the thigh so the knee stays closed
        parts.append(self.cv.place(self.body, 0, dy, 0))
        return self.cv.compose(parts)


# when each leg of a walking four-legged animal is furthest forward, as a share of the cycle: hind far, hind near, fore far,
# fore near (the lateral-sequence walk `puppet.MountedRig` uses)
QUAD_PHASES = (0.0, 0.5, 0.75, 0.25)


QUAD_STANCE = 0.6  # share of the cycle a hoof is planted, sliding back at a steady pace (a walk, not a shuffle)


def quad_gait(u: float) -> tuple[float, float]:
    """One leg's gait at `u` (0 = furthest forward, in [0, 1)): its lean as a fraction of the stride (+1 furthest forward, -1
    furthest back) and how far through its lifted swing it is (0 while planted, a hump to 1 and back while it swings
    forward). Planted, the lean falls linearly, so the hoof slides back at one pace as the ground does under a walker."""
    if u < QUAD_STANCE:
        return 1.0 - 2.0 * u / QUAD_STANCE, 0.0
    v = (u - QUAD_STANCE) / (1.0 - QUAD_STANCE)
    return -1.0 + 2.0 * v * v * (3.0 - 2.0 * v), float(np.sin(np.pi * v))


class QuadRig:
    """A gait built in code from the idle drawing of a four-legged animal (a horse), for the same reason as `LegRig`.

    The figure is cut below the belly line into the body and four legs, left to right: hind far, hind near, fore far, fore near
    (the animal faces right). Each leg is two bones (thigh, and shin with hoof) joined at the knee, swings about its own hip
    on its own phase (`QUAD_PHASES`), lifts its hoof and folds its shin back while it swings forward, and is lowered so a
    planted hoof stays on the ground line however far the leg leans. Far legs are drawn first. Keys (source pixels, as for
    `LegRig`): cut_y, overlap_top, hip_y, knee_y, stride_deg (default 9), knee_bend (35), lift (28), bob (6).
    """

    def __init__(self, rgba: np.ndarray, rig: dict):
        H, W = rgba.shape[:2]
        alpha = rgba[..., 3] > 40
        u = figure_scale(alpha)
        self.cut_y, self.hip_y, self.knee_y = rig['cut_y'], rig['hip_y'], rig['knee_y']
        self.stride, self.knee_bend = rig.get('stride_deg', 9.0), rig.get('knee_bend', 35.0)
        self.lift, self.bob = rig.get('lift', 28.0) * u, rig.get('bob', 6.0) * u
        self.cv = puppet.Canvas((W, H), int(max(W, H) * 0.14))
        comps, rest = leg_pieces(alpha, self.cut_y, u, 4, rig.get('shafts', 0), grounded=True)
        f60 = round(60 * u)
        self.legs, self.shins, self.rest, self.reach, self.drop = [], [], [], [], []
        for d in comps[-4:]:
            band, px = leg_band(d, alpha, rig, self.cut_y, u)
            ys, xs = np.where(d['mask'])
            foot = ys > ys.max() - f60
            self.rest.append(float(np.degrees(np.arctan2(xs[foot].mean() - px, ys[foot].mean() - self.hip_y))))
            thigh, shin = leg_bones(d['mask'], band, alpha, self.knee_y, rig.get('knee_overlap', round(30 * u)))
            self.legs.append(puppet.Layer(puppet.layer_from(rgba, thigh), pivot=(px, self.hip_y)))
            self.shins.append(puppet.Layer(puppet.layer_from(rgba, shin), pivot=(knee_x(d['mask'], self.knee_y, u), self.knee_y)))
            # straightened (the rest angle undone) the leg is `reach` long, and its drawn hoof is `drop` below the hip
            self.drop.append(float(ys.max() - self.hip_y))
            self.reach.append(self.drop[-1] / np.cos(np.radians(self.rest[-1])))
        body = alpha.copy()
        body[self.cut_y:, :] = False
        body |= rest  # a tail hanging below the cut stays with the body
        self.body = puppet.Layer(puppet.layer_from(rgba, body), pivot=(W * 0.5, H * 0.97))

    def frame(self, i: int, n: int) -> Image.Image:
        t = i / n
        dy_body = -self.bob * (1 - np.cos(4 * np.pi * t)) / 2
        far, near = [], []
        for k, phase in enumerate(QUAD_PHASES):
            lean, swing = quad_gait((t - phase) % 1.0)  # forward-most at t == phase
            lean *= self.stride
            hip_angle = self.rest[k] - lean
            # a planted hoof stays on the ground line (the leg is lowered as it leans); a swinging one is lifted off it
            dy = self.drop[k] - self.reach[k] * np.cos(np.radians(lean)) - self.lift * swing
            thigh = self.cv.place(self.legs[k], 0, dy, hip_angle)
            bent = self.cv.place(self.shins[k], 0, 0, self.knee_bend * swing)
            hip = (self.legs[k].pivot[0] + self.cv.pad, self.hip_y + self.cv.pad)
            shin = bent.rotate(-hip_angle, resample=Image.BICUBIC, center=hip, translate=(0, dy))
            (far if k % 2 == 0 else near).extend([shin, thigh])  # shin behind the thigh so the knee stays closed
        return self.cv.compose([*far, *near, self.cv.place(self.body, 0, dy_body, 0)])


def vehicle_muzzle(alpha: np.ndarray, rig: dict) -> tuple[float, float]:
    """Where a vehicle's gun fires from, in source px: `rig['muzzle']` (fractions of the figure box) or, by default, the
    right-most opaque pixel in the figure's upper 30% (the drawing faces right and a gun on a turret is the furthest point
    up there; the hull's own nose and its track sit lower, so a rhomboid tank's gun is found, not its front)."""
    ys, xs = np.where(alpha)
    x0, y0 = int(xs.min()), int(ys.min())
    bw, bh = int(xs.max()) - x0 + 1, int(ys.max()) - y0 + 1
    if 'muzzle' in rig:
        return x0 + rig['muzzle'][0] * bw, y0 + rig['muzzle'][1] * bh
    upper = alpha[y0:y0 + int(0.3 * bh) + 1]
    x = int(np.where(upper.any(0))[0].max())
    return float(x), float(y0 + np.median(np.where(upper[:, x])[0]))


class VehicleRig:
    """Loops built in code from one drawing of a vehicle (a tank, a car, a gun on wheels), for the same reason as `LegRig`.

    `frame(action, i, n)` with `action` one of idle, move, fire, hit. All keys are fractions of the figure's box (its tight
    bounding box in the drawing; a radius is a fraction of its width). `wheels`: [[cx, cy, r], ...], each disc turns
    `wheel_deg_per_frame` (default 45, clockwise: the vehicle faces right) while it moves. `tread`: {depth, links, top}, the
    pixels within `depth` (default 0.085) of the outline and below `top` (a fraction of the height; by default the hull's top,
    the first row half as wide as the figure) or within `above` (a fraction of the width, up from the bottom) get a light and dark
    pattern of `links` repeats around the outline that advances a quarter of a link per frame, clockwise, so the track runs
    forward along the top and back along the ground. `muzzle`: where the gun fires from (see `vehicle_muzzle`). `bob` (0.01)
    is the vertical bounce of a moving or idling hull, `recoil` (0.02) how far a shot kicks the hull back, `shake` (0.015)
    how far a hit rocks it. `smoke_drift` (1) shrinks how far the smoke drifts forward; `fx_scale` (1) enlarges the flash and smoke for a small hull; `attack_fx: "none"` drops the flash and smoke (a catapult); on a naval rig `"missile"` adds a climbing missile (see `NavalRig._missile`). The muzzle flash and smoke are yellow, white and grey, never red, so the tint key cannot pick
    them up.
    """

    def __init__(self, rgba: np.ndarray, rig: dict):
        H, W = rgba.shape[:2]
        alpha = rgba[..., 3] > 40
        ys, xs = np.where(alpha)
        self.x0, self.x1, self.y0, self.y1 = int(xs.min()), int(xs.max()), int(ys.min()), int(ys.max())
        bw, bh = self.x1 - self.x0 + 1, self.y1 - self.y0 + 1
        self.cv = puppet.Canvas((W, H), int(max(W, H) * 0.14))
        self.rgb = rgba.astype(np.float32)
        self.bob, self.recoil, self.shake = rig.get('bob', 0.01) * bh, rig.get('recoil', 0.02) * bw, rig.get('shake', 0.015) * bw
        self.deg = rig.get('wheel_deg_per_frame', 45.0)
        self.k = bw / 256.0  # the flash and smoke were drawn for a 256 px figure (`puppet.FirearmRig._flash`)
        self.muzzle = vehicle_muzzle(alpha, rig)
        self.fx = rig.get('attack_fx', 'muzzle')
        self.smoke_drift = float(rig.get('smoke_drift', 1.0))  # < 1 keeps the smoke from drifting out of the cell when the muzzle is near its edge
        self.fx_scale = float(rig.get('fx_scale', 1.0))  # a small hull on a big sheet: enlarge the flash and smoke
        self.hit_flash = float(rig.get('hit_flash', 0.0))  # 0 = a plain shake; otherwise how white the first hit frame flashes  # 'muzzle' (flash + smoke) or 'none' (a siege engine: the recoil alone)
        yy, xx = np.mgrid[0:H, 0:W]
        self.wheels = []
        for fx, fy, fr in rig.get('wheels', []):
            cx, cy, r = self.x0 + fx * bw, self.y0 + fy * bh, fr * bw
            disc = alpha & ((xx - cx) ** 2 + (yy - cy) ** 2 <= r * r)
            self.wheels.append(puppet.Layer(puppet.layer_from(rgba, disc), pivot=(cx, cy)))
        self.band = None
        tread = rig.get('tread')
        if tread is not None:
            # the band's top edge: `above` (a fraction of the width, up from the bottom: a smoke wisp or an open hatch adds
            # height but not width, so it is the same on every damage drawing) or `top` (a fraction of the height)
            depth = tread.get('depth', 0.085) * bh
            if 'above' in tread:
                top = self.y1 - tread['above'] * bw
            elif 'top' in tread:
                top = self.y0 + tread['top'] * bh
            else:  # the hull's top: the first row at least half as wide as the figure, so a turret or a wisp is left out
                top = float(self.y0 + np.argmax(alpha[self.y0:self.y1 + 1].sum(1) >= 0.5 * bw))
            inside = ndi.distance_transform_edt(np.pad(alpha, 1))[1:-1, 1:-1]  # padded: the drawing's edge is an outline too
            self.band = alpha & (inside <= depth) & (yy >= top)
            centre = ((self.x0 + self.x1) / 2, (self.y0 + self.y1) / 2)
            self.theta = np.arctan2(yy - centre[1], xx - centre[0])
            radius = float(np.hypot(xx - centre[0], yy - centre[1])[self.band].mean())
            self.links = tread.get('links') or max(8, round(2 * math.pi * radius / (0.045 * bw)))
        self.rest_x, self.rest_bottom = (self.x0 + self.x1 + 1) / 2 + self.cv.pad, self.y1 + 1 + self.cv.pad

    def _place(self, layer, dx: float, dy: float, ang: float) -> Image.Image:
        """`Canvas.place` with bilinear resampling: bicubic rings (an overshoot of the dark side of a hard edge) and a
        dark-red ring is exactly what the team-colour key picks up. Hard edges are common in drawn armour."""
        canvas = Image.new('RGBA', self.cv.can, (0, 0, 0, 0))
        canvas.paste(layer.image, (self.cv.pad, self.cv.pad), layer.image)
        centre = (layer.pivot[0] + self.cv.pad, layer.pivot[1] + self.cv.pad)
        return canvas.rotate(-ang, resample=Image.BILINEAR, center=centre, translate=(dx, dy))

    def _hull(self, step: int) -> Image.Image:
        rgb = self.rgb
        if self.band is not None and step is not None:
            rgb = rgb.copy()
            light = 1.0 + 0.18 * np.cos(self.links * self.theta[self.band] - 2 * math.pi * 0.25 * step)
            rgb[self.band, :3] = np.clip(rgb[self.band, :3] * light[:, None], 0, 255)
        return Image.fromarray(np.clip(rgb + 0.5, 0, 255).astype(np.uint8))

    def _flash(self, strength: float, smoke: float, dx: float, dy: float) -> Image.Image:
        out = Image.new('RGBA', self.cv.can, (0, 0, 0, 0))
        d = ImageDraw.Draw(out)
        k = self.k * self.fx_scale
        mx, my = self.muzzle[0] + self.cv.pad + dx, self.muzzle[1] + self.cv.pad + dy
        if strength > 0:
            r = 26 * strength * k
            star = []
            for j in range(16):  # 8-point starburst
                rr = r if j % 2 == 0 else r * 0.38
                ang = j * math.pi / 8
                star.append((mx + 6 * k + math.cos(ang) * rr * (1.35 if j % 4 == 0 else 1.0), my + math.sin(ang) * rr))
            d.polygon(star, fill=(255, 214, 92, 235))
            d.ellipse([mx + 6 * k - r * 0.45, my - r * 0.45, mx + 6 * k + r * 0.45, my + r * 0.45], fill=(255, 250, 220, 255))
        if smoke > 0:
            for j, (ox, oy, rad) in enumerate([(10, -2, 9), (24, -8, 12), (40, -13, 14)]):
                ox, oy = ox * self.smoke_drift, oy * (1 + (1 - self.smoke_drift))
                a = round(150 * smoke * (1 - j * 0.22))
                d.ellipse([mx + (ox - rad) * k, my + (oy - rad) * k, mx + (ox + rad) * k, my + (oy + rad) * k], fill=(205, 205, 205, a))
        return out.filter(ImageFilter.GaussianBlur(0.8 * max(1.0, k)))

    def _extra_fx(self, action: str, t: float, dx: float, dy: float) -> list:
        """Layers a subclass adds on top of the hull for one frame (a vehicle has none)."""
        return []

    def frame(self, action: str, i: int, n: int) -> Image.Image:
        t = i / n
        dx = dy = flash = smoke = 0.0
        spin, step = 0.0, None
        if action == 'idle':
            dy = -0.5 * self.bob * (1 - math.cos(2 * math.pi * t))
        elif action == 'move':
            dy = -0.5 * self.bob * (1 - math.cos(4 * math.pi * t))
            spin, step = self.deg * i, i
        elif action == 'fire':  # the hull kicks back as the gun fires, flash at the muzzle, smoke drifts off
            kick, _ = puppet.keyframes(t, [(0, 0, 0), (0.2, 0, 0.3), (0.3, -1, -2.2), (0.55, -0.35, -0.8), (1, 0, 0)])
            dx = kick * self.recoil
            flash = max(0.0, 1 - abs(t - 0.3) / 0.14) if 0.16 <= t <= 0.45 else 0.0
            smoke = max(0.0, min(1.0, (t - 0.28) / 0.1)) * (1 - max(0.0, (t - 0.65) / 0.35)) if t >= 0.28 else 0.0
        elif action == 'hit':  # rocked left and right, settling
            dx = self.shake * (1 - t) * (1 if i % 2 == 0 else -1)
            dy = -0.4 * self.bob * (1 - t)
        else:
            raise ValueError(f'vehicle action "{action}": expected idle, move, fire or hit')
        hull = puppet.Layer(self._hull(step), pivot=(0.0, 0.0))
        parts = [self._place(hull, dx, dy, 0)]
        parts += [self._place(w, dx, dy, spin) for w in self.wheels]
        if self.fx != 'none' and (flash > 0 or smoke > 0):
            parts.append(self._flash(flash, smoke, dx, dy))
        parts += self._extra_fx(action, t, dx, dy)
        out = self.cv.compose(parts)
        if action == 'hit' and self.hit_flash:
            out = hit_flash(out, self.hit_flash * (1 - t))
        return out


class NavalRig(VehicleRig):
    """A ship drawn with its hull cut off at a straight waterline (no water in the drawing). Everything a vehicle does
    (recoil, muzzle flash and smoke, a hit shake) carries over; moving and idling differ because a hull on water rocks.

    `rock` (default 3.2 degrees) is the roll about the keel's mid-point, so the bow and the stern trade places going up and
    down; an idling ship rocks at half that. `bob` (default 0.07, the heave) is much bigger than a vehicle's: anything smaller does not read at game size. While it moves, white
    foam rides the bow and a short wake trails the stern, both at the waterline (`foam`: scale, default 1). The foam is white
    and pale blue, never red, so the tint key cannot pick it up.
    """

    def __init__(self, rgba: np.ndarray, rig: dict):
        super().__init__(rgba, {'bob': 0.07, **rig})
        self.rock = rig.get('rock', 3.2)
        self.foam = rig.get('foam', 1.0)
        self.keel = ((self.x0 + self.x1) / 2, float(self.y1))  # the roll pivots here: the middle of the waterline

    def _foam(self, phase: float, dx: float, dy: float) -> Image.Image:
        out = Image.new('RGBA', self.cv.can, (0, 0, 0, 0))
        d = ImageDraw.Draw(out)
        bw = self.x1 - self.x0 + 1
        u = bw / 256.0 * self.foam
        bx, by = self.x1 + self.cv.pad + dx, self.y1 + self.cv.pad + dy - 2 * u  # the bow tip, at the waterline
        sx = self.x0 + self.cv.pad + dx
        swell = 0.75 + 0.25 * math.sin(2 * math.pi * phase)
        for ox, oy, rad in [(-4, 0, 7), (4, -1, 6), (11, 0, 4.5), (-14, 1, 5)]:  # a lump of foam hugging the bow
            r = rad * u * swell
            d.ellipse([bx + ox * u - r, by + oy * u - r * 0.7, bx + ox * u + r, by + oy * u + r * 0.7], fill=(247, 250, 255, 225))
        for ox, oy, rad in [(2, 1, 6), (-10, 1, 5), (-20, 2, 4)]:  # a short wake behind the stern
            r = rad * u * (1.1 - 0.25 * math.sin(2 * math.pi * phase))
            d.ellipse([sx - ox * u - r * 1.3, by + oy * u - r * 0.6, sx - ox * u + r * 1.3, by + oy * u + r * 0.6], fill=(214, 232, 247, 190))
        return out.filter(ImageFilter.GaussianBlur(0.7 * max(1.0, u)))

    def _extra_fx(self, action: str, t: float, dx: float, dy: float) -> list:
        if action == 'fire' and self.fx == 'missile' and t >= 0.25:
            return [self._missile(t, dx, dy)]
        return []

    def _missile(self, t: float, dx: float, dy: float) -> Image.Image:
        """`attack_fx: "missile"` (a missile submarine): a missile climbs out of the `muzzle` hatch on a tongue of flame, its
        smoke trail hanging in the air behind it, then fades at the top of the climb. It rises about half the hull's height
        (a taller climb would grow the row's box and shrink the hull). Grey, white, yellow and orange, never red."""
        out = Image.new('RGBA', self.cv.can, (0, 0, 0, 0))
        d = ImageDraw.Draw(out)
        u = (self.x1 - self.x0 + 1) / 256.0
        bh = self.y1 - self.y0 + 1
        mx, my = self.muzzle[0] + self.cv.pad + dx, self.muzzle[1] + self.cv.pad + dy
        tilt = math.radians(8)
        ux, uy = math.sin(tilt), -math.cos(tilt)  # the climb direction: up, leaning slightly to the bow
        def at(travel: float) -> tuple[float, float]:
            return mx + ux * travel, my + uy * travel
        prog = (t - 0.25) / 0.75
        travel = 0.42 * bh * prog ** 1.5
        fade = 1.0 - max(0.0, (prog - 0.8) / 0.2)
        for j in range(5):  # smoke puffs left along the climb, older ones bigger and fainter
            f = j / 5
            if f * travel < 1:
                continue
            px, py = at(travel * f)
            r = (8 + 10 * (prog - f * prog)) * u * 1.6
            d.ellipse([px - r, py - r, px + r, py + r], fill=(196, 198, 204, round(210 * fade * (1 - f * 0.45))))
        L, W = 30 * u * 1.6, 6.0 * u * 1.6
        hx, hy = at(travel + 0.9 * L)  # the tail starts at the hatch, so the missile never overlaps the hull
        flame_len = 18 * u * 1.6 * min(1.0, prog * 3.0)  # the flame builds as it clears the deck
        px, py = -uy, ux  # the missile's side axis
        tail = (hx - ux * L, hy - uy * L)
        flame = (tail[0] - ux * flame_len, tail[1] - uy * flame_len)
        d.polygon([(tail[0] + px * W * 0.9, tail[1] + py * W * 0.9), (tail[0] - px * W * 0.9, tail[1] - py * W * 0.9), flame], fill=(255, 176, 60, round(235 * fade)))
        d.polygon([(tail[0] + px * W * 0.45, tail[1] + py * W * 0.45), (tail[0] - px * W * 0.45, tail[1] - py * W * 0.45), (tail[0] - ux * flame_len * 0.56, tail[1] - uy * flame_len * 0.56)], fill=(255, 244, 200, round(250 * fade)))
        body = [(tail[0] + px * W, tail[1] + py * W), (hx - ux * 3 * u * 1.6 + px * W, hy - uy * 3 * u * 1.6 + py * W), (hx + ux * 5 * u * 1.6, hy + uy * 5 * u * 1.6),
                (hx - ux * 3 * u * 1.6 - px * W, hy - uy * 3 * u * 1.6 - py * W), (tail[0] - px * W, tail[1] - py * W)]
        d.polygon(body, fill=(226, 230, 237, round(255 * fade)), outline=(78, 84, 96, round(255 * fade)))
        return out.filter(ImageFilter.GaussianBlur(0.6 * max(1.0, u)))

    def _ram(self, i: int, n: int) -> Image.Image:
        """`attack_fx: "ram"` (an ancient galley): no gun. The hull draws back, surges forward by `recoil` (use ~0.06) as the
        ram strikes, a burst of white foam breaks at the bow on impact, then it settles. The foam is white and pale blue."""
        t = i / n
        surge, = puppet.keyframes(t, [(0, 0), (0.25, -0.35), (0.45, 1.0), (0.6, 0.85), (1, 0)])
        dy = -0.5 * self.bob * (1 - math.cos(4 * math.pi * t))
        ang = 0.5 * self.rock * math.sin(2 * math.pi * t)
        hull = puppet.Layer(self._hull(None), pivot=self.keel)
        parts = [self._place(hull, surge * self.recoil, dy, ang)]
        if 0.4 <= t <= 0.85:
            parts.append(self._foam(0.5 + 1.5 * (t - 0.4), surge * self.recoil, dy))
        return self.cv.compose(parts)

    def frame(self, action: str, i: int, n: int) -> Image.Image:
        if action == 'fire' and self.fx == 'ram':
            return self._ram(i, n)
        if action not in ('idle', 'move'):
            return super().frame(action, i, n)
        t = i / n
        moving = action == 'move'
        dy = -0.5 * self.bob * (1 - math.cos(4 * math.pi * t))
        ang = self.rock * (1.0 if moving else 0.5) * math.sin(2 * math.pi * t)
        hull = puppet.Layer(self._hull(None), pivot=self.keel)
        parts = [self._place(hull, 0, dy, ang)]
        if moving:
            parts.append(self._foam(t, 0, dy))
        return self.cv.compose(parts)


def flight_prop(alpha: np.ndarray) -> tuple[float, float, float]:
    """The drawn propeller of an aircraft facing right, from the drawing alone: (nose_x, centre_y, half_height) in source px.
    The edge-on blade is the right-most thin vertical sliver, so its rows are those occupied in the last 2% of the figure's
    width; the spinning disc it traces is as tall as the blade itself."""
    ys, xs = np.where(alpha)
    x0, x1 = int(xs.min()), int(xs.max())
    sliver = alpha[:, max(x0, x1 - max(2, round(0.02 * (x1 - x0 + 1)))):x1 + 1]
    rows = np.where(sliver.any(1))[0]
    return float(x1), (float(rows.min()) + float(rows.max())) / 2, (float(rows.max()) - float(rows.min()) + 1) / 2


def flight_muzzle(alpha: np.ndarray, rig: dict) -> tuple[float, float]:
    """Where an aircraft's nose gun fires from: `rig['muzzle']` (fractions of the figure box) or, by default, just behind the
    propeller (2% of the width) and above the hub (30% of the blade's half-height), where a synchronised gun sits."""
    if 'muzzle' in rig:
        return vehicle_muzzle(alpha, rig)
    ys, xs = np.where(alpha)
    bw = int(xs.max()) - int(xs.min()) + 1
    nose, cy, hh = flight_prop(alpha)
    return nose - 0.02 * bw, cy - 0.3 * hh


class FlightRig(VehicleRig):
    """An aircraft drawn in level flight with its propeller stopped and edge-on. It never touches the ground, so the loops
    are all in the air: a heave, a pitch of the nose, and a propeller blur that turns the drawn blade into a spinning disc.

    `bob` (default 0.05, a fraction of the height) is the heave; `pitch` (default 4 degrees) the nose rising and dipping
    about the middle of the aircraft, nose up while it climbs. `prop`: [x, y, half_height] as fractions of the figure's box
    (default: read from the drawn blade, see `flight_prop`), or false for none (a jet); `prop_width` (0.02 of the width) is the disc's half-width. The blur is a soft grey
    disc whose strength alternates every frame so it shimmers; it is never red, so the tint key cannot pick it up. Fire
    flashes at `muzzle` (see `flight_muzzle`) with a small kick (`attack_fx: "bomb"` drops a bomb from there instead, `"missile"` launches one forward); hit jolts the aircraft and dips the nose.

    `rotor` (a helicopter, drawn with its main rotor flat above everything else): {cut, hub, hub_half, tail}. All rows above
    `cut` (a fraction of the figure's height) are the rotor; the two blades beyond `hub_half` of `hub` (fractions of the
    width) shorten towards the mast and reach out again, which reads as a spin from the side, over a faint sweep. `tail`:
    [x, y, radius] of the tail rotor (x and y as fractions of the box, radius of the width), which gets a disc and turning streaks.
    """

    def __init__(self, rgba: np.ndarray, rig: dict):
        super().__init__(rgba, {'bob': 0.05, **rig})
        self.pitch = rig.get('pitch', 4.0)
        bw, bh = self.x1 - self.x0 + 1, self.y1 - self.y0 + 1
        alpha = rgba[..., 3] > 40
        self.centre = ((self.x0 + self.x1) / 2, (self.y0 + self.y1) / 2)
        self.prop_width = rig.get('prop_width', 0.02)
        spec = rig.get('prop', True)
        if spec is False:
            self.prop = None
        elif spec is True:
            _, py, hh = flight_prop(alpha)
            self.prop = (float(self.x1), py, hh)
        else:
            self.prop = (self.x0 + spec[0] * bw, self.y0 + spec[1] * bh, spec[2] * bh)
        self.muzzle = flight_muzzle(alpha, rig)
        self.missile_scale = float(rig.get('missile_scale', 1.0))
        self.size = (rgba.shape[1], rgba.shape[0])
        self.rotor = rig.get('rotor')
        if self.rotor is not None:
            cut = int(round(self.y0 + self.rotor['cut'] * bh))
            half = self.rotor.get('hub_half', 0.07) * bw
            hub = self.x0 + self.rotor['hub'] * bw
            left, right = int(round(hub - half)), int(round(hub + half))
            self.blades = []  # (image, root_x): each blade is squashed towards its own root at the hub
            keep = np.zeros(alpha.shape, bool)  # a tail rotor that reaches above `cut` is not part of the main rotor
            if 'tail' in self.rotor:
                fx, fy, fr = self.rotor['tail']
                yy, xx = np.mgrid[0:alpha.shape[0], 0:alpha.shape[1]]
                keep = (xx - self.x0 - fx * bw) ** 2 + (yy - self.y0 - fy * bh) ** 2 <= (1.15 * fr * bw) ** 2
            for lo, hi, root in ((0, left, left), (right, rgba.shape[1], right)):
                blade = np.zeros_like(rgba)
                blade[:cut, lo:hi] = rgba[:cut, lo:hi]
                blade[keep] = 0
                self.blades.append((Image.fromarray(blade), root))
                above = np.zeros(alpha.shape, bool)
                above[:cut, lo:hi] = True
                self.rgb[above & ~keep, 3] = 0
            self.rotor_y = float(np.where(alpha[:cut].any(1))[0].mean())

    def _prop_layer(self, i: int):
        img = Image.new('RGBA', self.size, (0, 0, 0, 0))
        px, py, hh = self.prop
        half_w = max(2.0, self.prop_width * (self.x1 - self.x0 + 1)) * (1.0 if i % 2 else 0.6)  # flickers wide/narrow
        a = 190 + 40 * (i % 2)  # alternate frames so the disc shimmers
        ImageDraw.Draw(img).ellipse([px - half_w, py - hh, px + half_w, py + hh], fill=(205, 205, 200, a))
        return puppet.Layer(img.filter(ImageFilter.GaussianBlur(max(0.8, half_w * 0.25))), pivot=self.centre)

    def frame(self, action: str, i: int, n: int) -> Image.Image:
        t = i / n
        dx = dy = ang = flash = 0.0
        if action == 'idle':
            dy = 0.4 * self.bob * math.cos(2 * math.pi * t)
            ang = -0.3 * self.pitch * math.sin(2 * math.pi * t)
        elif action == 'move':
            dy = self.bob * math.cos(2 * math.pi * t)
            ang = -self.pitch * math.sin(2 * math.pi * t)
        elif action == 'fire':
            kick, _ = puppet.keyframes(t, [(0, 0, 0), (0.2, 0, 0.3), (0.3, -1, -2.2), (0.55, -0.35, -0.8), (1, 0, 0)])
            dx = 0.5 * kick * self.recoil
            flash = max(0.0, 1 - abs(t - 0.3) / 0.14) if 0.16 <= t <= 0.45 else 0.0
        elif action == 'hit':
            dx = self.shake * (1 - t) * (1 if i % 2 == 0 else -1)
            dy = -0.4 * self.bob * (1 - t)
            ang = 2 * self.pitch * (1 - t)
        else:
            raise ValueError(f'flight action "{action}": expected idle, move, fire or hit')
        body = puppet.Layer(self._hull(None), pivot=self.centre)
        parts = [self._place(body, dx, dy, ang)]
        if self.rotor is not None:
            parts += [self._place(layer, dx, dy, ang) for layer in self._rotor_layers(i)]
        if self.prop is not None:
            parts.append(self._place(self._prop_layer(i), dx, dy, ang))
        if action == 'fire' and self.fx == 'bomb':
            if 0.2 <= t <= 0.9:
                parts.append(self._place(self._bomb_layer(), dx, dy + (t - 0.2) * 0.32 * (self.y1 - self.y0 + 1), 0.0))
        elif action == 'fire' and self.fx == 'missile':
            if 0.2 <= t <= 0.9:
                parts.append(self._place(self._air_missile((t - 0.2) / 0.7), dx, dy, 0.0))
        elif flash > 0 and self.fx != 'none':  # an unarmed aircraft only kicks
            parts.append(self._flash(flash, 0.0, dx, dy))
        return self.cv.compose(parts)

    def _rotor_layers(self, i: int) -> list:
        """The main blades at one of four lengths over a faint sweep, and the tail rotor's disc. Grey only, so the tint key
        leaves it alone."""
        squash = (1.0, 0.68, 0.36, 0.68)[i % 4]
        bw = self.x1 - self.x0 + 1
        thick = max(3.0, 0.012 * bw)
        sweep = Image.new('RGBA', self.size, (0, 0, 0, 0))
        ImageDraw.Draw(sweep).ellipse([self.x0, self.rotor_y - thick, self.x1, self.rotor_y + thick], fill=(190, 194, 200, 90))
        sweep = sweep.filter(ImageFilter.GaussianBlur(thick * 0.4))
        for blade, root in self.blades:
            # output x samples the source at root + (x - root) / squash
            squashed = blade.transform(self.size, Image.AFFINE, (1 / squash, 0, root * (1 - 1 / squash), 0, 1, 0),
                                       resample=Image.BILINEAR)
            sweep.alpha_composite(squashed)
        layers = [puppet.Layer(sweep, pivot=self.centre)]
        if 'tail' in self.rotor:
            fx, fy, fr = self.rotor['tail']
            cx, cy = self.x0 + fx * bw, self.y0 + fy * (self.y1 - self.y0 + 1)
            r = fr * bw
            disc = Image.new('RGBA', self.size, (0, 0, 0, 0))
            d = ImageDraw.Draw(disc)
            d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=(190, 194, 200, 130))
            a = math.radians(50 * i)
            for turn in (0.0, math.pi):
                d.line([cx, cy, cx + r * math.cos(a + turn), cy + r * math.sin(a + turn)], fill=(70, 74, 82, 235),
                       width=max(2, round(0.2 * r)))
            d.ellipse([cx - 0.16 * r, cy - 0.16 * r, cx + 0.16 * r, cy + 0.16 * r], fill=(40, 42, 48, 255))
            layers.append(puppet.Layer(disc, pivot=self.centre))
        return layers

    def _air_missile(self, prog: float):
        """`attack_fx: "missile"`: a missile drops clear of `muzzle` and streaks forward on a long flame. It starts aft and ends
        at the nose, so the row's box does not grow sideways and shrink the aircraft. White, yellow and orange, never red."""
        img = Image.new('RGBA', self.size, (0, 0, 0, 0))
        mx, my = self.muzzle
        bw, bh = self.x1 - self.x0 + 1, self.y1 - self.y0 + 1
        length, h = 0.2 * bw * self.missile_scale, 0.055 * bw * self.missile_scale
        x = mx + (self.x1 - 0.5 * length - mx) * prog ** 1.3
        y = my + 0.08 * bh * min(1.0, prog * 3.0)
        d = ImageDraw.Draw(img)
        tail = x - 0.5 * length
        flame = 0.3 * bw * self.missile_scale * min(1.0, 0.3 + prog * 2.0)
        d.polygon([(tail, y - h), (tail, y + h), (tail - flame, y)], fill=(255, 150, 40, 240))
        d.polygon([(tail, y - 0.55 * h), (tail, y + 0.55 * h), (tail - 0.6 * flame, y)], fill=(255, 244, 190, 255))
        line = max(1, round(0.18 * h))
        d.polygon([(tail, y - 1.6 * h), (tail + 0.3 * length, y), (tail, y + 1.6 * h)], fill=(150, 156, 168, 255),
                  outline=(20, 22, 26, 255))
        nose, shoulder = x + 0.5 * length, x + 0.2 * length
        d.polygon([(tail, y - 0.6 * h), (shoulder, y - 0.6 * h), (nose, y), (shoulder, y + 0.6 * h), (tail, y + 0.6 * h)],
                  fill=(244, 246, 250, 255), outline=(20, 22, 26, 255), width=line)
        return puppet.Layer(img, pivot=self.centre)

    def _bomb_layer(self):
        """A falling bomb, nose right, released at `muzzle`. Solid olive-drab with a dark outline, unlike the grey airframe above it."""
        img = Image.new('RGBA', self.size, (0, 0, 0, 0))
        mx, my = self.muzzle
        length = 0.2 * (self.x1 - self.x0 + 1)
        h = 0.34 * length
        d = ImageDraw.Draw(img)
        line = max(1, round(0.08 * h))
        dark = (20, 22, 26, 255)
        d.polygon([(mx - 0.8 * length, my - 0.75 * h), (mx - 0.2 * length, my), (mx - 0.8 * length, my + 0.75 * h)],
                  fill=(120, 126, 92, 255), outline=dark)
        d.ellipse([mx - 0.5 * length, my - h / 2, mx + 0.5 * length, my + h / 2], fill=(74, 82, 54, 255),
                  outline=dark, width=line)
        d.line([mx - 0.25 * length, my - 0.22 * h, mx + 0.25 * length, my - 0.22 * h], fill=(200, 208, 170, 255), width=line)
        return puppet.Layer(img, pivot=self.centre)


GIVEN_KINDS = ('vehicle', 'naval', 'flight')  # rigs that return where the drawing's centre falls in each crop (anchor 'given')
RIG_CLASSES = {'vehicle': VehicleRig, 'naval': NavalRig, 'flight': FlightRig}


def rig_source_image(spec: dict, sources: Path, ref: str) -> np.ndarray:
    """uint8 RGBA drawing a rig is cut from. A plain name is the whole image when it has real transparency (the rig's
    coordinates then refer to that image); a '<image>#<index>' reference, or an image on a magenta field, is one keyed figure."""
    if '#' not in ref:
        whole = np.array(Image.open(find_source(sources, ref)).convert('RGBA'))
        if background_kind(whole) == 'transparent':
            return whole
    return load_source_figure(spec, sources, ref)


def walk_frames(rgba: np.ndarray, rig: dict, n: int):
    """`n` frames of a loop built in code from one drawing (uint8 RGBA), as (rgba float crop, mask crop). Cut positions not
    given in `rig` are calibrated from the drawing. A `"kind": "vehicle"` rig plays its `action` (default move) and returns
    (crop, mask, fx, lift) instead: fx is where the drawing's centre falls in the crop and lift how many source px the
    crop's bottom sits above the drawing's own (bounce), so a recoil or a bounce is kept when the sheet is packed rather
    than cancelled by aligning every crop on its own bottom and centre."""
    kind = rig.get('kind')
    given = kind in GIVEN_KINDS
    r = (RIG_CLASSES[kind] if given else QuadRig if kind == 'mounted' else LegRig)(rgba, {**rig, **calibrate(rgba, rig)})
    out = []
    for i in range(n):
        im = np.array(r.frame(rig.get('action', 'move'), i, n) if given else r.frame(i, n)).astype(np.float32) / 255.0
        ys, xs = np.where(im[..., 3] > 0.02)
        y0, y1, x0, x1 = ys.min(), ys.max() + 1, xs.min(), xs.max() + 1
        crop, mask = im[y0:y1, x0:x1], im[y0:y1, x0:x1, 3] > 0.5
        out.append((crop, mask, r.rest_x - x0, r.rest_bottom - y1) if given else (crop, mask))
    return out


def load_source_figure(spec: dict, sources: Path, ref: str) -> np.ndarray:
    """uint8 RGBA crop of one drawn figure. `ref` is an image name ('a', a one-figure image) or '<image>#<index>' (figure
    `index`, in reading order, of the strip that uses that image: 'd#2' is the third damage tier)."""
    name, _, idx = ref.partition('#')
    for st in spec['states']:
        if st.get('file') == name:
            figs = load_figures(find_source(sources, name), st['cells'], st.get('grid'))
            rgba, _ = clean_rgba(*figs[int(idx or 0)])
            if st.get('despillMagenta'):  # a rig cut from this drawing (move, fire, hit) must not bring the bleed back
                rgba = drop_magenta(rgba)
            return (rgba * 255 + 0.5).astype(np.uint8)
    raise SystemExit(f'source reference "{ref}": no state in the spec uses image "{name}"')


def tint_fraction(path: Path, figures, key: dict) -> float:
    """Share of the figures' pixels that the civ-tint key picks up (about a tenth of a healthy tunic-and-cloak figure)."""
    img = np.array(Image.open(path).convert('RGBA'))
    inside = np.zeros(img.shape[:2], bool)
    for _, m, _ in figures:
        inside |= m
    mem = puppet.tint_membership(img, key) > 0.5
    return float((mem & inside).sum()) / max(1, int(inside.sum()))


def check_rigs(spec: dict, sources: Path, cuts: dict | None = None) -> list[Finding]:
    """Can every drawing a rig is cut from be cut? The master must (error); a damage tier that cannot is only a warning,
    because that tier then walks like its neighbour. The cut positions found are stored in `cuts[ref]` when given."""
    findings: list[Finding] = []
    for st in spec['states']:
        rig = st.get('rig')
        if not rig:
            continue
        for k, ref in enumerate(rig.get('sources') or [rig['source']]):
            try:
                cut = calibrate(rig_source_image(spec, sources, ref), rig)
            except (RigCutError, FigureError) as e:
                findings.append(Finding('error' if k == 0 else 'warn', ref, 'rig_cut', str(e)))
                continue
            if cuts is not None:
                cuts[ref] = cut
    return findings


def probe(spec: dict, sources: Path) -> list[Finding]:
    """Everything worth knowing about the source images before a build: can each be cut into the expected figures, are they
    big enough, do any run off the edge, and does any carry more team colour than the master (a leak)."""
    findings: list[Finding] = []
    key = spec['tint']
    fractions: dict[str, float] = {}
    for st in spec['states']:
        if not st.get('file'):
            continue  # a state built in code from another image
        path = find_source(sources, st['file'])
        try:
            figs = load_figures(path, st['cells'], st.get('grid'), findings)
        except FigureError as e:
            findings.append(Finding('error', e.image, e.code, e.message))
            continue
        for _, m, (x0, y0, x1, y1) in figs:
            if y1 - y0 < SMALL_FIGURE_PX:
                findings.append(Finding('warn', path.name, 'small', f'a figure is only {y1 - y0}px tall (under '
                                        f'{SMALL_FIGURE_PX}): ask for fewer figures per row or a bigger image'))
                break
        fractions[st['file']] = tint_fraction(path, figs, key)
    findings.extend(check_rigs(spec, sources))
    master = next((st['file'] for st in spec['states'] if st.get('file') in fractions), None)
    if master is not None:
        base = fractions[master]
        for name, frac in fractions.items():
            if name != master and frac > 1.5 * base and frac - base > 0.02:
                findings.append(Finding('warn', name, 'tint_leak', f'{frac:.0%} of the figure takes the team colour against '
                                        f'{base:.0%} in the master "{master}": a colour other than the tunic or cloak is '
                                        'close to red'))
    return findings


def build(spec_path: Path, sources: Path, out_dir: Path) -> None:
    spec = json.loads(spec_path.read_text())
    uid = spec['id']
    fr = spec['frame']
    rest_h = float(fr['restHeight'])
    base_y = int(fr['baseline'])
    H = int(fr['height'])
    key = spec['tint']

    # pass 1: cut every drawn strip and, where it has rest frames, give it a scale from their height. A rig state is built
    # afterwards (it needs the scale of the drawing it is cut from) and fills the slot it holds here, so rows keep spec order
    slots: list[list[dict]] = []
    by_state: dict[str, dict] = {}
    rig_states: list[tuple[dict, list[dict]]] = []
    # a drawn row's default anchor is the boots; for a flight or naval unit it is the drawing's centre, like its built rows
    default_anchor = 'center' if any((st.get('rig') or {}).get('kind') in ('flight', 'naval') for st in spec['states']) else 'feet'
    for st in spec['states']:
        if st.get('rig'):
            group: list[dict] = []
            slots.append(group)
            rig_states.append((st, group))
            continue
        try:
            figs = load_figures(find_source(sources, st['file']), st['cells'], st.get('grid'))
        except FigureError as e:
            raise SystemExit(str(e))
        prepared = [clean_rgba(*f) for f in figs]
        if st.get('despillMagenta'):
            # smoke and flame the generator blended with the magenta key come back purple inside the figure, where the edge fill
            # cannot reach: grey every clearly magenta pixel (the team colour is red, so it is never in this band)
            prepared = [(drop_magenta(rgba), m) for rgba, m in prepared]
        heights = [m.shape[0] for _, m in prepared]
        steel = [steel_area(rgba, m) for rgba, m in prepared]
        scale = None
        if not st.get('matchSteelTo'):
            ref = st.get('restFrames') or list(range(len(prepared)))
            # a drawing whose proportions differ from the master's (a long hull drawn lower) may name its own rest height so
            # the unit keeps one length across states
            scale = float(st.get('restHeight', rest_h)) / float(np.median([heights[i] for i in ref]))
        frame_scales = None
        if st.get('normalizeGroundSpan') and scale is not None:
            # a drawn unit whose wheels never move (a siege engine) is drawn at a slightly different size in every cell by the
            # generator: scale each frame so the width of its lowest rows (the wheels) matches the median of the rest frames
            spans = [ground_span(m) for _, m in prepared]
            ref_span = float(np.median([spans[i] for i in (st.get('restFrames') or range(len(prepared)))]))
            frame_scales = [scale * ref_span / sp for sp in spans]
        if st.get('normalizeRear') and scale is not None:
            # an animal the generator drew a little larger or smaller in some cells (a lunge, a raised trunk): scale each frame so
            # the height of its rear 30% (hindquarters and hind legs; the trunk, tusks and a lowered head are in the front) matches
            # the median of the rest frames, so the body keeps one size across the row
            def rear(m: np.ndarray) -> float:
                a = m > 0.5
                xs = np.where(a.any(0))[0]
                ys = np.where(a[:, xs[0]:xs[0] + int((xs[-1] - xs[0]) * 0.3) + 1].any(1))[0]
                return float(ys[-1] - ys[0] + 1)
            sizes = [rear(m) for _, m in prepared]
            ref_size = float(np.median([sizes[i] for i in (st.get('restFrames') or range(len(prepared)))]))
            frame_scales = [scale * ref_size / sz for sz in sizes]
        if st.get('normalizeArea') and scale is not None:
            # an animal with no stable hindquarters to measure (a lizard whose rear is a thin tail): scale each frame so the
            # area of its opaque body matches the median of the rest frames, so a collapsed or crouched pose keeps one size
            areas = [float((m > 0.5).sum()) for _, m in prepared]
            ref_area = float(np.median([areas[i] for i in (st.get('restFrames') or range(len(prepared)))]))
            frame_scales = [scale * (ref_area / ar) ** 0.5 for ar in areas]
        row = {'state': st['state'], 'fps': st['fps'], 'loop': st.get('loop', True), 'prepared': prepared,
               'frame_scales': frame_scales, 'lift_fracs': st.get('liftFractions'), 'stones': st.get('stones') or [],
               'steel': float(np.median(steel)), 'scale': scale, 'note': st.get('note', ''),
               'anchor': st.get('anchor', default_anchor), 'match': st.get('matchSteelTo'), 'tier_group': None}
        slots.append([row])
        by_state[st['state']] = row

    # pass 2: a strip with no upright frame takes its scale from the steel area of another strip
    for group in slots:
        for r in group:
            if r['match']:
                ref = by_state[r['match']]
                r['scale'] = ref['scale'] * float(np.sqrt(ref['steel'] / r['steel']))
                print(f'  {r["state"]}: scale from the steel area of "{r["match"]}" ({r["scale"]:.4f})')

    # pass 3: rig states. One row per drawing in rig['sources'] (the master, then e.g. each damage tier), each at the scale
    # of the strip it was cut from, so a wounded unit moves wounded. A drawing the rig cannot cut walks as its neighbour does
    for st, group in rig_states:
        rig = st['rig']
        refs = rig.get('sources') or [rig['source']]
        for k, ref in enumerate(refs):
            name = st['state'] if k == 0 else f'{st["state"]}@{k}'
            origin = st.get('scaleFrom') if k == 0 and st.get('scaleFrom') else next(
                (s['state'] for s in spec['states'] if s.get('file') == ref.partition('#')[0]), None)
            if origin is None:
                raise SystemExit(f'rig source "{ref}" of {st["state"]}: no drawn state uses that image')
            scale = by_state[origin]['scale']
            try:
                prepared = walk_frames(rig_source_image(spec, sources, ref), rig, st['cells'])
            except RigCutError as e:
                if k == 0:
                    raise SystemExit(f'{ref}: {e}')
                print(Finding('warn', ref, 'rig_cut', f'{e}; {name} walks like {group[-1]["state"]}').line())
                # the neighbour's frames are in the neighbour's pixels, so they keep the neighbour's scale (the drawing this
                # tier came from may be a different size in pixels)
                prepared, scale = group[-1]['prepared'], group[-1]['scale']
            group.append({'state': name, 'fps': st['fps'], 'loop': st.get('loop', True), 'prepared': prepared,
                          'steel': 1.0, 'scale': scale, 'note': st.get('note', ''),
                          'anchor': 'given' if rig.get('kind') in GIVEN_KINDS else st.get('anchor', 'feet'), 'match': None,
                          'tier_group': st['state']})
    rows = [r for group in slots for r in group]

    for r in rows:
        # a vehicle rig hands over where the drawing's centre falls in each crop (anchor 'given') and how far the crop sits
        # above the drawing's own bottom (a bounce), so a recoil or a bounce is kept; every other row aligns on its own
        fs = r.get('frame_scales') or [r['scale']] * len(r['prepared'])
        r['frames'] = [(p[0], p[1], fs[k], p[2] if r['anchor'] == 'given' else anchor_x(p[1], r['anchor']))
                       for k, p in enumerate(r['prepared'])]
        r['lifts'] = [p[3] if len(p) > 3 else 0.0 for p in r['prepared']]
        if r.get('lift_fracs'):
            # a drawn leap or hop: every row's boots go on one baseline, which would flatten a jump, so a state may list how far
            # each frame's lowest point sits above the ground as a fraction of the rest height
            r['lifts'] = [float(f) * rest_h / fs[k] for k, f in enumerate(r['lift_fracs'])]

    # one cell width for the whole sheet: the widest reach of any frame from its anchor
    reach = 0.0
    for r in rows:
        for rgba, m, s, fx in r['frames']:
            w = rgba.shape[1]
            reach = max(reach, fx * s, (w - fx) * s)
    W = int(np.ceil((2 * reach + 8) / 16.0) * 16)
    cols = max(len(r['frames']) for r in rows)

    # tint reference value: p90 of V over every red pixel of every frame
    vals = []
    for r in rows:
        for rgba, m, s, fx in r['frames']:
            u8 = (rgba * 255).astype(np.uint8)
            mem = puppet.tint_membership(u8, key)
            _, _, v = puppet.rgb_to_hsv_arrays(rgba[..., :3])
            vals.append(v[mem > 0.5])
    vref = float(np.percentile(np.concatenate(vals), 90))

    sheet = np.zeros((len(rows) * H, cols * W, 4), np.float32)
    msheet = np.zeros_like(sheet)
    report = []
    for ri, r in enumerate(rows):
        for ci, (rgba, m, s, fx) in enumerate(r['frames']):
            u8 = (rgba * 255 + 0.5).astype(np.uint8)
            base, mask = puppet.split_base_and_mask(u8, key, vref)
            sb, sm = scale_premult(base, s), scale_premult(mask, s)
            ox = round(W / 2 - fx * s)
            oy = base_y - sb.shape[0] - round(r['lifts'][ci] * s)
            cell, mcell = np.zeros((H, W, 4), np.float32), np.zeros((H, W, 4), np.float32)
            paste(cell, sb, ox, oy)
            paste(mcell, sm, ox, oy)
            for stone in r.get('stones') or []:
                if stone['frame'] == ci:
                    draw_stone(cell, stone)
            sheet[ri * H:(ri + 1) * H, ci * W:(ci + 1) * W] = cell
            msheet[ri * H:(ri + 1) * H, ci * W:(ci + 1) * W] = mcell
            if oy < 0 or ox < 0 or ox + sb.shape[1] > W:
                report.append(f'  CLIPPED {r["state"]} frame {ci}: ox={ox} oy={oy} size={sb.shape[1]}x{sb.shape[0]} cell={W}x{H}')
        print(f'  {r["state"]:7s} {len(r["frames"])} frames  scale {r["scale"]:.4f}  anchor {r["anchor"]}')

    out_dir.mkdir(parents=True, exist_ok=True)
    to_img = lambda a: Image.fromarray((np.clip(a, 0, 1) * 255 + 0.5).astype(np.uint8))
    to_img(sheet).save(out_dir / 'sheet.png', optimize=True)
    to_img(msheet).save(out_dir / 'mask.png', optimize=True)
    manifest = {
        'id': uid, 'family': spec.get('family'), 'cellWidth': W, 'cellHeight': H, 'cols': cols, 'rows': len(rows),
        'baseline': base_y, 'restHeight': rest_h,
        'states': {r['state']: {'row': i, 'frames': len(r['frames']), 'fps': r['fps'], 'loop': r['loop'], 'note': r['note']}
                   for i, r in enumerate(rows)},
        'sheet': 'sheet.png', 'mask': 'mask.png', 'facing': 'right',
    }
    tiers: dict[str, list[str]] = {}
    for r in rows:
        if r['tier_group']:
            tiers.setdefault(r['tier_group'], []).append(r['state'])
    tiers = {k: v for k, v in tiers.items() if len(v) > 1}
    if tiers:  # a rigged loop built from several drawings (the master, then each damage tier): the rows to choose between
        manifest['tiers'] = tiers
    (out_dir / 'manifest.json').write_text(json.dumps(manifest, indent=2) + '\n')
    (out_dir / 'manifest.js').write_text('window.STRIP_MANIFEST = ' + json.dumps(manifest, indent=2) + ';\n')

    used = sum(len(r['frames']) for r in rows)
    kb = (out_dir / 'sheet.png').stat().st_size / 1024 + (out_dir / 'mask.png').stat().st_size / 1024
    print(f'{uid}: {cols}x{len(rows)} cells of {W}x{H}px ({used} drawn frames in {len(rows) * cols} slots), vref {vref:.3f}, '
          f'{kb:.0f} KB (sheet+mask)')
    for line in report:
        print(line)

    # human review sheet: civ colour applied, on map green
    prev = REPO / '.verification' / 'strips' / uid
    prev.mkdir(parents=True, exist_ok=True)
    col = np.array([0x1d, 0x4a, 0x8c]) / 255.0
    tinted = sheet.copy()
    tinted[..., :3] = sheet[..., :3] * (1 - msheet[..., 3:4]) + sheet[..., :3] * col * msheet[..., 3:4]
    bg = Image.new('RGBA', to_img(tinted).size, (143, 191, 106, 255))
    bg.alpha_composite(to_img(tinted))
    bg.convert('RGB').save(prev / 'preview.png')


PROMPT_DIR = REPO / 'scripts' / 'sprite-puppet' / 'strip-prompts'
OPTIONAL_PROMPT_KEYS = {'extra_images': ''}  # spec `prompt` keys a family may use but a unit need not give


def template_parts(path: Path) -> tuple[str, dict[str, dict[str, str]]]:
    """Split a prompt template into its '## Prompt' body and, per '## Family: <name>', its '### <key>' sections."""
    _, _, rest = path.read_text().partition('\n## Prompt\n')
    body, *families = re.split(r'\n## Family: ', rest)
    parsed: dict[str, dict[str, str]] = {}
    for chunk in families:
        name, _, section = chunk.partition('\n')
        parsed[name.strip()] = {m.group(1): m.group(2).strip()
                                for m in re.finditer(r'^### (\w+)\n(.*?)(?=^### |\Z)', section, re.S | re.M)}
    return body.strip(), parsed


def build_prompts(spec: dict, template_dir: Path = PROMPT_DIR) -> tuple[str, str]:
    """The two ChatGPT prompts for a unit: conversation A (the master) and conversation B (damage tiers and one-shot
    actions). The family's sections supply the pose rules and image list; the spec's `prompt` block fills the rest."""
    templates = {kind: template_parts(template_dir / f'{kind}.md') for kind in ('master', 'set')}
    families = sorted(set(templates['master'][1]) & set(templates['set'][1]))
    family = spec.get('family')
    if family not in families:
        raise SystemExit(f'unknown family "{family}": choose one of {", ".join(families)}')
    values = {**OPTIONAL_PROMPT_KEYS, **spec.get('prompt', {})}
    texts, missing = [], []
    for kind in ('master', 'set'):
        body, by_family = templates[kind]
        fields = {**by_family[family], **{k: str(v) for k, v in values.items()}}
        text = body
        for _ in range(4):  # a family section can itself hold placeholders
            text = re.sub(r'\{\{(\w+)\}\}', lambda m: fields.get(m.group(1), m.group(0)), text)
        missing += [k for k in re.findall(r'\{\{(\w+)\}\}', text) if k not in missing]
        texts.append(text)
    if missing:
        raise SystemExit('the spec is missing ' + ', '.join(f'prompt.{k}' for k in missing))
    return texts[0], texts[1]


def prompt_command(spec: dict) -> int:
    a, b = build_prompts(spec)
    out = REPO / '.verification' / 'strips' / spec['id']
    out.mkdir(parents=True, exist_ok=True)
    (out / 'prompt-a.txt').write_text(a + '\n')
    (out / 'prompt-b.txt').write_text(b + '\n')
    print(f'=== CONVERSATION A: the master (a fresh ChatGPT conversation, no attachment) ===\n\n{a}\n')
    print(f'=== CONVERSATION B: the set (a fresh conversation with the approved master attached) ===\n\n{b}\n')
    print(f'saved to {out / "prompt-a.txt"} and {out / "prompt-b.txt"}')
    return 0


def calibrate_command(spec: dict, sources: Path) -> int:
    """Print the cut found for every drawing a rig uses, save it as .verification/strips/<id>/rig.json and draw the cut (red),
    hip (green) and knee (blue) lines on each source in rig-review.png so a wrong cut is visible at a glance."""
    cuts: dict[str, dict] = {}
    findings = check_rigs(spec, sources, cuts)
    for f in findings:
        print(f.line())
    out = REPO / '.verification' / 'strips' / spec['id']
    out.mkdir(parents=True, exist_ok=True)
    (out / 'rig.json').write_text(json.dumps(cuts, indent=2) + '\n')
    tiles = []
    for st in spec['states']:
        rig = st.get('rig')
        for ref in (rig.get('sources') or [rig['source']]) if rig else []:
            if ref not in cuts:
                continue
            print(f'{ref}: ' + ', '.join(f'{k} {v}' for k, v in cuts[ref].items()))
            img = Image.fromarray(rig_source_image(spec, sources, ref))
            bg = Image.new('RGBA', img.size, (200, 200, 200, 255))
            bg.alpha_composite(img)
            d = ImageDraw.Draw(bg)
            for key, colour in (('cut_y', (220, 30, 30)), ('hip_y', (30, 160, 30)), ('knee_y', (30, 60, 220))):
                if key in cuts[ref]:
                    d.line([(0, cuts[ref][key]), (img.size[0], cuts[ref][key])], fill=colour, width=max(2, img.size[1] // 300))
            if 'muzzle_x' in cuts[ref]:  # a vehicle: a cross where the flash will be drawn
                mx, my, rad = cuts[ref]['muzzle_x'], cuts[ref]['muzzle_y'], max(6, img.size[1] // 40)
                d.line([(mx - rad, my), (mx + rad, my)], fill=(220, 30, 30), width=max(2, img.size[1] // 300))
                d.line([(mx, my - rad), (mx, my + rad)], fill=(220, 30, 30), width=max(2, img.size[1] // 300))
            tiles.append(bg.convert('RGB'))
    if tiles:
        height = 700
        tiles = [t.resize((max(1, round(t.size[0] * height / t.size[1])), height)) for t in tiles]
        sheet = Image.new('RGB', (sum(t.size[0] for t in tiles), height), (255, 255, 255))
        x = 0
        for t in tiles:
            sheet.paste(t, (x, 0))
            x += t.size[0]
        sheet.save(out / 'rig-review.png')
        print(f'review image: {out / "rig-review.png"}')
    return 1 if any(f.level == 'error' for f in findings) else 0


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('cmd', choices=['build', 'probe', 'calibrate', 'prompt', 'export'])
    ap.add_argument('spec')
    ap.add_argument('--sources', help='directory with the generated images named in the spec (not needed for prompt)')
    ap.add_argument('--out', help='output directory (default design/png-sprites/previews/<id>)')
    ap.add_argument('--preview', help='export: the built preview directory (default design/png-sprites/previews/<id>)')
    ap.add_argument('--scale', type=float, default=0.75, help='export: scale of every cell (default 0.75)')
    ap.add_argument('--public', help='export: where sheet.png and mask.png go (default public/images/units/<id>)')
    ap.add_argument('--generated', help='export: where <id>.manifest.ts goes (default src/adapters/renderer/sprites/png/generated)')
    ap.add_argument('--max-kb', type=float, help='export: disk budget for sheet and mask')
    ap.add_argument('--max-mib', type=float, help='export: decoded-memory budget for sheet and mask')
    args = ap.parse_args()
    spec_path = Path(args.spec)
    spec_path = spec_path if spec_path.is_absolute() else REPO / spec_path
    spec = json.loads(spec_path.read_text())
    if args.cmd == 'prompt':
        return prompt_command(spec)
    if args.cmd == 'export':
        exporter = _load_export()
        where = lambda given, default: Path(given) if given else default
        exporter.export(
            spec,
            where(args.preview, REPO / 'design' / 'png-sprites' / 'previews' / spec['id']),
            args.scale,
            where(args.public, REPO / 'public' / 'images' / 'units' / spec['id']),
            where(args.generated, REPO / 'src' / 'adapters' / 'renderer' / 'sprites' / 'png' / 'generated'),
            args.max_kb if args.max_kb is not None else exporter.MAX_DISK_KB,
            args.max_mib if args.max_mib is not None else exporter.MAX_DECODED_MIB,
        )
        return 0
    if not args.sources:
        ap.error(f'{args.cmd} needs --sources')
    if args.cmd == 'probe':
        findings = probe(spec, Path(args.sources))
        for f in findings:
            print(f.line())
        errors = sum(f.level == 'error' for f in findings)
        print(f'{spec["id"]}: {errors} errors, {sum(f.level == "warn" for f in findings)} warnings')
        return 1 if errors else 0
    if args.cmd == 'calibrate':
        return calibrate_command(spec, Path(args.sources))
    out = Path(args.out) if args.out else REPO / 'design' / 'png-sprites' / 'previews' / spec['id']
    build(spec_path, Path(args.sources), out)


if __name__ == '__main__':
    sys.exit(main())
