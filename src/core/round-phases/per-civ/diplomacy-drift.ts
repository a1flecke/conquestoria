import type { GameState } from '@/core/types';
import { processRelationshipDrift, decayEvents } from '@/systems/diplomacy-state';
import { decayTreachery } from '@/systems/diplomacy-treachery';
import { tickTreaties } from '@/systems/diplomacy-treaties';
import { hasBorderTension } from '@/systems/border-tension';
import { getVassalageMilitaryCount } from '@/systems/diplomacy-vassal-rules';
import { getLegacyDiplomaticGainMultiplier } from '@/systems/legacy-victory-rewards';
import type { CivTurn } from './types';

/**
 * Relationship drift against neighbours whose troops stand near this civ's cities, event and treaty decay, and trade
 * agreement income.
 */
export function driftCivDiplomacy(state: GameState, turn: CivTurn, grossGoldByCiv: Record<string, number>): void {
  const { civId, civ } = turn;

  // Process diplomacy
  if (civ.diplomacy) {
    // The civ resents rivals whose troops stand near its own cities (#1763 follow-up: the intruder used to
    // lose opinion of the civ it approached, so massing troops on a border earned the approached civ's goodwill).
    const unitsNearBorder: Record<string, boolean> = {};
    for (const otherCivId of Object.keys(state.civilizations)) {
      if (otherCivId === civId) continue;
      unitsNearBorder[otherCivId] = hasBorderTension(state, civId, otherCivId);
    }

    let dipState = processRelationshipDrift(civ.diplomacy, unitsNearBorder);
    // Diplomatic Stage 1 (Diplomatic Prestige): amplify positive peaceful relationship gains.
    const gainMult = getLegacyDiplomaticGainMultiplier(state, civId);
    if (gainMult > 1) {
      const boostedRelationships = { ...dipState.relationships };
      for (const [otherId, nextRel] of Object.entries(boostedRelationships)) {
        const prevRel = civ.diplomacy.relationships[otherId] ?? 0;
        const delta = nextRel - prevRel;
        if (delta > 0) {
          boostedRelationships[otherId] = Math.min(100, Math.round(prevRel + delta * gainMult));
        }
      }
      dipState = { ...dipState, relationships: boostedRelationships };
    }
    dipState = decayEvents(dipState, state.turn);
    dipState = tickTreaties(dipState);

    // Treachery decay
    dipState = decayTreachery(dipState, state.turn);

    // Trade agreement gold income
    for (const treaty of dipState.treaties) {
      if (treaty.type === 'trade_agreement' && treaty.goldPerTurn) {
        grossGoldByCiv[civId] = (grossGoldByCiv[civId] ?? 0) + treaty.goldPerTurn;
      }
    }

    const live = state.civilizations[civId];
    // `civ` is the snapshot this visit began with. Vassalage is not drift's to change, and `recordVassalagePeaks` has
    // already updated it on the live record this visit, so the live value is kept.
    if (live) live.diplomacy = { ...dipState, vassalage: live.diplomacy.vassalage };
  }
}

/**
 * Raises the civ's recorded peak city and military counts, which vassalage eligibility reads.
 */
export function recordVassalagePeaks(state: GameState, turn: CivTurn): void {
  const { civId, currentCivState } = turn;

  // Update peak counts (read from state to pick up earlier mutations in this loop)
  if (currentCivState.diplomacy) {
    const cityCount = currentCivState.cities.length;
    const milCount = getVassalageMilitaryCount(state, civId);
    const live = state.civilizations[civId];
    if (!live) return;
    if (cityCount > currentCivState.diplomacy.vassalage.peakCities) {
      live.diplomacy = { ...live.diplomacy, vassalage: { ...live.diplomacy.vassalage, peakCities: cityCount } };
    }
    if (milCount > currentCivState.diplomacy.vassalage.peakMilitary) {
      live.diplomacy = { ...live.diplomacy, vassalage: { ...live.diplomacy.vassalage, peakMilitary: milCount } };
    }
  }
}
