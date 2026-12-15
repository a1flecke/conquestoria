import type { HexCoord } from '@/core/types/hex';

/**
 * A map hex the current selection marks for the player (move range, attack target, worker build, …).
 * Input decides which hexes to mark; the renderer decides how each type looks (`render-loop-highlights.ts`).
 */
export interface HexHighlight {
  coord: HexCoord;
  type: 'move' | 'board-transport' | 'attack' | 'air-strike' | 'air-recon' | 'air-patrol' | 'air-intercept' | 'zoc-limited' | 'water-recovery' | 'worker-buildable' | 'worker-owned-blocked' | 'worker-foreign-blocked' | 'paradrop-target' | 'paradrop-flak-risk' | 'air-assault-target' | 'air-assault-flak-risk' | 'supply-projected';
}
