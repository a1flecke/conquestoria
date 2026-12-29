import type { CombatRole } from '@/core/types/unit-type';
import type { LegendaryWonderResourceScope, ResourceType, ResourceYield } from '@/core/types/resources';
import type { TechTrack } from '@/domain/research';

export interface LegendaryWonderResourceCountQuestStep {
  id: string;
  type: 'resource-count';
  resource: ResourceType;
  target: number;
  scope: LegendaryWonderResourceScope;
  description?: string;
}

interface LegendaryWonderQuestStepBase {
  id: string;
  description?: string;
}

export type LegendaryWonderStandardQuestStep =
  | (LegendaryWonderQuestStepBase & { type: 'required-techs'; techIds: readonly string[] })
  | (LegendaryWonderQuestStepBase & {
    type: 'specific-buildings'; buildingIds: string[]; cityScope: 'host-city' | 'distinct-cities'; targetCount?: number;
  })
  | (LegendaryWonderQuestStepBase & {
    type: 'network-plan-resolutions'; targetCount: number; definitionIds: string[]; stableOnly: boolean; hostCityOnly?: boolean;
  })
  | (LegendaryWonderQuestStepBase & { type: 'discover_wonder'; targetCount?: number })
  | (LegendaryWonderQuestStepBase & {
    type: 'trade_route' | 'trade-routes-established';
    targetCount?: number;
    routeRequirement?: 'any' | 'coastal' | 'overseas' | 'long-range';
    minimumRouteDistance?: number;
  })
  | (LegendaryWonderQuestStepBase & { type: 'research_count'; targetCount?: number; track?: TechTrack })
  | (LegendaryWonderQuestStepBase & { type: 'defeat_stronghold'; targetCount?: number; scope?: 'near-city' | 'any'; radius?: number })
  | (LegendaryWonderQuestStepBase & {
    type: 'buildings-in-multiple-cities'; targetCount?: number; cityScope?: 'host-city' | 'empire'; minimumBuildingsPerCity?: number;
  })
  | (LegendaryWonderQuestStepBase & { type: 'map-discoveries'; targetCount?: number; discoveryTypes?: Array<'natural-wonder' | 'tribal-village'> })
  | (LegendaryWonderQuestStepBase & { type: 'field-combat-roles'; targetUnitCount: number; targetRoleCount: number; allowedRoles?: CombatRole[] })
  | (LegendaryWonderQuestStepBase & { type: 'surviving-combat-wins'; targetCount: number; allowedRoles?: CombatRole[] })
  | (LegendaryWonderQuestStepBase & { type: 'fort-completions'; targetCount: number; distinctCityTerritories?: boolean })
  | (LegendaryWonderQuestStepBase & { type: 'fortification-repels'; targetCount: number; tiers?: Array<'fort' | 'citadel'> })
  | (LegendaryWonderQuestStepBase & { type: 'successful-interceptions'; targetCount: number });

export type LegendaryWonderQuestStepDefinition =
  | LegendaryWonderStandardQuestStep
  | LegendaryWonderResourceCountQuestStep;

export type LegendaryWonderTacticalEffect =
  | { kind: 'per-era-role-training-xp'; roles: CombatRole[]; experience: number; maxGrantsPerEra: number; aiValue: number }
  | { kind: 'fort-occupant-healing'; amount: number; aiValue: number }
  | { kind: 'adjacent-citadel-defense'; multiplier: number; stackingGroup: string; excludedRoles: CombatRole[]; aiValue: number }
  | { kind: 'aa-radius-extension'; providerKind: 'sam-site'; radius: number; aiValue: number }
  | { kind: 'first-owner-turn-interception-modifier'; multiplier: number; stackingGroup: string; aiValue: number };

export interface LegendaryWonderReward {
  summary: string;
  instantResearch?: number;
  civYieldBonus?: Partial<ResourceYield>;
  cityYieldBonus?: Partial<ResourceYield>;
  tacticalEffects?: LegendaryWonderTacticalEffect[];
}

export interface LegendaryWonderDefinition {
  id: string;
  name: string;
  era: number;
  productionCost: number;
  requiredTechs: string[];
  requiredResources: string[];
  cityRequirement: 'river' | 'coastal' | 'any';
  questSteps: LegendaryWonderQuestStepDefinition[];
  reward: LegendaryWonderReward;
}
