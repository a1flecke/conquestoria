import type { PersonalityTraits } from '@/domain/civs';
import type { Tech, TechTrack } from '@/domain/research';
import type { UnitType } from '@/core/types/unit-type';
import type { AIStrategicRole } from '@/core/types/ai';
import { BUILDINGS } from '@/domain/production';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { resolveCivDefinition } from '@/domain/civs';
import type { NationalIntentPosture } from './ai-national-intent-posture';
import { sumOf, type AITerms } from './ai-decision-why';

/** A civilization type's authored personality, or the even-handed default for one without. */
export function getPersonality(state: Parameters<typeof resolveCivDefinition>[0], civType: string): PersonalityTraits {
  return resolveCivDefinition(state, civType)?.personality ?? {
    traits: [], warLikelihood: 0.5, diplomacyFocus: 0.5, expansionDrive: 0.5,
  };
}

const TRACK_WEIGHTS: Record<string, Record<TechTrack, number>> = {
  aggressive:   { military: 3, economy: 1, science: 1, civics: 0.5, exploration: 1.5, agriculture: 1, medicine: 0.5, philosophy: 0.5, arts: 0.5, maritime: 1, metallurgy: 2.5, construction: 1.5, communication: 0.5, espionage: 1.5, spirituality: 0.5 },
  diplomatic:   { military: 0.5, economy: 1.5, science: 1, civics: 3, exploration: 1, agriculture: 1, medicine: 1.5, philosophy: 2, arts: 2, maritime: 1, metallurgy: 0.5, construction: 1, communication: 2, espionage: 0.5, spirituality: 2 },
  expansionist: { military: 1, economy: 2, science: 1, civics: 1, exploration: 2.5, agriculture: 2, medicine: 1, philosophy: 0.5, arts: 0.5, maritime: 2, metallurgy: 1, construction: 2, communication: 1.5, espionage: 1, spirituality: 0.5 },
  trader:       { military: 0.5, economy: 3, science: 1, civics: 1.5, exploration: 1.5, agriculture: 1.5, medicine: 1, philosophy: 1, arts: 1.5, maritime: 2, metallurgy: 0.5, construction: 1, communication: 2, espionage: 1, spirituality: 1 },
};

/**
 * #1087: `posture` (#1086's `NationalIntentPosture`) multiplies only the military-track
 * component -- it does not blanket-scale every track, so a `dominate` civ prioritizes
 * military research without every other track being crushed toward zero. Required, not
 * optional, mirroring `weightProductionRoles`'s own #1086 precedent.
 */
export function weightTechChoice(personality: PersonalityTraits, tech: Tech, posture: NationalIntentPosture): number {
  let weight = 1;
  for (const trait of personality.traits) {
    const trackWeights = TRACK_WEIGHTS[trait];
    if (trackWeights) {
      weight *= trackWeights[tech.track];
    }
  }
  if (tech.track === 'military') {
    weight *= posture.researchMilitaryTrackWeight;
  }
  return weight;
}

// #1956: era-scaled, catalog-driven classification replaces the Era-1 hardcoded item lists so
// aggressive, expansionist, diplomatic, and trader personalities shape production across all 12 eras.
const LEGACY_MILITARY_BUILDINGS = new Set(['barracks', 'walls', 'stable', 'forge']);
const LEGACY_ECONOMY_BUILDINGS = new Set(['marketplace', 'harbor', 'lumbermill', 'quarry-building']);

