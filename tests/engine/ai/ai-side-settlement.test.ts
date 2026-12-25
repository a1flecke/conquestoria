import { describe, expect, it } from 'vitest';
import { planSideSettlementOrder, type SideSettlementWorld } from '@/engine/ai/ai-side-settlement';

const site = { anchor: { q: 6, r: 2 } };

function world(units: SideSettlementWorld['units']): SideSettlementWorld {
  return { civilizations: { 'ai-1': { units: Object.keys(units) } }, units };
}

describe('planSideSettlementOrder (#1693)', () => {
  it('sends the first free settler to the site', () => {
    const order = planSideSettlementOrder(world({
      b: { id: 'b', type: 'settler', position: { q: 0, r: 0 } },
      a: { id: 'a', type: 'settler', position: { q: 1, r: 0 } },
      w: { id: 'w', type: 'warrior', position: { q: 0, r: 0 } },
    }), 'ai-1', site, new Set());
    expect(order).toEqual({ unitId: 'a', destination: site.anchor });
  });

  it('leaves alone a settler that is busy, aboard, automated or already there', () => {
    const order = planSideSettlementOrder(world({
      a: { id: 'a', type: 'settler', position: { q: 0, r: 0 } },
      b: { id: 'b', type: 'settler', position: { q: 0, r: 0 }, transportId: 't' },
      c: { id: 'c', type: 'settler', position: { q: 0, r: 0 }, automation: { mode: 'auto-explore' } },
      d: { id: 'd', type: 'settler', position: { ...site.anchor } },
    }), 'ai-1', site, new Set(['a']));
    expect(order).toBeNull();
  });

  it('sends no second settler while one is already on its way', () => {
    const order = planSideSettlementOrder(world({
      a: { id: 'a', type: 'settler', position: { q: 0, r: 0 }, automation: { mode: 'journey', destination: { q: 9, r: 9 } } },
      b: { id: 'b', type: 'settler', position: { q: 0, r: 0 } },
    }), 'ai-1', site, new Set());
    expect(order).toBeNull();
  });

  it('re-points a journey that could not move this round to the site named now (#1934)', () => {
    // lh-veteran-medium: ai-1's settler waited at a land bridge another civ's scout held, its journey kept, while ai-3
    // settled the site it was bound for. A settler that walked this round keeps its journey: a site that shifts with fog
    // never turns it around. One that could not walk is re-sent to the site the planner names now.
    const bound = { mode: 'journey', destination: { q: 9, r: 9 } };
    expect(planSideSettlementOrder(world({
      a: { id: 'a', type: 'settler', position: { q: 0, r: 0 }, automation: bound, hasMoved: false },
    }), 'ai-1', site, new Set())).toEqual({ unitId: 'a', destination: site.anchor });
    expect(planSideSettlementOrder(world({
      a: { id: 'a', type: 'settler', position: { q: 0, r: 0 }, automation: bound, hasMoved: true },
    }), 'ai-1', site, new Set())).toBeNull();
    expect(planSideSettlementOrder(world({
      a: { id: 'a', type: 'settler', position: { q: 0, r: 0 }, automation: { mode: 'journey', destination: { ...site.anchor } },
        hasMoved: false },
    }), 'ai-1', site, new Set())).toBeNull();
  });

  it('does nothing without a site', () => {
    expect(planSideSettlementOrder(world({
      a: { id: 'a', type: 'settler', position: { q: 0, r: 0 } },
    }), 'ai-1', null, new Set())).toBeNull();
  });
});
