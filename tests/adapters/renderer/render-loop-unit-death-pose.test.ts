// @vitest-environment jsdom

import { afterEach, describe, it, expect, vi } from 'vitest';

vi.mock('@/adapters/renderer/hex-renderer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/adapters/renderer/hex-renderer')>();
  return {
    ...actual,
    drawHexMap: vi.fn(),
    drawRivers: vi.fn(),
    drawHexHighlight: vi.fn(),
    drawMinorCivTerritory: vi.fn(),
  };
});
vi.mock('@/adapters/renderer/fog-renderer', () => ({ drawFogOfWar: vi.fn() }));
vi.mock('@/adapters/renderer/city-renderer', () => ({ drawCities: vi.fn() }));
vi.mock('@/adapters/renderer/unit-renderer', () => ({
  drawUnits: vi.fn(),
  drawUnitPresentations: vi.fn(),
  drawUnitGlyph: vi.fn(),
}));
vi.mock('@/adapters/renderer/pirate-headquarters-presentation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/adapters/renderer/pirate-headquarters-presentation')>();
  return { ...actual, drawPirateHeadquartersMapPresentation: vi.fn() };
});
// No shipped sprite has a death clip yet: stand in for one that does (the rifleman), and leave every other unit as it is.
vi.mock('@/adapters/renderer/sprites/png/png-sprite-catalog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/adapters/renderer/sprites/png/png-sprite-catalog')>();
  return { ...actual, hasPngDeathClip: (unitType: string) => unitType === 'rifleman' };
});

import { RenderLoop, civTypeToFaction } from '@/adapters/renderer/render-loop';
import { DEATH_STATE_MS } from '@/adapters/renderer/pirate-sprite-state';
import { projectMapRenderView } from '@/application/view-models/map-render-view';
import type { CombatResult, GameState, Unit } from '@/core/types';
import { completeCivs } from '../../helpers/complete-civs';

function createMountedCanvas(): HTMLCanvasElement {
  const mount = document.createElement('div');
  const ctx = {
    clearRect: vi.fn(), fillRect: vi.fn(), save: vi.fn(), restore: vi.fn(),
    setTransform: vi.fn(), scale: vi.fn(), setLineDash: vi.fn(), beginPath: vi.fn(),
    moveTo: vi.fn(), lineTo: vi.fn(), stroke: vi.fn(), arc: vi.fn(), fill: vi.fn(),
  };
  return {
    getContext: () => ctx as unknown as CanvasRenderingContext2D,
    getBoundingClientRect: () => ({ width: 320, height: 240 }),
    parentElement: mount,
  } as unknown as HTMLCanvasElement;
}

const unit = (id: string, type: string, owner: string, position: { q: number; r: number }, health = 50): Unit => ({
  id, type, owner, position, movementPointsLeft: 2, health, experience: 0,
  hasMoved: false, hasActed: false, isResting: false,
} as unknown as Unit);

/** The viewing seat ("player") sees only hex 0,0 and 1,0. */
function worldWith(dead: Unit | null): GameState {
  return completeCivs({
    turn: 5,
    currentPlayer: 'player',
    map: { width: 10, height: 5, wrapsHorizontally: false, tiles: {}, rivers: [] },
    tribalVillages: {},
    minorCivs: {},
    cities: {},
    units: dead ? { [dead.id]: dead } : {},
    civilizations: {
      player: { color: '#4a90d9', civType: 'egypt', visibility: { tiles: { '0,0': 'visible', '1,0': 'visible' } } },
      rival: { color: '#aa3322', civType: 'rome', visibility: { tiles: {} } },
    },
  } as unknown as GameState);
}

function kill(loop: RenderLoop, dead: Unit, nowMs: number): void {
  loop.applyCombatVisual({
    attackerId: 'player-unit-1', defenderId: dead.id, attackerDamage: 0, defenderDamage: 100,
    attackerSurvived: true, defenderSurvived: false, attackerStrength: 10, defenderStrength: 4,
    attackerPosition: { q: 0, r: 0 }, defenderPosition: dead.position,
  } as CombatResult, nowMs);
  // Publish post-combat state with the dead unit removed: the death snapshot is the only thing drawing its fall.
  loop.setRenderView(projectMapRenderView(worldWith(null)));
}

function entitiesAt(loop: RenderLoop, nowMs: number): Array<{ id: string; state: string; faction: string; damage: number }> {
  const overlay = (loop as unknown as { spriteOverlay: { sync: (...args: unknown[]) => void } }).spriteOverlay;
  const spy = vi.spyOn(overlay, 'sync');
  vi.spyOn(performance, 'now').mockReturnValue(nowMs);
  (loop as unknown as { render: () => void }).render();
  return spy.mock.calls.at(-1)?.[1] as Array<{ id: string; state: string; faction: string; damage: number }>;
}

function newLoop(dead: Unit): RenderLoop {
  const loop = new RenderLoop(createMountedCanvas());
  loop.setRenderView(projectMapRenderView(worldWith(dead)));
  loop.camera.isHexVisible = () => true;
  return loop;
}

afterEach(() => { vi.restoreAllMocks(); });

