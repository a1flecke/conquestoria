import type { GameState } from '@/core/types';
import type {
  GrandContestAward,
  GrandContestEffect,
  GrandContestEffectKind,
  GrandContestMedal,
} from '@/core/types/grand-contests';
import { isGrandContestsEnabled } from './grand-contests-setting.queries';
import { GRAND_CONTEST_DEFINITIONS, GRAND_CONTEST_RULES } from './grand-contests.catalog';

/**
 * #1693 Grand Contest prizes. An award gives its medal tier's effect (only that tier's, never the lower tiers too),
 * and the champion also gets the contest's champion effect. It is full strength until `halfwayTurn`, half after, and
 * gone once the next edition of the same contest opens. The prize follows the civilization, never the trophy city:
 * capturing the landmark gives the captor nothing.
 */

const MEDAL_TIER: Record<GrandContestMedal, 0 | 1 | 2> = { bronze: 0, silver: 1, gold: 2 };

export function getGrandContestPrizeStrength(state: GameState, award: GrandContestAward): 0 | 0.5 | 1 {
  if (!Number.isFinite(award.edition) || !Number.isFinite(state.turn)) return 0;
  const gc = state.grandContests;
  const lastEdition = gc?.history[award.contestId]?.lastEdition ?? award.edition;
  const laterEditionOpen = Object.values(gc?.active ?? {})
    .some(contest => contest.contestId === award.contestId && contest.edition > award.edition);
  if (lastEdition > award.edition || laterEditionOpen) return 0;
  return Number.isFinite(award.halfwayTurn) && state.turn < award.halfwayTurn ? 1 : 0.5;
}

export interface ActiveGrandContestPrize {
  award: GrandContestAward;
  /** Whether this effect is the award's medal tier or its championship. */
  source: 'medal' | 'champion';
  effect: GrandContestEffect;
  strength: 0.5 | 1;
}

export function getActiveGrandContestPrizes(state: GameState, civId: string): ActiveGrandContestPrize[] {
  const civ = state.civilizations[civId];
  if (!isGrandContestsEnabled(state.settings) || !civ || civ.isEliminated === true) return [];
  const prizes: ActiveGrandContestPrize[] = [];
  for (const award of state.grandContests?.awards ?? []) {
    if (award.civId !== civId) continue;
    const strength = getGrandContestPrizeStrength(state, award);
    if (strength === 0) continue;
    const definition = GRAND_CONTEST_DEFINITIONS[award.contestId];
    if (award.medal) {
      const amount = definition.medalAmounts[MEDAL_TIER[award.medal]];
      prizes.push({ award, source: 'medal', effect: { kind: definition.medalEffectKind, amount }, strength });
    }
    if (award.champion) prizes.push({ award, source: 'champion', effect: definition.championEffect, strength });
  }
  return prizes;
}

export type GrandContestCivBonus = Record<GrandContestEffectKind, number>;

/** The summed prize effects for a civ: amount × strength per kind, floored, then clamped to the stacking caps. */
export function getGrandContestCivBonus(state: GameState, civId: string): GrandContestCivBonus {
  const bonus: GrandContestCivBonus = { food: 0, production: 0, happiness: 0, 'unit-xp': 0 };
  const civ = state.civilizations[civId];
  if (!isGrandContestsEnabled(state.settings) || !civ || civ.isEliminated === true) return bonus;
  const raw: GrandContestCivBonus = { food: 0, production: 0, happiness: 0, 'unit-xp': 0 };
  for (const prize of getActiveGrandContestPrizes(state, civId)) {
    raw[prize.effect.kind] += prize.effect.amount * prize.strength;
  }
  for (const kind of Object.keys(bonus) as GrandContestEffectKind[]) {
    bonus[kind] = Math.min(GRAND_CONTEST_RULES.stackCaps[kind], Math.floor(raw[kind]));
  }
  return bonus;
}
