import { published } from '@/kernel/event-bus';
import type { GameState } from '@/core/types';
import { joinEmbargo, cleanupEmbargoes } from '@/systems/diplomacy-embargoes';
import { processVassalageTurn } from '@/systems/diplomacy-vassalage';
import { reconcileMinorCivLeagues } from '@/systems/minor-civ-league-system';
import { scrubStaleForeignRoutes, scrubEmbargoedRoutes, scrubUnpermittedRoutes } from '@/systems/trade-route-lifecycle';
import { pruneExpiredRouteAllowances } from '@/systems/commerce-permissions';
import { engineMovementCommandPort } from '@/engine/commands';
import { advanceRouteRunners } from '@/systems/trade-route-runner';
import type { RoundPhase, RoundPhaseContext } from './types';

/**
 * Standing obligations and trade routes: vassalage advances (human decisions stay recipient-owned, #910); vassals
 * join their overlord's embargoes; routes made stale by war or hostile relations, and routes to embargoed civs,
 * are terminated (spent embargoes are cleaned up); caravan route-runners advance.
 */
function runDiplomacyTrade(state: GameState, context: RoundPhaseContext): GameState {
  let newState = state;
  const { bus } = context;
  // #910: human decisions remain recipient-owned; this only advances obligations.
  newState = reconcileMinorCivLeagues(published(bus, processVassalageTurn(newState)));

  // --- Vassal auto-joins overlord's embargoes ---
  for (const [civId, civ] of Object.entries(newState.civilizations)) {
    const overlordId = civ.diplomacy.vassalage.overlord;
    if (!overlordId) continue;
    for (const embargo of newState.embargoes) {
      if (embargo.participants.includes(overlordId) && !embargo.participants.includes(civId)) {
        newState = { ...newState, embargoes: joinEmbargo(newState.embargoes, embargo.id, civId) };
      }
    }
  }

  // --- S6a: terminate stale foreign routes (war / hostile relations) ---
  if (newState.marketplace) {
    newState = published(bus, scrubStaleForeignRoutes(newState));
  }

  // --- S6a: terminate routes to embargoed civs ---
  if (newState.marketplace) {
    newState = published(bus, scrubEmbargoedRoutes(newState));
    newState = { ...newState, embargoes: cleanupEmbargoes(newState.embargoes) };
  }

  // --- #1499 MR02: terminate foreign routes with no commercial permission once any legacy
  // route-only allowance has expired; spent allowances are pruned in the same pass ---
  if (newState.marketplace) {
    newState = published(bus, scrubUnpermittedRoutes(newState));
    newState = pruneExpiredRouteAllowances(newState);
  }

  // --- S6b: advance caravan route-runners ---
  if (newState.marketplace) {
    newState = advanceRouteRunners(newState, bus, engineMovementCommandPort);
  }
  return newState;
}

export const diplomacyTradePhase: RoundPhase = { id: 'diplomacy-trade', run: runDiplomacyTrade };
