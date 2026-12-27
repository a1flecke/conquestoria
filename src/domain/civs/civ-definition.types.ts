import type { StartPreference } from '@/domain/world';

export type PersonalityTrait = 'aggressive' | 'diplomatic' | 'expansionist' | 'trader';

export interface PersonalityTraits {
  traits: PersonalityTrait[];
  warLikelihood: number;      // 0-1, how likely to declare war
  diplomacyFocus: number;     // 0-1, how much to prioritize diplomacy
  expansionDrive: number;     // 0-1, how much to prioritize expansion
}

export type CivBonusEffect =
  | { type: 'faster_wonders'; speedMultiplier: number }
  | { type: 'auto_roads' }
  | { type: 'diplomacy_start_bonus'; bonus: number }
  | { type: 'mounted_movement'; bonus: number }
  | { type: 'free_tech_on_era' }
  | { type: 'faster_military'; speedMultiplier: number }
  | { type: 'extra_tech_speed'; speedMultiplier: number }
  | { type: 'trade_route_bonus'; bonusGold: number }
  | { type: 'naval_bonus'; visionBonus: number; navalCombatBonus: number }
  | { type: 'combat_production'; productionBonus: number }
  | { type: 'bushido' }
  | { type: 'faster_growth'; foodReduction: number }
  | { type: 'culture_pressure'; radiusBonus: number }
  | { type: 'industrial_efficiency'; productionBonus: number }
  | { type: 'fortified_defense'; defenseBonus: number }
  | { type: 'grassland_cavalry_heal'; healPerTurn: number }
  | { type: 'tundra_bonus'; foodBonus: number; productionBonus: number }
  | { type: 'siege_bonus'; damageMultiplier: number }
  | { type: 'peaceful_growth'; foodBonus: number; militaryPenalty: number }
  | { type: 'forest_industry'; productionBurst: number }
  | { type: 'wonder_rewards'; rewardMultiplier: number }
  | { type: 'naval_raiding'; movementBonus: number; coastalVisionBonus: number }
  | { type: 'homeland_defense'; defenseBonus: number }
  | { type: 'espionage_growth'; experienceBonus: number }
  | { type: 'forest_guardians'; defenseBonus: number; visionBonus: number; concealmentInForest: boolean; forestYieldBonus: number }
  | { type: 'allied_kingdoms'; treatyRelationshipBonus: number; allianceYieldBonus: number }
  | { type: 'coastal_science'; coastalScienceBonus: number; navalProductionBonus: number; navalCombatBonus: number };

export interface CivDefinition {
  id: string;
  name: string;
  color: string;
  leaderName?: string;
  cityNames?: string[];
  bonusName: string;
  bonusDescription: string;
  bonusEffect: CivBonusEffect;
  personality: PersonalityTraits;
  /**
   * Land this civilization leans toward when starts are assigned (design 2026-11-25, B3). Data only: it changes which
   * civilization gets which already-chosen start, never which sites are chosen and never the start floor.
   */
  startPreferences?: StartPreference[];
}

export type CustomCivPrimaryTraitId =
  | 'trade-dominance'
  | 'naval-supremacy'
  | 'scholarly'
  | 'expansionist'
  | 'stealth'
  | 'wonder-craft';

export type CustomCivTemperamentTrait = PersonalityTrait;

export interface CustomCivDefinition {
  readonly id: string;
  readonly name: string;
  readonly color: string;
  readonly leaderName: string;
  readonly cityNames: readonly string[];
  readonly primaryTrait: CustomCivPrimaryTraitId;
  readonly temperamentTraits: readonly CustomCivTemperamentTrait[];
}
