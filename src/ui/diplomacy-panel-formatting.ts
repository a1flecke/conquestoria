import type { GameState } from '@/core/types';
import type { DiplomaticAction, SettlementTerm, TreatyType } from '@/core/types/diplomacy';
import { describeWarGoalLabel } from '@/systems/war-goal-system';
import { getRivalryForViewer } from '@/systems/rivalry-system';
import type { SendAidFailureReason } from '@/systems/crisis-interaction-system';
import { TECH_TREE } from '@/systems/tech-definitions';
import type { getMinorCivLeaguePresentationForPlayer } from '@/systems/minor-civ-league-presentation';
import type { DiplomacyPanelCallbacks } from '@/application/panel-views-port';

export type { DiplomacyPanelCallbacks };

export type { GameState };

// Reasons canSendAid can disable the button for -- all player-facing, per spec's "cost,
// effect, and risk inline at the point of choice" UI requirement.
export function describeSendAidDisabledReason(
  reason: SendAidFailureReason,
  goldCost: number | null,
  techId: string | null,
): string {
  switch (reason) {
    case 'no-tech': {
      const techName = techId ? TECH_TREE.find(t => t.id === techId)?.name ?? techId : 'the required technology';
      return `Requires ${techName}.`;
    }
    case 'not-enough-gold': return goldCost !== null ? `Requires ${goldCost} gold.` : 'Not enough gold.';
    case 'already-aided': return 'You already sent aid for this crisis.';
    case 'flag-off': return 'Crisis interactions are not available yet.';
    case 'unknown-civ':
    case 'no-crisis':
      return 'Unavailable.';
  }
}

// #988: a viewer-safe war-goal label -- see `describeWarGoalLabel`'s own doc
// comment (war-goal-system.ts) for why this never reads a foreign civ's
// undiscovered state.
export function describeWarGoal(state: GameState, viewerId: string, opponentCivId: string): string | null {
  const label = describeWarGoalLabel(state, viewerId, opponentCivId);
  return label ? `War Goal: ${label}` : null;
}

// #989: a viewer-safe rivalry label -- getRivalryForViewer already redacts
// (returns null entirely for an opponent the viewer hasn't met, or one with
// no qualifying history), so this only formats what it returns. Cites the
// most recent concrete fact so the label is never an opaque score.
const RIVALRY_STATUS_LABEL: Record<string, string> = {
  rival: 'Longstanding Rival',
  cooling: 'Cooling Rivalry',
  'respected-foe': 'Fallen Rival',
  'reconciled-ally': 'Reconciled Rival',
};

export function describeRivalry(state: GameState, viewerId: string, opponentCivId: string): string | null {
  const rivalry = getRivalryForViewer(state, viewerId, opponentCivId);
  if (!rivalry) return null;
  const mostRecent = rivalry.facts[rivalry.facts.length - 1];
  const label = RIVALRY_STATUS_LABEL[rivalry.status] ?? 'Rivalry';
  return mostRecent ? `${label}: ${mostRecent.text} (turn ${mostRecent.turn})` : label;
}

// #988: summarize a settlement offer's terms for display to the recipient.
// The offer's own terms are the only information source -- it was
// constructed by the proposer and already names whatever it names.
export function summarizeSettlementTerms(state: GameState, terms: readonly SettlementTerm[]): string {
  if (terms.length === 0) return 'Unconditional (white) peace.';
  return terms.map(term => {
    switch (term.kind) {
      case 'transfer_city':
        return `Cede ${state.cities[term.cityId ?? '']?.name ?? 'a city'} to ${state.civilizations[term.toCivId ?? '']?.name ?? 'them'}`;
      case 'reparations':
        return `${term.goldAmount ?? 0} gold from ${state.civilizations[term.fromCivId ?? '']?.name ?? 'them'} to ${state.civilizations[term.toCivId ?? '']?.name ?? 'them'}`;
      case 'vassalize':
        return `${state.civilizations[term.vassalId ?? '']?.name ?? 'They'} becomes ${state.civilizations[term.overlordId ?? '']?.name ?? 'their'}'s vassal`;
      case 'release_vassal':
        return `${state.civilizations[term.vassalId ?? '']?.name ?? 'They'} is released from vassalage`;
    }
  }).join('; ');
}

export interface CivRowData {
  civId: string;
  civIdx: number;
  name: string;
  color: string;
  bonusName: string;
  relationship: number;
  barWidth: number;
  barColor: string;
  statusText: string;
  treaties: Array<{ label: string; turns: number; type: TreatyType }>;
  actions: Array<{ action: DiplomaticAction; isHostile: boolean; label?: string }>;
  /** For the viewer's own seceding city: how close it is to rejoining, and what moves it. */
  reunificationText: string | null;
  peaceRequestState: 'none' | 'incoming' | 'outgoing';
  peaceRequestId: string | null;
  incomingTreatyProposals: Array<{ id: string; label: string; expiresInTurns: number }>;
  atWar: boolean;
  warSinceText: string | null;
  /** Troops near cities souring opinion, either way; only units and cities this viewer can see or has found. */
  borderTensionText: string | null;
  /** #497: "Formerly a city-state" -- only for a viewer that had discovered the city-state (`graduatedFrom.knownBy`). */
  formerCityStateText: string | null;
  worldPressureStatusText: string | null;
  // #526 MR7 Task 7.1: exploit_weakness intel (severity + infected cities), gated on
  // the viewer's own diplomatic-networks -- see world-pressure-presentation.ts.
  worldPressureDetailText: string | null;
  sendAidCrisisId: string | null;
  sendAidLabel: string | null;
  sendAidHelpText: string | null;
  sendAidDisabled: boolean;
  sendAidDisabledReason: string | null;
  strategicCautionNoteText: string | null;
  // #989
  rivalryText: string | null;
  // #988
  warGoalStatusText: string | null;
  canDeclareWarGoal: boolean;
  canProposeSettlement: boolean;
  activeWarId: string | null;
  settlementOfferState: 'none' | 'incoming' | 'outgoing';
  settlementOfferId: string | null;
  settlementOfferSummaryText: string | null;
}

export interface MinorCivRowData {
  mcId: string;
  mcIdx: number;
  defName: string;
  defColor: string;
  archIcon: string;
  statusColor: string;
  statusText: string;
  questDescription: string | null;
  giftLabel: string;
  festivalLabel: string | null;
  festivalDisabledReason: string | null;
  regionalGrievanceText: string | null;
  economyHintText: string | null;
  compactText: string | null;
  compactPresentation: ReturnType<typeof getMinorCivLeaguePresentationForPlayer>;
  compactWarHelp: string | null;
  reparationsLabel: string | null;
  reparationsDisabledReason: string | null;
  atWar: boolean;
}

