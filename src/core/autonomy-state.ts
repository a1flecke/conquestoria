import type { HexCoord } from '@/kernel/hex';
import type { Draft } from '@/kernel/immutability';

export type NetworkPlanTarget =
  | { readonly kind: 'city'; readonly cityId: string }
  | { readonly kind: 'unit'; readonly unitId: string }
  | { readonly kind: 'formation'; readonly unitIds: readonly string[] }
  | { readonly kind: 'route'; readonly routeId: string }
  | { readonly kind: 'zone'; readonly center: HexCoord; readonly radius: number };

export type NetworkPlanStatus =
  | 'preparing'
  | 'active'
  | 'paused'
  | 'recovering'
  | 'completed'
  | 'canceled';

export type NetworkPlanDefinitionId =
  | 'harden'
  | 'exploit'
  | 'fabrication-sprint'
  | 'research-mesh'
  | 'logistics-routing'
  | 'survey-grid'
  | 'guardian-screen'
  | 'swarm-strike';

export type NetworkPlanSource =
  | { readonly kind: 'unit'; readonly unitId: string }
  | { readonly kind: 'city'; readonly cityId: string };

export type AutonomyPostureId = 'safeguarded' | 'integrated' | 'accelerated';

export interface NetworkPlan {
  readonly id: string;
  readonly ownerCivId: string;
  readonly definitionId: NetworkPlanDefinitionId;
  readonly sourceUnitId?: string;
  /** MR4 source form; sourceUnitId remains for schema-3 compatibility until migration normalizes it. */
  readonly source?: NetworkPlanSource;
  readonly target: NetworkPlanTarget;
  /** Stable, explicit recipients for plans that affect more than their primary target. */
  readonly linkedUnitIds?: readonly string[];
  readonly linkedCityIds?: readonly string[];
  readonly surgeResolutionTurn?: number | null;
  readonly status: NetworkPlanStatus;
  readonly createdTurn: number;
  readonly nextResolutionTurn: number;
  readonly warnedTurn: number | null;
  readonly effectState?: {
    readonly cdcDelayApplied?: boolean;
    readonly hardenCharges?: number;
    readonly surged?: boolean;
    readonly openIntelligenceCommonsFreeLoad?: boolean;
  };
}

export interface NetworkViewerDetection {
  readonly planId: string;
  readonly detectedTurn: number;
  readonly sourceIdentityKnown: boolean;
  readonly sourcePositionKnown: boolean;
}

export interface AutonomyCivState {
  readonly plans: Readonly<Record<string, NetworkPlan>>;
  readonly detections: Readonly<Record<string, NetworkViewerDetection>>;
  readonly posture: AutonomyPostureId;
  readonly pendingPosture: { readonly id: AutonomyPostureId; readonly appliesOnTurn: number } | null;
  readonly surgeRecoveryUntilTurn: number | null;
  readonly surgeCooldownUntilTurn: number | null;
  readonly postureChangedTurn?: number | null;
}

/** Keep one independent network per civilization, including dormant ones.
 * Existing plans survive roster changes. Removed identities lose their slot. */
export function autonomyForCivilizations(
  civilizations: Readonly<Record<string, unknown>> | null | undefined,
  current?: Readonly<Record<string, AutonomyCivState>>,
): Record<string, AutonomyCivState> {
  return Object.fromEntries(Object.keys(civilizations ?? {}).map(id => [id, current?.[id] ?? createEmptyAutonomyCivState()]));
}

export function createEmptyAutonomyCivState(): Draft<AutonomyCivState> {
  return {
    plans: {},
    detections: {},
    posture: 'integrated',
    pendingPosture: null,
    surgeRecoveryUntilTurn: null,
    surgeCooldownUntilTurn: null,
    postureChangedTurn: null,
  };
}
