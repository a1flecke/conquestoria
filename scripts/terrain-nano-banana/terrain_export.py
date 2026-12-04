"""Deterministic conversion of a Gemini quadrant sheet into game terrain atlases."""

import math

from PIL import Image, ImageDraw, ImageOps

GUTTER = 2
TIERS = (64, 128, 256)


def split_variants(sheet: Image.Image) -> list[Image.Image]:
    """Crop the four equal, full-bleed tiles in reading order."""
    width, height = sheet.size
    if width < 512 or height < 512 or abs(width - height) > min(width, height) * .05:
        raise ValueError('Expected a square 2-by-2 sheet of at least 512 pixels per side.')
    return [
        sheet.crop((x * width // 2, y * height // 2, (x + 1) * width // 2, (y + 1) * height // 2))
        for y in range(2)
        for x in range(2)
    ]


def export_atlas(variants: list[Image.Image], height: int) -> Image.Image:
    if len(variants) != 4 or height not in TIERS:
        raise ValueError('An atlas requires four variants and a supported resolution.')
    width = 2 * round(height * math.sqrt(3) / 4)
    mask = Image.new('L', (width * 4, height * 4))
    ImageDraw.Draw(mask).polygon([
        (width * 2, 0), (width * 4, height), (width * 4, 3 * height),
        (width * 2, 4 * height), (0, 3 * height), (0, height),
    ], fill=255)
    mask = mask.resize((width, height), Image.Resampling.LANCZOS)
    pitch_x, pitch_y = width + 2 * GUTTER, height + 2 * GUTTER
    atlas = Image.new('RGBA', (2 * pitch_x, 2 * pitch_y))
    for index, variant in enumerate(variants):
        tile = ImageOps.fit(variant.convert('RGB'), (width, height), method=Image.Resampling.LANCZOS)
        tile.putalpha(mask)
        atlas.paste(tile, (index % 2 * pitch_x + GUTTER, index // 2 * pitch_y + GUTTER))
    return atlas
