// #990: the chain-side consumer of the shared staged-lifecycle engine
// (staged-lifecycle-engine.ts). The crisis turn adapter uses the same loop.
// Each domain owns its city-loss policy and resolution payload.
//
// Civ-elimination invalidation is NOT handled here: like `activeCrises`, a
// dead civ's `activeEventChains` entries are scrubbed directly by
// `civilization-elimination-system.ts` (see `ELIMINATED_CIV_AREAS.
// activeEventChains`), the same one-time full-state teardown path crises use
// — no separate per-turn sweep needed.
//
// War-ended and faction-gone invalidation triggers are NOT exercised by this
// module: the one shipped chain (`financial-panic`) has no war or faction
// dependency, so nothing here currently calls into them. A future chain that
// does would add its own domain-specific invalidation call alongside this
// one, following the same city-lost/civ-eliminated pattern rather than
// inventing a third shape.
import type { ActiveEventChain, EventChainCancellationReason, GameState } from '@/core/types';
import type { CommandOutcome, PendingEvent } from '@/kernel/event-bus';
import { runStagedLifecycleTurnOutcome } from './staged-lifecycle-engine';
import { tickEventChainByKind } from './event-chain-progression';

export function processEventChainTurn(state: GameState): CommandOutcome<GameState> {
  return runStagedLifecycleTurnOutcome(
    state,
    { get: s => s.activeEventChains, set: (s, activeEventChains) => ({ ...s, activeEventChains }) },
    tickEventChainByKind,
  );
}

export function resolveEventChain(
  state: GameState,
  chainId: string,
  outcome: EventChainCancellationReason,
): CommandOutcome<GameState> {
  const chain = state.activeEventChains?.[chainId];
  if (!chain) return { state, events: [] };
  const { [chainId]: _removed, ...rest } = state.activeEventChains ?? {};
  return {
    state: { ...state, activeEventChains: rest },
    events: [{
      type: 'eventchain:resolved',
      data: {
        chainId, kind: chain.kind, civId: chain.targetCivId, outcome, priorChoices: chain.priorChoices,
      },
    }],
  };
}

/** Keep a chain with surviving targets and cancel it when its last target is lost. */
export function handleCityLeftForEventChains(state: GameState, cityId: string): CommandOutcome<GameState> {
  let nextState = state;
  const events: PendingEvent[] = [];
  for (const [chainId, chain] of Object.entries(state.activeEventChains ?? {})) {
    if (!chain.cityIds.includes(cityId)) continue;
    const cityIds = chain.cityIds.filter(id => id !== cityId);
    if (cityIds.length === 0) {
      const resolved = resolveEventChain(nextState, chainId, 'city-lost');
      nextState = resolved.state;
      events.push(...resolved.events);
    } else {
      const updated: ActiveEventChain = { ...chain, cityIds };
      nextState = { ...nextState, activeEventChains: { ...(nextState.activeEventChains ?? {}), [chainId]: updated } };
    }
  }
  return { state: nextState, events };
}
