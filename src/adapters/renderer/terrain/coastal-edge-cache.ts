import { resolveTerrainTransitionsFromRenderTiles } from '@/application/view-models/map-render-view';
import type { RenderMapMeta, RenderTileView } from '@/application/view-models/map-render-view.types';
import type { TerrainTransitionEdge } from '@/application/view-models/tile-presentation';
import { hexKey, mapNeighbors, parseHexKey } from '@/kernel/hex-utils';

const MAX_CHARTED_COASTS = 512;

/**
 * Reuse shoreline edge descriptions for the current projected view revision (#2472).
 * Keyed by `revisionKey` + `tiles` reference; clears immediately on seat/curtain change
 * and evicts dirty tile keys (plus their neighbors) incrementally when a warm revision updates.
 */
export class CoastalEdgeCache {
  private revisionKey?: string;
  private tilesRef?: Readonly<Record<string, RenderTileView>>;
  private readonly edges = new Map<string, readonly TerrainTransitionEdge[]>();

  clear(): void {
    this.edges.clear();
    this.revisionKey = undefined;
    this.tilesRef = undefined;
  }

  setView(
    map: RenderMapMeta,
    revisionKey: string,
    tiles: Readonly<Record<string, RenderTileView>>,
    dirtyTileKeys?: readonly string[],
  ): void {
    if (this.revisionKey === revisionKey && this.tilesRef === tiles) return;
    if (
      this.revisionKey !== undefined
      && dirtyTileKeys
      && dirtyTileKeys.length > 0
      && this.sameScopePrefix(this.revisionKey, revisionKey)
    ) {
      for (const key of dirtyTileKeys) {
        this.edges.delete(key);
        for (const neighbor of mapNeighbors(map, parseHexKey(key))) {
          this.edges.delete(hexKey(neighbor));
        }
      }
      this.revisionKey = revisionKey;
      this.tilesRef = tiles;
      return;
    }
    this.edges.clear();
    this.revisionKey = revisionKey;
    this.tilesRef = tiles;
  }

  private sameScopePrefix(a: string, b: string): boolean {
    const aScope = a.slice(0, a.lastIndexOf(':'));
    const bScope = b.slice(0, b.lastIndexOf(':'));
    return aScope.length > 0 && aScope === bScope;
  }

  get(
    map: RenderMapMeta,
    tiles: Readonly<Record<string, RenderTileView>>,
    key: string,
    tile: RenderTileView,
  ): readonly TerrainTransitionEdge[] {
    const cached = this.edges.get(key);
    if (cached) return cached;

    const edges = resolveTerrainTransitionsFromRenderTiles(map, tiles, tile);
    if (this.edges.size >= MAX_CHARTED_COASTS) {
      const oldest = this.edges.keys().next();
      if (!oldest.done) this.edges.delete(oldest.value);
    }
    this.edges.set(key, edges);
    return edges;
  }
}
