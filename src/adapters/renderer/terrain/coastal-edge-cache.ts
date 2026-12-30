import {
  terrainTransitionEdges, type TerrainTransitionEdge, type TilePresentationKind,
} from '@/application/view-models/tile-presentation';
import type { GameMap, HexTile } from '@/domain/world';
import type { VisibilityMap } from '@/domain/visibility';

const MAX_CHARTED_COASTS = 512;

/** Reuse only the edge descriptions for the current immutable map and viewer snapshot. */
export class CoastalEdgeCache {
  private map?: GameMap;
  private visibility?: VisibilityMap;
  private readonly edges = new Map<string, readonly TerrainTransitionEdge[]>();

  setView(map: GameMap, visibility: VisibilityMap | undefined): void {
    if (this.map === map && this.visibility === visibility) return;
    this.edges.clear();
    this.map = map;
    this.visibility = visibility;
  }

  get(
    map: GameMap,
    visibility: VisibilityMap | undefined,
    key: string,
    tile: HexTile,
    kind: TilePresentationKind,
  ): readonly TerrainTransitionEdge[] {
    const cached = this.edges.get(key);
    if (cached) return cached;

    const edges = terrainTransitionEdges(map, visibility, tile, kind);
    if (this.edges.size >= MAX_CHARTED_COASTS) {
      const oldest = this.edges.keys().next();
      if (!oldest.done) this.edges.delete(oldest.value);
    }
    this.edges.set(key, edges);
    return edges;
  }
}
