import type * as PngCatalog from '@/renderer/sprites/png/png-sprite-catalog';

/**
 * Every unit type now ships painted PNG art (#1627), but the SVG fallback path is still live code. A test of that path
 * hides one unit's PNG manifest (by default the sample below) with:
 *
 *   vi.mock('@/renderer/sprites/png/png-sprite-catalog', async importOriginal =>
 *     (await import('<path>/helpers/svg-only-unit')).hidePngArt(await importOriginal()));
 */
export const SVG_ONLY_SAMPLE_UNIT = 'attack_helicopter';

export function hidePngArt(actual: typeof PngCatalog, sample: string = SVG_ONLY_SAMPLE_UNIT): typeof PngCatalog {
  const hidden = (unitType: string): boolean => unitType === sample;
  return {
    ...actual,
    getPngUnitManifest: unitType => (hidden(unitType) ? null : actual.getPngUnitManifest(unitType)),
    isPngUnit: unitType => !hidden(unitType) && actual.isPngUnit(unitType),
    listPngUnitManifests: () => actual.listPngUnitManifests().filter(manifest => !hidden(manifest.id)),
    hasPngDeathClip: unitType => !hidden(unitType) && actual.hasPngDeathClip(unitType),
  };
}
