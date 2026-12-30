import type { KeyboardMapCursor, KeyboardMapCursorDeps } from '@/application/ports';
/**
 * Keyboard access to the hex map (#1459).
 *
 * The map is a canvas, so there is nothing per-tile to Tab to. Instead a single
 * keyboard cursor walks the grid: the six arrow combinations step to a
 * neighbour, Enter or Space activates the tile through the exact same tap path
 * a pointer uses (so select, move, attack, resolve-pending and every legality
 * check are shared, not re-implemented), and Escape hides the cursor.
 *
 * Arrow mapping on the pointy-top grid:
 *   Left/Right = west/east, Up/Down = north-east/south-west,
 *   Shift+Up/Down = north-west/south-east.
 *
 * Every step is announced through a polite live region. What is announced comes
 * only from the viewer's own visibility (live tile, last-seen snapshot, or
 * "unexplored"), so in hot-seat the cursor can never describe another player's
 * hidden units; `isInteractionBlocked` (handoff, ceremonies) hides the cursor
 * and ignores the keys.
 */
import type { GameMap, GameState, HexCoord } from '@/core/types';
import { buildPlayerView } from '@/engine/views';
import { describePlayerViewTile } from '@/application/view-models/player-tile-summary';
import { hexKey, wrapHexCoord } from '@/kernel/hex-utils';

const STEPS: Record<string, { plain: HexCoord; shift: HexCoord }> = {
  ArrowRight: { plain: { q: 1, r: 0 }, shift: { q: 1, r: 0 } },
  ArrowLeft: { plain: { q: -1, r: 0 }, shift: { q: -1, r: 0 } },
  ArrowUp: { plain: { q: 1, r: -1 }, shift: { q: 0, r: -1 } },
  ArrowDown: { plain: { q: -1, r: 1 }, shift: { q: 0, r: 1 } },
};

/** The neighbouring tile in the key's direction, or `null` for a non-movement key. Stays put at an edge. */
export function stepCursor(from: HexCoord, key: string, shift: boolean, map: GameMap): HexCoord | null {
  const step = STEPS[key];
  if (!step) return null;
  const delta = shift ? step.shift : step.plain;
  const raw = { q: from.q + delta.q, r: from.r + delta.r };
  const next = map.wrapsHorizontally ? wrapHexCoord(raw, map.width) : raw;
  return map.tiles[hexKey(next)] ? next : { ...from };
}

/** One sentence about a tile, projected strictly through `PlayerView` for the active seat (#2468). */
export function describeCursorTile(state: GameState, coord: HexCoord, viewerId: string = state.currentPlayer): string {
  return describePlayerViewTile(buildPlayerView(state, viewerId), coord);
}


function ownsMapKeys(target: EventTarget | null, doc: Document): boolean {
  if (target === doc || target === doc.body || target === doc.documentElement) return true;
  return target instanceof HTMLCanvasElement;
}

export type { KeyboardMapCursor, KeyboardMapCursorDeps } from '@/application/ports';

export function installKeyboardMapCursor(deps: KeyboardMapCursorDeps): KeyboardMapCursor {
  let cursor: HexCoord | null = null;
  let cursorScope: { readonly playthroughId: string | undefined; readonly viewerId: string } | null = null;

  const hide = (): void => {
    cursorScope = null;
    if (cursor === null) return;
    cursor = null;
    deps.onCursorChange(null);
  };
  const show = (coord: HexCoord, state = deps.getState()): void => {
    cursor = coord;
    cursorScope = { playthroughId: state.playthroughId, viewerId: state.currentPlayer };
    deps.onCursorChange(coord);
    deps.announce(describeCursorTile(state, coord));
  };

  const isCursorValidFor = (state: GameState): boolean => (
    cursor !== null
    && cursorScope !== null
    && cursorScope.playthroughId === state.playthroughId
    && cursorScope.viewerId === state.currentPlayer
    && Boolean(state.map.tiles[hexKey(cursor)])
  );

  const startCoord = (state: GameState): HexCoord => {
    const selectedId = deps.getSelectedUnitId();
    const selected = selectedId ? state.units[selectedId] : undefined;
    if (selected) return { ...selected.position };
    const center = deps.getViewCenter();
    const { map } = state;
    const wrapped = map.wrapsHorizontally ? wrapHexCoord(center, map.width) : center;
    // The view can be centred off the map (zoomed out past an edge); start at the map's middle then.
    return map.tiles[hexKey(wrapped)]
      ? wrapped
      : { q: Math.floor(map.width / 2), r: Math.floor(map.height / 2) };
  };

  const onKeyDown = (raw: Event): void => {
    const event = raw as KeyboardEvent;
    if (deps.isInteractionBlocked()) {
      hide();
      return;
    }
    if (event.ctrlKey || event.altKey || event.metaKey) return;
    if (!ownsMapKeys(event.target, deps.target)) return;
    if (event.key === 'Escape') {
      if (!event.defaultPrevented) hide();
      return;
    }
    if (event.defaultPrevented) return;

    const state = deps.getState();
    if (cursor !== null && !isCursorValidFor(state)) {
      hide();
    }

    if (event.key in STEPS) {
      event.preventDefault();
      if (cursor === null) {
        show(startCoord(state), state);
        return;
      }
      const next = stepCursor(cursor, event.key, event.shiftKey, state.map);
      if (next) show(next, state);
      return;
    }

    if ((event.key === 'Enter' || event.key === ' ') && cursor !== null) {
      event.preventDefault();
      deps.onTap({ ...cursor });
    }
  };

  deps.target.addEventListener('keydown', onKeyDown);
  return {
    hide,
    dispose: () => {
      deps.target.removeEventListener('keydown', onKeyDown);
      hide();
    },
  };
}