export function weightProductionChoice(
  personality: PersonalityTraits,
  itemId: string,
  underThreat: boolean,
): number {
  let weight = 1;

  if (itemId in UNIT_DEFINITIONS) {
    const def = UNIT_DEFINITIONS[itemId as UnitType];
    if (def.canFoundCity) {
      weight *= 1 + personality.expansionDrive;
    } else if (def.domain === 'naval' && (def.cargoCapacity ?? 0) > 0) {
      weight *= 1 + personality.expansionDrive * 0.4;
    } else if ((def.tradeCapacity ?? 0) > 0) {
      weight *= 1 + (1 - personality.warLikelihood);
    } else if (def.domain === 'naval' && (def.strength > 0 || (def.carrierDeckCapacity ?? 0) > 0)) {
      weight *= 1 + personality.warLikelihood * 0.5;
    } else if (def.strength > 0 || itemId === 'scout') {
      weight *= 1 + personality.warLikelihood;
      if (underThreat) weight *= 2;
    }
    return weight;
  }

  const building = itemId in BUILDINGS ? BUILDINGS[itemId] : undefined;
  if (building?.category === 'military' || LEGACY_MILITARY_BUILDINGS.has(itemId)) {
    weight *= 1 + personality.warLikelihood;
    if (underThreat) weight *= 2;
  } else if (building?.category === 'economy' || LEGACY_ECONOMY_BUILDINGS.has(itemId)) {
    weight *= 1 + (1 - personality.warLikelihood);
  }

  return weight;
}

const COMBAT_PRODUCTION_ROLES = new Set<AIStrategicRole>([
  'capture',
  'frontline',
  'anti-armor',
  'ranged',
  'siege',
  'mobile',
  'air-combat',
  'air-defense',
  'naval-combat',
  'escort',
]);

/**
 * #1086: `posture` is national intent's typed bias table (see ai-national-intent.ts) --
 * a required parameter, not optional, so every call site is forced to consider it rather
 * than silently defaulting. Every existing personality-only term is preserved exactly;
 * posture only multiplies the settlement/economy/combat groupings, never replaces them.
 */
export function weightProductionRoles(
  personality: PersonalityTraits,
  roles: readonly AIStrategicRole[],
  posture: NationalIntentPosture,
): number {
  let score = 0;
  if (roles.some(role => COMBAT_PRODUCTION_ROLES.has(role))) {
    score += personality.warLikelihood * 20 * posture.combatRoleWeight;
  }
  if (roles.includes('settlement')) {
    score += personality.expansionDrive * 24 * posture.settlementRoleWeight;
  }
  if (roles.includes('transport') || roles.includes('recon')) {
    score += personality.expansionDrive * 8 * posture.settlementRoleWeight;
  }
  if (roles.includes('trade')) {
    score += (personality.traits.includes('trader') ? 16 : 0) * posture.economyRoleWeight;
  }
  if (roles.includes('espionage')) {
    score += personality.diplomacyFocus * 4 * posture.economyRoleWeight;
  }
  if (roles.includes('missionary')) {
    score += personality.diplomacyFocus * 6 * posture.economyRoleWeight;
  }
  return score;
}

/**
 * What speaks for a war and against it; more than nothing in all, and it is wanted. #545 MR5: strategic weapons known
 * to be on the other side raise the bar (`caution`) but never forbid the war.
 */
export const warTerms = (
  personality: PersonalityTraits, relationship: number, militaryAdvantage: number, caution: number, posture: NationalIntentPosture,
): AITerms => ({
  'a taste for war against their strength': personality.warLikelihood * militaryAdvantage,
  'what any war must outweigh': -0.8,
  'good relations': -Math.max(0, relationship) / 100,
  'their strategic weapons': -caution,
  'the national ambition': posture.warDeclarationBias,
});

/**
 * #1087: `posture` shifts the ordinary (post-turn-5) war threshold only -- the early-turn
 * rush branch stays a hardcoded personality-only rule, independent of intent, matching its
 * existing documented intent (a fixed opening-turns policy, not ongoing war scoring).
 */
export function shouldDeclareWar(
  personality: PersonalityTraits,
  relationship: number,
  militaryAdvantage: number,
  currentTurn: number,
  hasMetTarget: boolean,
  hasBorderPressure: boolean,
  targetHasKnownStrategicCapability: boolean,
  strategicDeterrenceCautionWeight: number,
  posture: NationalIntentPosture,
): boolean {
  if (!hasMetTarget) return false;
  if (relationship > 30) return false;
  if (currentTurn <= 5) {
    return hasBorderPressure
      && relationship <= -80
      && militaryAdvantage >= 2
      && personality.warLikelihood >= 0.8;
  }
  return sumOf(warTerms(
    personality, relationship, militaryAdvantage, targetHasKnownStrategicCapability ? strategicDeterrenceCautionWeight : 0, posture,
  )) > 0;
}