describe('render-loop — a fallen unit keeps its death pose when its sprite has one (#1627)', () => {
  it('draws a dead civilization unit in its owner\'s faction for DEATH_STATE_MS, then drops it', () => {
    const rifleman = unit('rifle-1', 'rifleman', 'rival', { q: 1, r: 0 });
    const loop = newLoop(rifleman);
    kill(loop, rifleman, 10_000);

    const during = entitiesAt(loop, 10_100).find(entity => entity.id === rifleman.id);
    expect(during).toMatchObject({ state: 'death', faction: civTypeToFaction('rome'), damage: 3 });
    expect(entitiesAt(loop, 10_000 + DEATH_STATE_MS + 50).some(entity => entity.id === rifleman.id)).toBe(false);
    expect((loop as unknown as { unitDeathSnapshots: Map<string, unknown> }).unitDeathSnapshots.size).toBe(0);
  });

  it('gives a unit whose sprite has no death art no standing ghost', () => {
    const warrior = unit('warrior-1', 'warrior', 'rival', { q: 1, r: 0 });
    const loop = newLoop(warrior);
    kill(loop, warrior, 10_000);
    expect(entitiesAt(loop, 10_100).some(entity => entity.id === warrior.id)).toBe(false);
  });

  it('does not show a death the viewing seat cannot see', () => {
    const rifleman = unit('rifle-2', 'rifleman', 'rival', { q: 7, r: 0 }); // fogged for the viewer
    const loop = newLoop(rifleman);
    kill(loop, rifleman, 10_000);
    expect(entitiesAt(loop, 10_100).some(entity => entity.id === rifleman.id)).toBe(false);
  });

  it('derives unitDeathSnapshots from event-time ViewerCombatPresentation across fog loss, fog gain, and seat switch (#2470)', () => {
    const rifleman = unit('rifle-3', 'rifleman', 'rival', { q: 1, r: 0 });
    const state = worldWith(rifleman);
    const loop = new RenderLoop(createMountedCanvas());
    loop.setRenderView(projectMapRenderView(state));
    loop.camera.isHexVisible = () => true;

    // 1) Observed battle via ViewerCombatPresentation: remains visible for 'player' even after losing sight and unit removal
    loop.applyCombatVisual(
      {
        attackerId: 'player-unit-1', defenderId: rifleman.id, attackerDamage: 0, defenderDamage: 100,
        attackerSurvived: true, defenderSurvived: false, attackerStrength: 10, defenderStrength: 4,
        attackerPosition: { q: 0, r: 0 }, defenderPosition: rifleman.position,
      } as CombatResult,
      {
        viewerId: 'player',
        attackerVisible: true,
        defenderVisible: true,
        attacker: { visible: true, type: 'warrior', ownerId: 'player', position: { q: 0, r: 0 } },
        defender: { visible: true, type: 'rifleman', ownerId: 'rival', position: rifleman.position },
      },
      10_000,
    );
    // Player loses sight of hex 1,0 after the battle and the dead unit is removed from state
    const afterBattlePlayer = worldWith(null);
    (afterBattlePlayer.civilizations.player!.visibility.tiles as Record<string, string>)['1,0'] = 'fog';
    loop.setRenderView(projectMapRenderView(afterBattlePlayer));

    expect(entitiesAt(loop, 10_100).some(entity => entity.id === rifleman.id && entity.state === 'death')).toBe(true);

    // 2) Switching active seat to 'rival' clears and suppresses 'player's death snapshot even if 'rival' has live sight of 1,0
    const rivalTurn = { ...worldWith(null), currentPlayer: 'rival' } as GameState;
    (rivalTurn.civilizations.rival!.visibility.tiles as Record<string, string>)['1,0'] = 'visible';
    loop.setRenderView(projectMapRenderView(rivalTurn));
    expect(entitiesAt(loop, 10_100).some(entity => entity.id === rifleman.id)).toBe(false);

    // 3) Unobserved battle (defenderVisible: false) never creates a death snapshot even if viewer later gains sight
    const hiddenRifleman = unit('rifle-4', 'rifleman', 'rival', { q: 4, r: 0 });
    loop.applyCombatVisual(
      {
        attackerId: 'player-unit-1', defenderId: hiddenRifleman.id, attackerDamage: 0, defenderDamage: 100,
        attackerSurvived: true, defenderSurvived: false, attackerStrength: 10, defenderStrength: 4,
        attackerPosition: { q: 0, r: 0 }, defenderPosition: hiddenRifleman.position,
      } as CombatResult,
      {
        viewerId: 'player',
        attackerVisible: true,
        defenderVisible: false,
        attacker: { visible: true, type: 'warrior', ownerId: 'player', position: { q: 0, r: 0 } },
        defender: { visible: false, type: null, ownerId: null, position: null },
      },
      10_000,
    );
    const playerGainsSight = worldWith(null);
    (playerGainsSight.civilizations.player!.visibility.tiles as Record<string, string>)['4,0'] = 'visible';
    loop.setRenderView(projectMapRenderView(playerGainsSight));
    expect(entitiesAt(loop, 10_100).some(entity => entity.id === hiddenRifleman.id)).toBe(false);
  });
});
