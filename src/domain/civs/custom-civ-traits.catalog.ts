import type { CivBonusEffect, CustomCivPrimaryTraitId, PersonalityTraits } from './civ-definition.types';

export interface CustomCivPrimaryTraitMetadata {
  id: CustomCivPrimaryTraitId;
  label: string;
  description: string;
  bonusName: string;
  bonusDescription: string;
  bonusEffect: CivBonusEffect;
  personalityBase: Omit<PersonalityTraits, 'traits'>;
}

export const CUSTOM_CIV_PRIMARY_TRAITS: CustomCivPrimaryTraitMetadata[] = [
  {
    id: 'trade-dominance',
    label: 'Trade Dominance',
    description: 'Build around richer routes and commercial leverage.',
    bonusName: 'Golden Exchange',
    bonusDescription: 'Trade routes yield additional gold.',
    bonusEffect: { type: 'trade_route_bonus', bonusGold: 2 },
    personalityBase: { warLikelihood: 0.25, diplomacyFocus: 0.75, expansionDrive: 0.45 },
  },
  {
    id: 'naval-supremacy',
    label: 'Naval Supremacy',
    description: 'Project power and scouting reach along the coast.',
    bonusName: 'Sea Dominion',
    bonusDescription: 'Coastal cities see farther and support stronger fleets.',
    bonusEffect: { type: 'naval_bonus', visionBonus: 1, navalCombatBonus: 0.1 },
    personalityBase: { warLikelihood: 0.4, diplomacyFocus: 0.45, expansionDrive: 0.65 },
  },
  {
    id: 'scholarly',
    label: 'Scholarly',
    description: 'Lean into faster discovery and statecraft.',
    bonusName: 'Academies of State',
    bonusDescription: 'Research speed is moderately increased.',
    bonusEffect: { type: 'extra_tech_speed', speedMultiplier: 1.15 },
    personalityBase: { warLikelihood: 0.2, diplomacyFocus: 0.7, expansionDrive: 0.4 },
  },
  {
    id: 'expansionist',
    label: 'Expansionist',
    description: 'Push outward with stronger frontier momentum.',
    bonusName: 'Frontier Engine',
    bonusDescription: 'Mounted units move farther across the map.',
    bonusEffect: { type: 'mounted_movement', bonus: 1 },
    personalityBase: { warLikelihood: 0.45, diplomacyFocus: 0.35, expansionDrive: 0.85 },
  },
  {
    id: 'stealth',
    label: 'Stealth',
    description: 'Favor covert pressure and sharper spy growth.',
    bonusName: 'Quiet Knives',
    bonusDescription: 'Spies gain additional experience from operations.',
    bonusEffect: { type: 'espionage_growth', experienceBonus: 1 },
    personalityBase: { warLikelihood: 0.3, diplomacyFocus: 0.55, expansionDrive: 0.45 },
  },
  {
    id: 'wonder-craft',
    label: 'Wonder Craft',
    description: 'Chase prestige through amplified wonder rewards.',
    bonusName: 'Legacy Workshops',
    bonusDescription: 'Legendary wonder rewards are modestly amplified.',
    bonusEffect: { type: 'wonder_rewards', rewardMultiplier: 1.15 },
    personalityBase: { warLikelihood: 0.2, diplomacyFocus: 0.6, expansionDrive: 0.5 },
  },
];
