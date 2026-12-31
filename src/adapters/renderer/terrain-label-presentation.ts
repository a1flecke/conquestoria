import type { MapRenderView } from '@/application/view-models/map-render-view.types';
import type { HexCoord } from '@/kernel/hex';
import type { VisibleMapTile } from './wrap-rendering';

export interface TerrainLabelSuppressionOptions {
  readonly view: Pick<MapRenderView, 'tiles' | 'cities'>;
  readonly visibleUnitCoords: readonly HexCoord[];
  readonly visibleTiles?: readonly VisibleMapTile[];
}

function coordKey(coord: HexCoord): string {
  return `${coord.q},${coord.r}`;
}

export function buildTerrainLabelSuppressionSet(
  options: TerrainLabelSuppressionOptions,
): Set<string> {
  const { view, visibleUnitCoords, visibleTiles } = options;
  const suppressed = new Set<string>();

  for (const city of view.cities) {
    if (city.projection.renderMode === 'landmark-only') continue;
    suppressed.add(coordKey(city.projection.position));
  }
  for (const coord of visibleUnitCoords) suppressed.add(coordKey(coord));

  const keys = visibleTiles
    ? visibleTiles.map(({ key }) => key)
    : Object.keys(view.tiles);

  for (const key of keys) {
    const tile = view.tiles[key];
    if (!tile) continue;
    if (tile.presentationKind !== 'live' && tile.presentationKind !== 'last-seen') continue;

    if (tile.improvement !== 'none') suppressed.add(key);
    if (tile.wonder) suppressed.add(key);
    if (tile.resource && !tile.wonder) suppressed.add(key);
    if (tile.presentationKind === 'live' && tile.isVillage) suppressed.add(key);
    if (tile.presentationKind === 'live' && tile.lairGlyph) suppressed.add(key);
  }

  return suppressed;
}
