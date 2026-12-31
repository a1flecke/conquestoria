import type { WorkingState } from '@/core/working-state';
import { describe, expect, it } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import type { Unit } from '@/core/types';
import { Camera } from '@/application/view-models/camera';
import {
  drawBreachedCityMarkers,
  drawGeneralAbilityEffect,
  drawLastStandHoldMarkers,
  GENERAL_ABILITY_EFFECT_TYPES,
  isGeneralAbilityEffect,
  type GeneralAbilityEffectType,
} from '@/adapters/renderer/general-ability-effects';
import { projectMapRenderView } from '@/application/view-models/map-render-view';
import { projectBreachedCityMarkers } from '@/application/view-models/map-render-view-cities';
import { buildUnitMapPresentations } from '@/adapters/renderer/unit-map-presentation';
import type { UnitMapPresentation } from '@/adapters/renderer/unit-map-presentation';

// #889: the Great General command effects are pure drawing. A recording context stands in for the canvas.

interface Call { readonly op: string; readonly args: readonly unknown[] }

function recordingContext(): { ctx: CanvasRenderingContext2D; calls: Call[]; styles: string[] } {
  const calls: Call[] = [];
  const styles: string[] = [];
  const target: Record<string, unknown> = {};
  const ctx = new Proxy(target, {
    get(_t, prop: string) {
      if (prop in target) return target[prop];
      return (...args: unknown[]) => { calls.push({ op: prop, args }); };
    },
    set(_t, prop: string, value: unknown) {
      target[prop] = value;
      if (prop === 'strokeStyle' || prop === 'fillStyle') styles.push(String(value));
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
  return { ctx, calls, styles };
}

const style = { accent: '#123456', glow: '#abcdef' };
const drawCalls = (type: GeneralAbilityEffectType, progress = 0.4) => {
  const rec = recordingContext();
  drawGeneralAbilityEffect(rec.ctx, type, progress, 100, 100, 40, style);
  return rec;
};

describe('Great General command effects (#889)', () => {
  it('has a drawable effect for every type, at the start, middle and end of its life', () => {
    for (const type of GENERAL_ABILITY_EFFECT_TYPES) {
      for (const progress of [0, 0.5, 1]) {
        const { calls } = drawCalls(type, progress);
        expect(calls.length, `${type} at ${progress}`).toBeGreaterThan(0);
        expect(calls.filter(c => c.op === 'save')).toHaveLength(calls.filter(c => c.op === 'restore').length);
      }
      expect(isGeneralAbilityEffect(type)).toBe(true);
    }
    expect(isGeneralAbilityEffect('combat-flash')).toBe(false);
  });

  it('abilities differ in shape, not only in colour (readable without colour vision)', () => {
    const shape = (type: GeneralAbilityEffectType) => {
      const { calls } = drawCalls(type);
      return calls.map(c => c.op).filter(op => ['arc', 'lineTo', 'moveTo'].includes(op)).join(',');
    };
    const shapes = new Set(['general-rally', 'general-seize', 'general-last-stand', 'general-final-command'].map(t => shape(t as GeneralAbilityEffectType)));
    expect(shapes.size).toBe(4);
  });

  it('draws in the General\'s crest colours, except a Final Command which is gold', () => {
    expect(drawCalls('general-rally').styles).toContain('#123456');
    expect(drawCalls('general-seize').styles).toContain('#123456');
    const last = drawCalls('general-last-stand').styles;
    expect(last).toContain('#123456');
    expect(last).toContain('#abcdef');
    expect(drawCalls('general-final-command').styles).toContain('#f2c94c');
  });

  it('the reduced-motion variant is one steady ring that does not depend on progress', () => {
    const early = drawCalls('general-ability-static', 0.05);
    const late = drawCalls('general-ability-static', 0.95);
    expect(late.calls).toEqual(early.calls);
    expect(early.calls.filter(c => c.op === 'arc')).toHaveLength(1);
  });

  it('every moving effect fades out completely by the end of its life', () => {
    for (const type of ['general-rally', 'general-seize', 'general-final-command'] as const) {
      const rec = recordingContext();
      const alphas: number[] = [];
      const proxy = new Proxy(rec.ctx as unknown as Record<string, unknown>, {
        set(target, prop: string, value: unknown) {
          if (prop === 'globalAlpha') alphas.push(value as number);
          return Reflect.set(target, prop, value);
        },
      }) as unknown as CanvasRenderingContext2D;
      drawGeneralAbilityEffect(proxy, type, 1, 0, 0, 40, style);
      expect(Math.max(...alphas), type).toBeLessThanOrEqual(0.0001);
    }
  });
});

// --- the persistent hold marker --------------------------------------------------------------------------

function heldState(): WorkingState {
  const state = createNewGame({ civType: 'rome', mapSize: 'small', opponentCount: 1, gameTitle: 't', seed: 'hold-marker-1' });
  const base = { type: 'warrior', owner: 'player', movementPointsLeft: 1, health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false } as const;
  const held: Unit = { ...base, id: 'held', position: { q: 2, r: 2 }, lastStandHold: { formationId: 'f', defenseBonusMultiplier: 1.15, expiresTurn: state.turn + 1, generalDefinitionId: 'gen_hannibal' } } as Unit;
  const expired: Unit = { ...base, id: 'expired', position: { q: 3, r: 2 }, lastStandHold: { formationId: 'f', defenseBonusMultiplier: 1.15, expiresTurn: state.turn - 1, generalDefinitionId: 'gen_hannibal' } } as Unit;
  const plain: Unit = { ...base, id: 'plain', position: { q: 4, r: 2 } } as Unit;
  state.units = { ...state.units, held, expired, plain };
  const vis = state.civilizations.player!.visibility.tiles as Record<string, 'visible' | 'fog' | 'unexplored'>;
  vis['2,2'] = 'visible';
  vis['3,2'] = 'visible';
  vis['4,2'] = 'visible';
  return state;
}

function presentationsFor(state: WorkingState, ids: string[]): UnitMapPresentation[] {
  const view = projectMapRenderView(state);
  return buildUnitMapPresentations(view, new Set(), null).filter(p => p.memberIds.some(id => ids.includes(id)));
}

describe('Last Stand hold marker (#889)', () => {
  const camera = new Camera();
  camera.setViewport(800, 600);
  camera.centerOn({ q: 3, r: 2 });

  it('marks a held stack and nothing else', () => {
    const state = heldState();
    const rec = recordingContext();
    drawLastStandHoldMarkers(rec.ctx, presentationsFor(state, ['held', 'plain']), camera, state.map);
    expect(rec.calls.filter(c => c.op === 'stroke')).toHaveLength(1);
  });

  it('does not mark a hold that has expired', () => {
    const state = heldState();
    const rec = recordingContext();
    drawLastStandHoldMarkers(rec.ctx, presentationsFor(state, ['expired']), camera, state.map);
    expect(rec.calls).toHaveLength(0);
  });

  it('draws only the stacks it is given: a rival\'s hold the viewer cannot see is never passed in, so never drawn', () => {
    const state = heldState();
    const rec = recordingContext();
    drawLastStandHoldMarkers(rec.ctx, [], camera, state.map);
    expect(rec.calls).toHaveLength(0);
  });

  it('stops marking as soon as the survival save consumes the hold', () => {
    const state = heldState();
    const { lastStandHold: _consumed, ...rest } = state.units.held!;
    state.units.held = rest as Unit;
    const rec = recordingContext();
    drawLastStandHoldMarkers(rec.ctx, presentationsFor(state, ['held']), camera, state.map);
    expect(rec.calls).toHaveLength(0);
  });
});

// --- Breach the Walls (#939) ------------------------------------------------------------------------------

describe('Breach effect (#939)', () => {
  it('is a registered, drawable effect with its own shape (cracks), distinct from the other abilities', () => {
    expect(GENERAL_ABILITY_EFFECT_TYPES).toContain('general-breach');
    expect(isGeneralAbilityEffect('general-breach')).toBe(true);
    const ops = (type: GeneralAbilityEffectType) => drawCalls(type).calls.map(c => c.op).filter(op => ['arc', 'lineTo', 'moveTo'].includes(op)).join(',');
    for (const other of ['general-rally', 'general-seize', 'general-last-stand', 'general-final-command'] as const) {
      expect(ops('general-breach'), other).not.toBe(ops(other));
    }
    expect(drawCalls('general-breach').calls.filter(c => c.op === 'lineTo').length).toBeGreaterThanOrEqual(6 * 3);
    expect(drawCalls('general-breach').styles).toContain('#123456');
  });

  it('fades out completely by the end of its life', () => {
    const rec = recordingContext();
    const alphas: number[] = [];
    const proxy = new Proxy(rec.ctx as unknown as Record<string, unknown>, {
      set(target, prop: string, value: unknown) {
        if (prop === 'globalAlpha') alphas.push(value as number);
        return Reflect.set(target, prop, value);
      },
    }) as unknown as CanvasRenderingContext2D;
    drawGeneralAbilityEffect(proxy, 'general-breach', 1, 0, 0, 40, style);
    expect(Math.max(...alphas)).toBeLessThanOrEqual(0.0001);
  });
});

describe('breached city marker (#939)', () => {
  const camera = new Camera();
  camera.setViewport(800, 600);
  camera.centerOn({ q: 3, r: 2 });
  const world = (breachedBy?: string) => ({
    cities: { fort: { owner: 'ai-1', position: { q: 3, r: 2 }, ...(breachedBy ? { breach: { byCivId: breachedBy } } : {}) } },
    map: { width: 40, height: 20, wrapsHorizontally: false },
  });
  const strokes = (state: ReturnType<typeof world>, viewerId: string, visible: boolean) => {
    const rec = recordingContext();
    const fullState = {
      ...state,
      civilizations: {
        [viewerId]: { visibility: { tiles: visible ? { '3,2': 'visible' } : {} } },
      },
    } as unknown as Parameters<typeof projectBreachedCityMarkers>[0];
    const markers = projectBreachedCityMarkers(fullState, viewerId);
    drawBreachedCityMarkers(rec.ctx, markers, state.map, camera);
    return rec.calls.filter(c => c.op === 'stroke').length;
  };

  it('marks nothing when no wall is open', () => {
    expect(strokes(world(), 'player', true)).toBe(0);
  });

  it('shows the breacher, the city\'s owner and anyone who can currently see the city', () => {
    expect(strokes(world('player'), 'player', false)).toBeGreaterThan(0);
    expect(strokes(world('player'), 'ai-1', false)).toBeGreaterThan(0);
    expect(strokes(world('player'), 'ai-2', true)).toBeGreaterThan(0);
  });

  it('never shows a rival\'s siege to a viewer who cannot see the city (no leak through fog)', () => {
    expect(strokes(world('player'), 'ai-2', false)).toBe(0);
  });
});
