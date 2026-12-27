import { fixtureValue } from '../../../helpers/fixture-value';
import { describe, it, expect } from 'vitest';
import { spriteArt } from '@/adapters/renderer/sprites/sprite-art';
import { UNIT_SPRITE_CATALOG, BUILDING_SPRITE_CATALOG } from '@/adapters/renderer/sprites/sprite-catalog';
import { buildBuildingArtPanelSvg } from '@/adapters/renderer/buildings/building-art-sprite';
import { getUnitIconSource } from '@/adapters/renderer/sprites/unit-icon-source';
import { derivePalette, NEUTRAL_FACTION_PALETTE } from '@/application/view-models/faction-palette';
import { getUnpaintedBuildingId } from '../../../helpers/unpainted-buildings';

// #2056 B4: the DOM panels reach the sprite catalogs only through this port, so it must answer exactly what the
// catalogs did, and say "no art" (null) instead of throwing for an id the catalogs do not hold.
describe('spriteArt', () => {
  const red = derivePalette('#c0392b');

  it('draws a catalogued unit exactly as the catalog does', () => {
    expect(spriteArt.unitSvg('beast_boar', NEUTRAL_FACTION_PALETTE))
      .toBe(UNIT_SPRITE_CATALOG.beast_boar({ palette: NEUTRAL_FACTION_PALETTE, svgOnly: true }));
  });

  it('draws a catalogued building exactly as the catalog does', () => {
    const id = getUnpaintedBuildingId();
    expect(spriteArt.buildingSvg(id, red)).toBe(fixtureValue(BUILDING_SPRITE_CATALOG[id])({ palette: red, svgOnly: true }));
  });

  it('passes the unit icon and the painted building art straight through', () => {
    expect(spriteArt.unitIcon('warrior', '#c0392b')).toEqual(getUnitIconSource('warrior', '#c0392b'));
    expect(spriteArt.buildingArtSvg('royal_mint', red, 28)).toBe(buildBuildingArtPanelSvg('royal_mint', red, 28));
  });

  it('has no art for an id outside the catalogs, prototype keys included', () => {
    for (const id of ['not-a-sprite', '__proto__', 'constructor', 'toString']) {
      expect(spriteArt.unitSvg(id, red)).toBeNull();
      expect(spriteArt.buildingSvg(id, red)).toBeNull();
      expect(spriteArt.unitIcon(id, '#c0392b')).toBeNull();
      expect(spriteArt.buildingArtSvg(id, red, 28)).toBeNull();
    }
  });
});
