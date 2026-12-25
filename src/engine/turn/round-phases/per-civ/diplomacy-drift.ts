import type { GameState } from '@/core/types';
import { withMajorCiv } from '@/systems/civilization-liveness';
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
export function driftCivDiplomacy(state: GameState, turn: CivTurn, grossGoldByCiv: Record<string, number>): GameState {
  const { civId } = turn;
  // The live record: tribute and vassalage peaks have already changed this civ's diplomacy this visit.
  const diplomacy = state.civilizations[civId]?.diplomacy;

  // Process diplomacy
  if (diplomacy) {
    // The civ resents rivals whose troops stand near its own cities (#1763 follow-up: the intruder used to
    // lose opinion of the civ it approached, so massing troops on a border earned the approached civ's goodwill).
    const unitsNearBorder: Record<string, boolean> = {};
    for (const otherCivId of Object.keys(state.civilizations)) {
      if (otherCivId === civId) continue;
      unitsNearBorder[otherCivId] = hasBorderTension(state, civId, otherCivId);
    }

    let dipState = processRelationshipDrift(diplomacy, unitsNearBorder);
    // Diplomatic Stage 1 (Diplomatic Prestige): amplify positive peaceful relationship gains.
    const gainMult = getLegacyDiplomaticGainMultiplier(state, civId);
    if (gainMult > 1) {
      const boostedRelationships = { ...dipState.relationships };
      for (const [otherId, nextRel] of Object.entries(boostedRelationships)) {
        const prevRel = diplomacy.relationships[otherId] ?? 0;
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

    return withMajorCiv(state, civId, live => ({ ...live, diplomacy: dipState }));
  }
  return state;
}

/**
 * Raises the civ's recorded peak city and military counts, which vassalage eligibility reads.
 */
export function recordVassalagePeaks(state: GameState, turn: CivTurn): GameState {
  const { civId, currentCivState } = turn;

  // Update peak counts (read from state to pick up earlier mutations in this loop)
  if (currentCivState.diplomacy) {
    const cityCount = currentCivState.cities.length;
    const milCount = getVassalageMilitaryCount(state, civId);
    const { peakCities, peakMilitary } = currentCivState.diplomacy.vassalage;
    if (cityCount <= peakCities && milCount <= peakMilitary) return state;
    return withMajorCiv(state, civId, live => ({
      ...live,
      diplomacy: {
        ...live.diplomacy,
        vassalage: {
          ...live.diplomacy.vassalage,
          ...(cityCount > peakCities ? { peakCities: cityCount } : {}),
          ...(milCount > peakMilitary ? { peakMilitary: milCount } : {}),
        },
      },
    }));
  }
  return state;
}
