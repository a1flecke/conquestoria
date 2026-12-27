import type { SpriteArt } from '@/application/ports';
import { asSpriteMarkup } from '@/kernel/trusted-markup';
import { buildBuildingArtPanelSvg } from '../buildings/building-art-sprite';
import { BUILDING_SPRITE_CATALOG, UNIT_SPRITE_CATALOG } from './sprite-catalog';
import { getUnitIconSource } from './unit-icon-source';

const isUnitSprite = (unitType: string): unitType is keyof typeof UNIT_SPRITE_CATALOG =>
  Object.prototype.hasOwnProperty.call(UNIT_SPRITE_CATALOG, unitType);
const isBuildingSprite = (buildingId: string): boolean => Object.prototype.hasOwnProperty.call(BUILDING_SPRITE_CATALOG, buildingId);

/**
 * The renderer's sprite catalogs, as the DOM panels see them (#2056 B4). `main.ts` passes this in; `src/adapters/ui` reaches the
 * art only through the `SpriteArt` port. Lookups are own-property checks, so an id such as `__proto__` has no art.
 */
export const spriteArt: SpriteArt = {
  unitSvg: (unitType, palette) => {
    const svg = isUnitSprite(unitType) ? UNIT_SPRITE_CATALOG[unitType]({ palette, svgOnly: true }) : null;
    return svg ? asSpriteMarkup(svg) : null;
  },
  unitIcon: getUnitIconSource,
  buildingSvg: (buildingId, palette) => {
    const sprite = isBuildingSprite(buildingId) ? BUILDING_SPRITE_CATALOG[buildingId] : undefined;
    return sprite?.({ palette, svgOnly: true }) || null;
  },
  buildingArtSvg: buildBuildingArtPanelSvg,
};
