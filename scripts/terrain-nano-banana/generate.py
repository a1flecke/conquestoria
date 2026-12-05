#!/usr/bin/env python3
"""Generate terrain variants with Conquestoria's existing Nano Banana API client."""

import argparse
import hashlib
import json
from pathlib import Path
import sys

from PIL import Image

from terrain_export import TIERS, export_atlas, split_variants

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'sprite-nano-banana'))
from nano_banana_client import NanoBananaClient, ReferenceImage

TERRAIN = {
    'grassland': 'Soft sage and fern green, open short grass with irregular tufts and occasional tiny moss stones.',
    'plains': 'Muted honey and dry straw, fine grass sweeping across open flat prairie, distinct from green grassland.',
    'desert': 'Warm buff sand, wind-etched dunes and modest sandstone outcrops, very sparse dry scrub.',
    'tundra': 'Muted gray-green moss, frost patches, sparse low brush and scattered cold stone.',
    'snow': 'Ivory snowfields with pale blue shaded drifts and occasional gray rocks, no tall peaks.',
    'forest': 'Distinct moss-green canopy crowns in every quadrant, covering at least half of each quadrant, with mixed dark pine and small dappled clearings.',
    'hills': 'Strong rolling low ochre and olive hill silhouettes in all four quadrants, with broad directional relief, sparse grasses and exposed ridges.',
    'mountain': 'Prominent jagged slate peaks occupy the center of every quadrant, with cool shaded rock strata, broken scree and restrained snow on high tips.',
    'ocean': 'Deep desaturated Prussian blue open water with soft tidal texture and gently grouped small crests. Water only.',
    'coast': 'Bright muted teal shallows, blue-green shoals, sand-colored underwater contours and thin blue-white foam. Water only, no land silhouette.',
    'jungle': 'Layered humid emerald canopy, broad rounded fronds, denser and warmer than temperate forest.',
    'swamp': 'Dark olive marsh, patches of still peat-colored water, sparse reeds, and low wet moss.',
    'volcanic': 'Dark umber and charcoal basalt, quiet broken crust and occasional muted ember-red fissures.',
}

STYLE = """Conquestoria painted strategy-map terrain. Draw a square sheet with exactly four equal
square variants in a fixed 2×2 grid, directly adjacent, each quadrant filled to every edge as its
own independent top-down terrain texture. Keep all four variants the same terrain and palette.
Make variations sparse, medium, dense, and distinct in reading order. No grid strokes, separators,
border, empty margins, hex outlines, labels, buildings, characters, tracks, roads, or iconography. Orthographic plan
view with matte, tactile hand-painted gouache detail and gentle upper-left daylight. Use restrained
midtones and soft shadows so game markers remain legible at 40 pixels. Large readable natural shapes,
subtle close-up texture and low-contrast outer edges. The game will crop an exact pointy-top hex from
each quadrant. Draw the artwork as full-bleed square material without a mask. Every quadrant, including
the sparsest, must be immediately identifiable as the requested terrain at thumbnail size. Take only
the paint texture and lighting from a reference image. Paint the requested terrain shapes throughout."""


def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('terrain', nargs='+', choices=TERRAIN)
    parser.add_argument('--originals', type=Path, required=True)
    parser.add_argument('--out', type=Path, required=True)
    parser.add_argument('--reference', type=Path)
    parser.add_argument('--export-only', action='store_true')
    args = parser.parse_args()
    args.originals.mkdir(parents=True, exist_ok=True)
    args.out.mkdir(parents=True, exist_ok=True)
    reference = ReferenceImage.from_path(args.reference, 'Match the supplied painted map style.') if args.reference else None
    client = None if args.export_only else NanoBananaClient(http_retries=2)
    for terrain in args.terrain:
        raw = args.originals / f'{terrain}.png'
        record_path = args.originals / f'{terrain}.json'
        prompt = f'{STYLE}\n\nTerrain: {terrain}. {TERRAIN[terrain]}'
        if client is not None and not (raw.is_file() and record_path.is_file()):
            result = client.generate_image(prompt, references=[reference] if reference else [],
                                           aspect_ratio='1:1', image_size='1K')
            raw.write_bytes(result.png_bytes)
            source = {'model': result.model, 'backend': result.backend, 'prompt': prompt,
                      'referenceSha256': digest(reference.data) if reference else None,
                      'sourceSha256': digest(result.png_bytes)}
            record_path.write_text(json.dumps(source, indent=2) + '\n')
        source = json.loads(record_path.read_text())
        if source['sourceSha256'] != digest(raw.read_bytes()):
            raise ValueError(f'Source image hash differs from recorded provenance for {terrain}.')
        with Image.open(raw) as sheet:
            variants = split_variants(sheet)
        assets = {}
        for size in TIERS:
            atlas = export_atlas(variants, size)
            output = args.out / f'{terrain}-{size}.webp'
            atlas.save(output, format='WEBP', lossless=True, method=6)
            assets[output.name] = {'sha256': digest(output.read_bytes()), 'width': atlas.width, 'height': atlas.height}
        (args.out / f'{terrain}.json').write_text(json.dumps({**source, 'assets': assets}, indent=2) + '\n')
        print(f'{terrain}: exported {len(assets)} terrain atlases', flush=True)


if __name__ == '__main__':
    main()
