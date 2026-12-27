import { fixtureValue } from '../../helpers/fixture-value';
import { describe, it, expect } from 'vitest';
import { getHexHighlightStyle, type HexHighlight } from '@/adapters/renderer/render-loop';
import type { HexCoord } from '@/core/types';
import { hexKey } from '@/kernel/hex-utils';

// Mirror the classification logic from main.ts for testability
function classifyHighlights(
  movementRange: HexCoord[],
  unitPositions: Record<string, string>,
  unitOwners: Record<string, string>,
  currentPlayer: string,
): HexHighlight[] {
  return movementRange.map(coord => {
    const k = hexKey(coord);
    const occupantId = unitPositions[k];
    if (occupantId && unitOwners[occupantId] !== currentPlayer) {
      return { coord, type: 'attack' as const };
    }
    return { coord, type: 'move' as const };
  });
}

describe('movement highlights (#4)', () => {
  it('classifies empty hex as move', () => {
    const highlights = classifyHighlights(
      [{ q: 1, r: 0 }], {}, {}, 'player',
    );
    expect(highlights).toEqual([{ coord: { q: 1, r: 0 }, type: 'move' }]);
  });

  it('classifies enemy-occupied hex as attack', () => {
    const highlights = classifyHighlights(
      [{ q: 1, r: 0 }],
      { '1,0': 'enemy-unit' },
      { 'enemy-unit': 'ai-1' },
      'player',
    );
    expect(highlights).toEqual([{ coord: { q: 1, r: 0 }, type: 'attack' }]);
  });

  it('classifies barbarian-occupied hex as attack', () => {
    const highlights = classifyHighlights(
      [{ q: 2, r: 0 }],
      { '2,0': 'barb-1' },
      { 'barb-1': 'barbarian' },
      'player',
    );
    expect(fixtureValue(highlights[0]).type).toBe('attack');
  });

  it('classifies own unit hex as move (friendly blocking — move would fail but shows as move)', () => {
    const highlights = classifyHighlights(
      [{ q: 1, r: 0 }],
      { '1,0': 'my-unit' },
      { 'my-unit': 'player' },
      'player',
    );
    expect(fixtureValue(highlights[0]).type).toBe('move');
  });

  it('mixed range produces correct types', () => {
    const highlights = classifyHighlights(
      [{ q: 1, r: 0 }, { q: 2, r: 0 }, { q: 3, r: 0 }],
      { '2,0': 'enemy-1' },
      { 'enemy-1': 'ai-1' },
      'player',
    );
    expect(highlights.map(h => h.type)).toEqual(['move', 'attack', 'move']);
  });

  it('HexHighlight interface has coord and type', () => {
    const h: HexHighlight = { coord: { q: 0, r: 0 }, type: 'move' };
    expect(h.coord).toEqual({ q: 0, r: 0 });
    expect(h.type).toBe('move');
  });

  it('uses high-contrast water movement highlight with dark under-outline on coast and ocean (#1941)', () => {
    const landMove = getHexHighlightStyle('move', 'grassland');
    const coastMove = getHexHighlightStyle('move', 'coast');
    const oceanMove = getHexHighlightStyle('move', 'ocean');

    expect(coastMove).toEqual(oceanMove);
    expect(coastMove.color).not.toBe(landMove.color);
    expect(coastMove.outline).toBeTruthy();
    expect(coastMove.outline).not.toBe(landMove.outline);
    expect(coastMove.underOutline).toBeTruthy();
    expect(landMove.underOutline).toBeUndefined();
  });

  it('gives board-transport highlights a crisp outline and dark under-outline (#1941)', () => {
    const style = getHexHighlightStyle('board-transport', 'coast');
    expect(style.outline).toBeTruthy();
    expect(style.underOutline).toBeTruthy();
  });
});
