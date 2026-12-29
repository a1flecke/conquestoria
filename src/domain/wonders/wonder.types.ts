import type { HexCoord } from '@/kernel/hex';
import type { CombatRole } from '@/core/types/unit-type';

export interface LegendaryWonderStep {
  readonly id: string;
  readonly description: string;
  readonly completed: boolean;
}

export interface LegendaryWonderProject {
  readonly wonderId: string;
  readonly ownerId: string;
  readonly cityId: string;
  readonly phase: 'locked' | 'questing' | 'ready_to_build' | 'building' | 'completed' | 'lost_race';
  readonly investedProduction: number;
  readonly transferableProduction: number;
  readonly questSteps: readonly LegendaryWonderStep[];
  // research_count step baselines, snapshotted when the project enters 'questing'.
  // Keyed by quest-step id. Optional — legacy saves (pre-MR10) default to undefined,
  // which evaluateLegendaryWonderStep treats as baseline 0 (grandfathered: lifetime
  // counts still complete the step, matching pre-MR10 behavior for in-flight projects).
  readonly questBaselines?: Readonly<Record<string, number>>;
}

export type LegendaryWonderAvailabilityStatus =
  | 'questing' | 'blocked' | 'buildable' | 'building' | 'scrapped' | 'lost_race' | 'completed';

export interface LegendaryWonderAvailabilityRecord {
  readonly status: LegendaryWonderAvailabilityStatus;
}

export interface LegendaryWonderTacticalEffectState {
  readonly trainingGrantsByCiv: Readonly<Record<string, { readonly era: number; readonly grantedRoles: readonly CombatRole[] }>>;
  readonly interceptionClaimTurnByCiv: Readonly<Record<string, number>>;
}

export interface CompletedLegendaryWonder {
  readonly ownerId: string;
  readonly cityId: string;
  readonly turnCompleted: number;
}

export interface DestroyedStrongholdRecord {
  readonly civId: string;
  readonly campId: string;
  readonly position: HexCoord;
  readonly turn: number;
}

export type LegendaryWonderDiscoverySiteType = 'natural-wonder' | 'tribal-village';

export interface LegendaryWonderDiscoveredSiteRecord {
  readonly civId: string;
  readonly siteId: string;
  readonly siteType: LegendaryWonderDiscoverySiteType;
  readonly position: HexCoord;
  readonly turn: number;
}

export interface LegendaryWonderNetworkPlanResolutionRecord {
  readonly civId: string;
  readonly planId: string;
  readonly definitionId: string;
  readonly cityId?: string;
  readonly stable: boolean;
  readonly turn: number;
}

export type LegendaryWonderMilitaryFact =
  | {
    readonly id: string;
    readonly kind: 'surviving-combat-win';
    readonly civId: string;
    readonly unitId: string;
    readonly role: CombatRole;
    readonly turn: number;
  }
  | {
    readonly id: string;
    readonly kind: 'fort-completed';
    readonly civId: string;
    readonly cityId: string;
    readonly position: HexCoord;
    readonly turn: number;
  }
  | {
    readonly id: string;
    readonly kind: 'fortification-repel';
    readonly civId: string;
    readonly unitId: string;
    readonly tier: 'fort' | 'citadel';
    readonly turn: number;
  }
  | {
    readonly id: string;
    readonly kind: 'successful-interception';
    readonly civId: string;
    readonly interceptorId: string;
    readonly turn: number;
  };

export interface LegendaryWonderHistory {
  readonly destroyedStrongholds: readonly DestroyedStrongholdRecord[];
  readonly discoveredSites: readonly LegendaryWonderDiscoveredSiteRecord[];
  readonly networkPlanResolutions?: readonly LegendaryWonderNetworkPlanResolutionRecord[];
  readonly militaryFacts?: readonly LegendaryWonderMilitaryFact[];
}

export interface LegacyLegendaryWonderStartedIntelEntry {
  readonly projectKey: string;
  readonly wonderId: string;
  readonly civId: string;
  readonly civName: string;
  readonly cityId: string;
  readonly cityName: string;
  readonly revealedTurn: number;
  readonly intelLevel: 'started';
  readonly kind?: undefined;
  readonly eventId?: undefined;
}

export interface LegendaryWonderStartedIntelEntry {
  readonly kind: 'started';
  readonly eventId: string;
  readonly projectKey: string;
  readonly wonderId: string;
  readonly civId: string;
  readonly civName: string;
  readonly cityId: string;
  readonly cityName: string;
  readonly revealedTurn: number;
  readonly intelLevel?: 'started';
}

export interface LegendaryWonderCompletedIntelEntry {
  readonly kind: 'completed';
  readonly eventId: string;
  readonly wonderId: string;
  readonly civId: string;
  readonly civName: string;
  readonly completionTurn: number;
  readonly learnedTurn: number;
}

export interface LegendaryWonderHostLocationIntelEntry {
  readonly kind: 'host-location-known';
  readonly eventId: string;
  readonly wonderId: string;
  readonly civId: string;
  readonly civName: string;
  readonly cityId: string;
  readonly cityName: string;
  readonly coord: HexCoord;
  readonly learnedTurn: number;
  readonly source: 'spy-location' | 'map-intel' | 'debug-grant';
}

export type LegendaryWonderIntelEntry =
  | LegacyLegendaryWonderStartedIntelEntry
  | LegendaryWonderStartedIntelEntry
  | LegendaryWonderCompletedIntelEntry
  | LegendaryWonderHostLocationIntelEntry;

export type NormalizedLegendaryWonderIntelEntry =
  | LegendaryWonderStartedIntelEntry
  | LegendaryWonderCompletedIntelEntry
  | LegendaryWonderHostLocationIntelEntry;
